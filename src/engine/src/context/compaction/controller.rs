//! Compaction controller — integrates trigger, planner, and executor into the agent loop.

use tokio_util::sync::CancellationToken;

use super::config::CompactionConfig;
use super::executor;
use super::executor::ExecutionResult;
use super::plan;
use super::summarizer::mode::SummarizerContext;
use super::summary::LlmPolicy;
use super::summary::SummaryContexts;
use super::trigger::TriggerInput;
use super::trigger::{self};
use super::types::*;
use crate::context::tokens::total_tokens;
use crate::types::AgentMessage;

/// Where in the run a compaction check happens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Checkpoint {
    /// Before a prompt/resume or between tool turns: compact at `trigger_threshold()`.
    MidRun,
    /// End of a standalone run: compact proactively at `post_turn_trigger_threshold()`.
    RunEnd,
    /// End of a host-managed run whose proactive threshold compaction executes
    /// out-of-band in the background: only run synchronous compact-and-retry
    /// recovery (overflow / refusal), never non-retry threshold compaction.
    RunEndRecoveryOnly,
}

impl Checkpoint {
    fn summary_threshold(self, config: &CompactionConfig) -> Option<usize> {
        match self {
            Self::MidRun => Some(config.trigger_threshold()),
            Self::RunEnd => Some(config.post_turn_trigger_threshold()),
            Self::RunEndRecoveryOnly => None,
        }
    }
}

/// Threshold-compaction suppression key (droid-style): once a threshold
/// compaction failed to bring usage back under the limit, further threshold
/// compactions for the same model/threshold are skipped until usage recovers.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ThresholdKey {
    model: ModelId,
    threshold: usize,
}

/// Stateful controller that lives across turns in the agent loop.
pub struct CompactionController {
    config: CompactionConfig,
    overflow_recovery_attempted: bool,
    last_compaction_ts: Option<u64>,
    threshold_suppression: Option<ThresholdKey>,
    /// Cross-compaction state (previous summary, cumulative file ops).
    /// Seeded from the session's last compaction on resume so follow-up
    /// compactions update the existing summary instead of restarting.
    state: CompactionState,
    observer: Option<CompactionObserver>,
    auxiliary_snapshot: Option<AuxiliarySnapshotFn>,
}

impl CompactionController {
    pub fn new(config: CompactionConfig) -> Self {
        Self {
            config,
            overflow_recovery_attempted: false,
            last_compaction_ts: None,
            threshold_suppression: None,
            state: CompactionState::default(),
            observer: None,
            auxiliary_snapshot: None,
        }
    }

    /// Seed cross-compaction state (e.g. restored from a persisted session).
    pub fn with_state(mut self, state: CompactionState) -> Self {
        self.last_compaction_ts = (state.timestamp > 0).then_some(state.timestamp);
        self.state = state;
        self
    }

    /// Observe live phases for automatic compaction.
    pub fn with_observer(mut self, observer: CompactionObserver) -> Self {
        self.observer = Some(observer);
        self
    }

    /// Attach a callback producing deterministic runtime sections appended after
    /// each generated compaction summary.
    pub fn with_auxiliary_snapshot(mut self, snapshot: AuxiliarySnapshotFn) -> Self {
        self.auxiliary_snapshot = Some(snapshot);
        self
    }

    /// Current cross-compaction state (for persistence by the caller).
    pub fn state(&self) -> &CompactionState {
        &self.state
    }

    /// Access current config.
    pub fn config(&self) -> &CompactionConfig {
        &self.config
    }

    /// Start a new user turn. Overflow recovery is limited per user turn, so a
    /// newly accepted user message resets the compact-and-retry allowance.
    pub fn on_user_message(&mut self) {
        self.overflow_recovery_attempted = false;
    }

    /// Call when an assistant response other than an error completes. This
    /// mirrors pi's `message_end` lifecycle: stop, length, tool-use, and aborted
    /// responses all clear the previous compact-and-retry attempt immediately.
    pub fn on_non_error_response(&mut self) {
        self.overflow_recovery_attempted = false;
    }

