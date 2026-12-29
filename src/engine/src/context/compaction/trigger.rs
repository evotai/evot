//! Trigger — decides whether compaction should run and why.

use super::config::CompactionConfig;
use super::types::CompactionState;
use super::types::ModelId;
use super::types::TriggerDecision;
use super::types::UsageSnapshot;
use crate::context::tokens::total_tokens;
use crate::context::window::usage_is_plausible;
use crate::types::AgentMessage;
use crate::types::Message;
use crate::types::StopReason;

/// Eligibility of a settled message history for out-of-band background
/// pre-compaction after a run completes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackgroundTrigger {
    pub context_tokens: usize,
    pub above_blocking_threshold: bool,
}

/// Input for trigger evaluation, collected from the agent loop.
#[derive(Debug, Clone)]
pub struct TriggerInput {
    /// Most recent assistant response usage.
    pub usage: Option<UsageSnapshot>,
    /// Current model identity.
    pub current_model: ModelId,
    /// Timestamp of the last compaction (to skip stale usage).
    pub last_compaction_ts: Option<u64>,
    /// Whether a compact-and-retry (overflow or refusal recovery) was already
    /// attempted this turn.
    pub overflow_recovery_attempted: bool,
}

/// Evaluate whether compaction should trigger.
pub fn evaluate(input: &TriggerInput, config: &CompactionConfig) -> TriggerDecision {
    let usage = match &input.usage {
        Some(u) => u,
        None => return TriggerDecision::Skip,
    };

    // Stale usage — this response predates the last compaction.
    // Skip the check if timestamp is 0 (clock unavailable).
    if let Some(last_ts) = input.last_compaction_ts {
        if usage.timestamp > 0 && last_ts > 0 && usage.timestamp <= last_ts {
            return TriggerDecision::Skip;
        }
    }

    let context_tokens = calculate_context_tokens(usage);
    // A model change is not a compaction signal. The old model's usage and
    // errors describe a different context boundary; wait for the selected
    // model's own usage or an explicit overflow from that model.
    if usage.model != input.current_model {
        return TriggerDecision::Skip;
    }
    // pi gates every window-relative signal behind `contextWindow &&`. With an
    // unknown window (custom/proxy models), only explicit overflow errors may
    // trigger; otherwise any successful usage would read as a silent overflow.
    let window_known = config.context_window > 0;

    // Case 1: Explicit overflow errors from the selected model compact and retry.
    if usage.stop_reason == StopReason::Error {
        if usage
            .error_message
            .as_deref()
            .is_some_and(is_context_overflow)
        {
            if input.overflow_recovery_attempted {
                return TriggerDecision::OverflowExhausted { context_tokens };
            }
            return TriggerDecision::Overflow {
                context_tokens,
                will_retry: true,
            };
        }
        // A safety refusal is usually caused by content already in the
        // context (often a tool result). Resending it unchanged is refused
        // again, so compact once and retry. The allowance is shared with
        // overflow recovery: one compact-and-retry per turn.
        if usage
            .error_message
            .as_deref()
            .is_some_and(crate::provider::error::is_refusal_message)
        {
            if input.overflow_recovery_attempted {
                return TriggerDecision::RefusalExhausted { context_tokens };
            }
            return TriggerDecision::Refusal { context_tokens };
        }
        // Other errors use the caller's anchored estimate fallback.
        return TriggerDecision::Skip;
    }

    // Case 2: Successful silent overflow. pi detects this from input tokens,
    // not total usage. The completed answer is retained and compaction does not
    // retry from an assistant message.
    if window_known
        && usage.stop_reason == StopReason::Stop
        && usage.input + usage.cache_read > config.context_window
    {
        return TriggerDecision::Overflow {
            context_tokens,
            will_retry: false,
        };
    }

    // Case 3: Length-stop silent overflow. Providers such as MiMo may truncate
    // input to the window and return no output. Partial output is not an
    // overflow signal; it falls through to ordinary threshold compaction.
    if window_known && usage.stop_reason == StopReason::Length && usage.output == 0 {
        let input_tokens = usage.input + usage.cache_read;
        if input_tokens >= config.context_window * 99 / 100 {
            if input.overflow_recovery_attempted {
                return TriggerDecision::OverflowExhausted { context_tokens };
            }
            return TriggerDecision::Overflow {
                context_tokens,
                will_retry: true,
            };
        }
    }

    // Case 4: Threshold — context approaching limit.
    if window_known && context_tokens >= config.trigger_threshold() {
        return TriggerDecision::Threshold { context_tokens };
    }

    TriggerDecision::Skip
}

pub fn calculate_context_tokens(usage: &UsageSnapshot) -> usize {
    context_tokens(usage)
}

/// Effective context tokens represented by a usage snapshot.
pub fn context_tokens(usage: &UsageSnapshot) -> usize {
    if usage.total_tokens > 0 {
        usage.total_tokens
    } else {
        usage.input + usage.cache_read + usage.cache_write + usage.output
    }
}

/// Evaluate whether a settled conversation should start proactive background
/// pre-compaction once the foreground run finishes.
pub fn evaluate_background(
    messages: &[AgentMessage],
    prev_state: Option<&CompactionState>,
    current_model: &ModelId,
    request_overhead_tokens: usize,
    config: &CompactionConfig,
) -> Option<BackgroundTrigger> {
    if config.context_window == 0 {
        return None;
    }
    let (reported_tokens, model, provider, timestamp) =
        messages.iter().rev().find_map(|msg| match msg {
            AgentMessage::Llm(Message::Assistant {
                usage,
                stop_reason,
                model,
                provider,
                timestamp,
                ..
            }) if !matches!(stop_reason, StopReason::Error | StopReason::Aborted) => Some((
                usage.context_tokens() as usize,
                model.as_str(),
                provider.as_str(),
                *timestamp,
            )),
            _ => None,
        })?;

    if prev_state
        .is_some_and(|state| state.timestamp > 0 && timestamp > 0 && timestamp <= state.timestamp)
    {
        return None;
    }
    if (!model.is_empty() && model != current_model.model)
        || (!provider.is_empty() && provider != current_model.provider)
    {
        return None;
    }

    let local_estimate = total_tokens(messages).saturating_add(request_overhead_tokens);
    // Allow generous tool-schema margin when validating reported usage in a
    // host context that estimates system prompt tokens without serializing tools.
    let context_tokens = if reported_tokens > 0
        && usage_is_plausible(reported_tokens, local_estimate.saturating_add(32_000))
    {
        reported_tokens
    } else {
        local_estimate
    };

    (context_tokens >= config.post_turn_trigger_threshold()).then(|| BackgroundTrigger {
        context_tokens,
        above_blocking_threshold: context_tokens >= config.trigger_threshold(),
    })
}

/// Match provider error messages that indicate context overflow.
///
/// Delegates to the single source of truth in the provider error module so the
/// trigger, the HTTP classifier, and the retry policy never drift apart.
fn is_context_overflow(error_message: &str) -> bool {
    crate::provider::error::is_context_overflow_message(error_message)
}