    /// Evaluate compaction using the active request context as the summary
    /// model.
    pub async fn after_response(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        usage: &UsageSnapshot,
        current_model: &ModelId,
        summarizer_ctx: Option<&SummarizerContext>,
        cancel: CancellationToken,
    ) -> CompactionResponse {
        self.after_response_with_contexts(
            messages,
            usage,
            current_model,
            SummaryContexts::same(summarizer_ctx),
            Checkpoint::MidRun,
            cancel,
        )
        .await
    }

    /// Evaluate whether compaction should run after an assistant response.
    /// The summary may use a model context other than the active one.
    pub async fn after_response_with_contexts(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        usage: &UsageSnapshot,
        current_model: &ModelId,
        contexts: SummaryContexts<'_>,
        checkpoint: Checkpoint,
        cancel: CancellationToken,
    ) -> CompactionResponse {
        let trigger_input = TriggerInput {
            usage: Some(usage.clone()),
            current_model: current_model.clone(),
            last_compaction_ts: self.last_compaction_ts,
            overflow_recovery_attempted: self.overflow_recovery_attempted,
        };
        self.clear_suppression_if_recovered(usage, current_model);

        match trigger::evaluate(&trigger_input, &self.config) {
            TriggerDecision::Skip => {
                // Usage from another model is not a size for this context.
                if let Some(threshold) = checkpoint
                    .summary_threshold(&self.config)
                    .filter(|_| usage.model == *current_model)
                {
                    let context_tokens = trigger::calculate_context_tokens(usage);
                    if context_tokens >= threshold {
                        return self
                            .threshold_compact(
                                messages,
                                context_tokens,
                                current_model,
                                contexts,
                                threshold,
                                cancel,
                            )
                            .await;
                    }
                }
                CompactionResponse::skip()
            }

            TriggerDecision::Overflow {
                context_tokens,
                will_retry,
            } => {
                if !will_retry && checkpoint == Checkpoint::RunEndRecoveryOnly {
                    return CompactionResponse::skip();
                }
                if will_retry
                    && matches!(
                        messages.last(),
                        Some(AgentMessage::Llm(crate::types::Message::Assistant { .. }))
                    )
                {
                    messages.pop();
                }

                // A provider overflow overrides the configured window and
                // local estimate. Do not accept a prune-only pass merely
                // because it falls below the ordinary summary threshold:
                // that would spend the recovery allowance on a request the
                // provider may still reject. Summarize before retrying.
                // Cancellation or no plan leaves the turn terminal instead
                // of resending the same oversized context.
                let request_overhead_tokens = contexts.request_overhead_tokens();
                let minimum_first_kept = if will_retry {
                    self.overflow_minimum_first_kept(messages, request_overhead_tokens)
                } else {
                    0
                };
                let mut stats = self
                    .summarize_compaction(
                        messages,
                        contexts,
                        request_overhead_tokens,
                        LlmPolicy::Required,
                        minimum_first_kept,
                        cancel.clone(),
                    )
                    .await;
                if will_retry && stats.is_none() && !cancel.is_cancelled() {
                    // Recovery must not depend on a second model call: the
                    // summarize request goes to the same provider that just
                    // rejected the oversized payload and can fail for the
                    // same reason (e.g. a relay byte limit). First retry the
                    // same pi-style plan with a deterministic summary.
                    stats = self
                        .summarize_compaction(
                            messages,
                            SummaryContexts::default(),
                            request_overhead_tokens,
                            LlmPolicy::Skip,
                            minimum_first_kept,
                            cancel.clone(),
                        )
                        .await;
                }
                if will_retry
                    && stats.is_none()
                    && !cancel.is_cancelled()
                    && matches!(
                        messages.last(),
                        Some(AgentMessage::Llm(crate::types::Message::ToolResult { .. }))
                    )
                {
                    // Pi's ordinary planner never cuts at a tool result. If a
                    // single active tool turn fills the request, that leaves no
                    // valid retained suffix and the normal plan is a no-op.
                    // The provider has already rejected this exact payload, so
                    // summarize the complete tool turn rather than resending it.
                    let minimum_first_kept = messages.len();
                    stats = self
                        .summarize_compaction(
                            messages,
                            SummaryContexts::default(),
                            request_overhead_tokens,
                            LlmPolicy::Skip,
                            minimum_first_kept,
                            cancel.clone(),
                        )
                        .await;
                }
                let retry_after_compaction = will_retry && stats.is_some();
                if retry_after_compaction {
                    self.overflow_recovery_attempted = true;
                }

                CompactionResponse {
                    action: if retry_after_compaction {
                        AfterResponseAction::Retry
                    } else {
                        AfterResponseAction::Continue
                    },
                    stats,
                    reason: Some(CompactReason::Overflow),
                    context_tokens: Some(context_tokens),
                    overflow_exhausted: false,
                    overflow_recovery_failed: will_retry
                        && !retry_after_compaction
                        && !cancel.is_cancelled(),
                }
            }

            TriggerDecision::OverflowExhausted { context_tokens } => {
                // A compact-and-retry was already attempted this turn and the
                // context still overflows. Do not retry again — signal the loop
                // to surface a user-visible message.
                CompactionResponse {
                    action: AfterResponseAction::Continue,
                    stats: None,
                    reason: Some(CompactReason::Overflow),
                    context_tokens: Some(context_tokens),
                    overflow_exhausted: true,
                    overflow_recovery_failed: false,
                }
            }

            TriggerDecision::Refusal { context_tokens } => {
                self.recover_from_refusal(messages, context_tokens, contexts, cancel)
                    .await
            }

            TriggerDecision::RefusalExhausted { context_tokens } => CompactionResponse {
                action: AfterResponseAction::Continue,
                stats: None,
                reason: Some(CompactReason::Refusal),
                context_tokens: Some(context_tokens),
                overflow_exhausted: true,
                overflow_recovery_failed: false,
            },

            TriggerDecision::Threshold { context_tokens } => {
                let Some(threshold) = checkpoint.summary_threshold(&self.config) else {
                    return CompactionResponse::skip();
                };
                self.threshold_compact(
                    messages,
                    context_tokens,
                    current_model,
                    contexts,
                    threshold,
                    cancel,
                )
                .await
            }
        }
    }

    /// Estimate-driven threshold check using one model for all summary stages.
    pub async fn compact_on_estimate(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        estimated_tokens: usize,
        current_model: &ModelId,
        summarizer_ctx: Option<&SummarizerContext>,
        cancel: CancellationToken,
    ) -> CompactionResponse {
        self.compact_on_estimate_with_contexts(
            messages,
            estimated_tokens,
            current_model,
            SummaryContexts::same(summarizer_ctx),
            Checkpoint::MidRun,
            cancel,
        )
        .await
    }

    /// Estimate-driven threshold check with independent summary contexts.
    pub async fn compact_on_estimate_with_contexts(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        estimated_tokens: usize,
        current_model: &ModelId,
        contexts: SummaryContexts<'_>,
        checkpoint: Checkpoint,
        cancel: CancellationToken,
    ) -> CompactionResponse {
        if self.config.context_window == 0 {
            return CompactionResponse::skip();
        }
        let Some(threshold) = checkpoint.summary_threshold(&self.config) else {
            return CompactionResponse::skip();
        };
        if estimated_tokens < threshold {
            self.clear_suppression_for(current_model);
            return CompactionResponse::skip();
        }
        self.threshold_compact(
            messages,
            estimated_tokens,
            current_model,
            contexts,
            threshold,
            cancel,
        )
        .await
    }

    /// Where an overflow retry's plan must start keeping messages. The
    /// ordinary plan keeps the final tool batch whole; when that batch by
    /// itself still fills the window the provider would reject the retry
    /// again, so the whole active turn is summarized instead (pi's ordinary
    /// planner never cuts at a tool result). Unknown windows keep the
    /// ordinary plan: there is no size to judge the retained tail against.
    fn overflow_minimum_first_kept(
        &self,
        messages: &[AgentMessage],
        request_overhead_tokens: usize,
    ) -> usize {
        if self.config.context_window == 0
            || !matches!(
                messages.last(),
                Some(AgentMessage::Llm(crate::types::Message::ToolResult { .. }))
            )
        {
            return 0;
        }
        let retained_tail = self.config.retained_tail_budget(request_overhead_tokens);
        let Some(plan) = plan::plan_messages(messages, retained_tail) else {
            return 0;
        };
        let kept = total_tokens(&messages[plan.first_kept..]);
        if kept.saturating_add(request_overhead_tokens) >= self.config.trigger_threshold() {
            messages.len()
        } else {
            0
        }
    }

    /// Force a compaction (e.g., manual trigger from user command).
    pub async fn force_compact(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        summarizer_ctx: Option<&SummarizerContext>,
        cancel: CancellationToken,
    ) -> Option<CompactionStats> {
        let contexts = SummaryContexts::same(summarizer_ctx);
        let request_overhead_tokens = contexts.request_overhead_tokens();
        self.summarize_compaction(
            messages,
            contexts,
            request_overhead_tokens,
            LlmPolicy::Required,
            0,
            cancel,
        )
        .await
    }

    /// Safety-refusal recovery: compact so the retry no longer resends the
    /// content the provider refused, then retry once.
    ///
    /// The summary uses the manual `/compact` policy: LLM first, deterministic
    /// fallback when the summarizer is refused for the same content.
    async fn recover_from_refusal(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        context_tokens: usize,
        contexts: SummaryContexts<'_>,
        cancel: CancellationToken,
    ) -> CompactionResponse {
        // The refused response is not part of the conversation to retry.
        if matches!(
            messages.last(),
            Some(AgentMessage::Llm(crate::types::Message::Assistant { .. }))
        ) {
            messages.pop();
        }

        let request_overhead_tokens = contexts.request_overhead_tokens();
        let mut stats = self
            .summarize_compaction(
                messages,
                contexts,
                request_overhead_tokens,
                LlmPolicy::PreferLlm,
                0,
                cancel.clone(),
            )
            .await;
        if stats.is_none() && !cancel.is_cancelled() {
            if let Some(minimum_first_kept) = self.refusal_fallback_minimum_first_kept(messages) {
                // The retained tail already fits inside the ordinary post-compaction
                // budget (for example right after a threshold compaction, or in a
                // short session). Evict prior turns — or the whole active tool turn
                // when ending on a tool result — deterministically so the refused
                // content leaves the request.
                stats = self
                    .summarize_compaction(
                        messages,
                        SummaryContexts::default(),
                        request_overhead_tokens,
                        LlmPolicy::Skip,
                        minimum_first_kept,
                        cancel.clone(),
                    )
                    .await;
            }
        }

        let retry = stats.is_some();
        if retry {
            self.overflow_recovery_attempted = true;
        }
        CompactionResponse {
            action: if retry {
                AfterResponseAction::Retry
            } else {
                AfterResponseAction::Continue
            },
            stats,
            reason: Some(CompactReason::Refusal),
            context_tokens: Some(context_tokens),
            overflow_exhausted: false,
            overflow_recovery_failed: !retry && !cancel.is_cancelled(),
        }
    }

    /// Shared threshold path: honor suppression, compact, then arm suppression
    /// so a compaction that could not lower usage does not repeat every turn.
    async fn threshold_compact(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        context_tokens: usize,
        current_model: &ModelId,
        contexts: SummaryContexts<'_>,
        threshold: usize,
        cancel: CancellationToken,
    ) -> CompactionResponse {
        let key = ThresholdKey {
            model: current_model.clone(),
            threshold,
        };
        if self.threshold_suppression.as_ref() == Some(&key) {
            tracing::debug!(
                context_tokens,
                threshold = key.threshold,
                "threshold compaction suppressed: previous compaction did not lower usage"
            );
            return CompactionResponse::skip();
        }

        let request_overhead_tokens = contexts.request_overhead_tokens();
        let retained_tail = self.config.retained_tail_budget(request_overhead_tokens);
        let micro = super::transforms::reclaim::micro_reclaim_old_tool_results(
            messages,
            retained_tail,
            super::transforms::reclaim::DEFAULT_MICRO_RECLAIM_MIN_BYTES,
        );
        if micro.saved_tokens > 0 {
            let reduced = context_tokens.saturating_sub(micro.saved_tokens);
            tracing::info!(
                cleared_results = micro.cleared_results,
                cleared_images = micro.cleared_images,
                saved_tokens = micro.saved_tokens,
                before_tokens = context_tokens,
                after_tokens = reduced,
                threshold = key.threshold,
                "mechanical micro-reclaim trimmed stale tool results before full compaction"
            );
            if reduced < key.threshold {
                return CompactionResponse::skip();
            }
        }

        let stats = self
            .summarize_compaction(
                messages,
                contexts,
                request_overhead_tokens,
                LlmPolicy::Required,
                0,
                cancel,
            )
            .await;
        if stats.is_some() {
            self.threshold_suppression = Some(key);
        }
        CompactionResponse {
            action: AfterResponseAction::Continue,
            stats,
            reason: Some(CompactReason::Threshold),
            context_tokens: Some(context_tokens),
            overflow_exhausted: false,
            overflow_recovery_failed: false,
        }
    }

    /// Post-compaction usage back under the threshold re-arms threshold
    /// compaction. Stale usage (predating the last compaction) is ignored.
    pub fn clear_suppression_if_recovered(
        &mut self,
        usage: &UsageSnapshot,
        current_model: &ModelId,
    ) {
        if self.config.context_window == 0 || usage.model != *current_model {
            return;
        }
        if let Some(last_ts) = self.last_compaction_ts {
            if usage.timestamp > 0 && last_ts > 0 && usage.timestamp <= last_ts {
                return;
            }
        }
        if trigger::context_tokens(usage) <= self.config.trigger_threshold() {
            self.clear_suppression_for(current_model);
        }
    }

    fn clear_suppression_for(&mut self, current_model: &ModelId) {
        if self
            .threshold_suppression
            .as_ref()
            .is_some_and(|key| key.model == *current_model)
        {
            self.threshold_suppression = None;
        }
    }

    fn find_context_summary_index(&self, messages: &[AgentMessage]) -> Option<usize> {
        super::memory::recorded_summary_index(messages, Some(&self.state))
    }

    /// Fallback cut point (in post-summary-removal coordinates) when refusal
    /// recovery's ordinary retained-tail cut evicted nothing because the whole
    /// history fits inside `retained_tail_budget`.
    fn refusal_fallback_minimum_first_kept(&self, messages: &[AgentMessage]) -> Option<usize> {
        let summary_index = self.find_context_summary_index(messages);
        let mut non_summary_index = 0usize;
        let mut last_non_ephemeral_is_tool_result = false;
        let mut last_user = None;

        for (index, message) in messages.iter().enumerate() {
            if Some(index) == summary_index {
                continue;
            }
            match message {
                AgentMessage::Llm(crate::types::Message::User { provenance, .. }) => {
                    if !provenance.as_ref().is_some_and(|p| p.is_ephemeral_guard()) {
                        last_user = Some(non_summary_index);
                        last_non_ephemeral_is_tool_result = false;
                    }
                }
                AgentMessage::Llm(crate::types::Message::ToolResult { .. }) => {
                    last_non_ephemeral_is_tool_result = true;
                }
                AgentMessage::Llm(crate::types::Message::Assistant { .. }) => {
                    last_non_ephemeral_is_tool_result = false;
                }
                AgentMessage::Extension(_) => {}
            }
            non_summary_index += 1;
        }

        if last_non_ephemeral_is_tool_result && non_summary_index > 0 {
            return Some(non_summary_index);
        }
        last_user.filter(|&index| index > 0)
    }

    async fn summarize_compaction(
        &mut self,
        messages: &mut Vec<AgentMessage>,
        contexts: SummaryContexts<'_>,
        request_overhead_tokens: usize,
        llm_policy: LlmPolicy,
        minimum_first_kept: usize,
        cancel: CancellationToken,
    ) -> Option<CompactionStats> {
        // Capture auxiliary runtime sections before temporarily removing the
        // previous summary message so chained compactions keep `# Active Steps`
        // when no newer `update_steps` tool call appeared after the last summary.
        let auxiliary_context = self.auxiliary_snapshot.as_ref().and_then(|f| f(messages));

        // A resumed context already contains the previous summary as a user
        // message. Remove only the exact message recorded in state so the
        // summarizer receives it once via `previous_summary`, not again as
        // ordinary conversation text.
        let removed_summary = self
            .find_context_summary_index(messages)
            .map(|index| (index, messages.remove(index)));

        let retained_tail = self.config.retained_tail_budget(request_overhead_tokens);
        let Some(plan) =
            plan::plan_messages_from_boundary(messages, retained_tail, minimum_first_kept)
        else {
            restore_removed_summary(messages, removed_summary);
            return None;
        };
        notify_compaction_phase(&self.observer, CompactionPhase::Planning);

        let result = executor::execute_with_contexts(
            std::mem::take(messages),
            &plan,
            &self.config,
            Some(&self.state),
            contexts,
            executor::ExecutionOptions {
                llm_policy,
                observer: self.observer.clone(),
                auxiliary_context,
                cancel: cancel.clone(),
            },
        )
        .await;

        match result {
            ExecutionResult::Skipped(returned) => {
                *messages = returned;
                restore_removed_summary(messages, removed_summary);
                if !cancel.is_cancelled() {
                    notify_compaction_phase(&self.observer, CompactionPhase::Complete);
                }
                None
            }
            ExecutionResult::Compacted(outcome) => {
                *messages = outcome.messages;
                self.state = outcome.state;
                self.last_compaction_ts = Some(self.state.timestamp);
                notify_compaction_phase(&self.observer, CompactionPhase::Complete);
                Some(outcome.stats)
            }
        }
    }
}

fn restore_removed_summary(
    messages: &mut Vec<AgentMessage>,
    removed: Option<(usize, AgentMessage)>,
) {
    if let Some((index, message)) = removed {
        messages.insert(index.min(messages.len()), message);
    }
}

/// Response from the compaction controller to the agent loop.
pub struct CompactionResponse {
    /// What the loop should do next.
    pub action: AfterResponseAction,
    /// Stats if compaction ran, None if skipped or nothing to evict.
    pub stats: Option<CompactionStats>,
    pub reason: Option<CompactReason>,
    pub context_tokens: Option<usize>,
    /// Set when a compact-and-retry was already attempted this turn and the
    /// same failure recurred (overflow, or refusal when `reason` is
    /// `Refusal`). The loop should surface this to the user.
    pub overflow_exhausted: bool,
    /// Set when an overflow or refusal demanded a compact-and-retry but
    /// compaction could not run (nothing to evict). The loop should surface
    /// this to the user instead of failing silently.
    pub overflow_recovery_failed: bool,
}

impl CompactionResponse {
    fn skip() -> Self {
        Self {
            action: AfterResponseAction::Continue,
            stats: None,
            reason: None,
            context_tokens: None,
            overflow_exhausted: false,
            overflow_recovery_failed: false,
        }
    }
}
