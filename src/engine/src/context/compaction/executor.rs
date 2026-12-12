//! Executor — applies a compaction plan to an in-memory message list.
//!
//! Pipeline: reclaim (lossless) → summary chain → assemble. All summary
//! generation lives in [`super::summary`]; this module only rebuilds the
//! message list and cross-compaction state around the result.

use tokio_util::sync::CancellationToken;

use super::config::CompactionConfig;
use super::memory;
use super::plan::CompactionPlan;
use super::summary;
use super::summary::LlmPolicy;
use super::summary::SummaryContexts;
use super::summary::SummaryOutcome;
use super::summary::SummaryRequest;
use super::transforms;
use super::types::CompactionMethod;
use super::types::CompactionObserver;
use super::types::CompactionOutcome;
use super::types::CompactionState;
use super::types::CompactionStats;
use crate::context::compaction::summarizer::mode::SummarizerContext;
use crate::context::tokens::total_tokens;
use crate::types::AgentMessage;
use crate::types::Content;
use crate::types::Message;

/// Runtime controls for one compaction execution.
pub struct ExecutionOptions {
    pub llm_policy: LlmPolicy,
    pub observer: Option<CompactionObserver>,
    pub auxiliary_context: Option<String>,
    pub cancel: CancellationToken,
}

/// Result of applying a plan.
pub enum ExecutionResult {
    Compacted(Box<CompactionOutcome>),
    /// No compaction happened (cancelled, or the required LLM summary failed).
    /// The messages are returned unchanged so the caller can restore them.
    Skipped(Vec<AgentMessage>),
}

/// Execute using the active request context as the summary model.
pub async fn execute(
    messages: Vec<AgentMessage>,
    plan: &CompactionPlan,
    config: &CompactionConfig,
    prev_state: Option<&CompactionState>,
    summarizer_ctx: Option<&SummarizerContext>,
    options: ExecutionOptions,
) -> ExecutionResult {
    execute_with_contexts(
        messages,
        plan,
        config,
        prev_state,
        SummaryContexts::same(summarizer_ctx),
        options,
    )
    .await
}

/// Execute with independent active-request and summary contexts.
pub async fn execute_with_contexts(
    messages: Vec<AgentMessage>,
    plan: &CompactionPlan,
    config: &CompactionConfig,
    prev_state: Option<&CompactionState>,
    contexts: SummaryContexts<'_>,
    options: ExecutionOptions,
) -> ExecutionResult {
    if options.cancel.is_cancelled() {
        return ExecutionResult::Skipped(messages);
    }
    let before_message_count = messages.len();
    let before_tokens = total_tokens(&messages);

    // Step 1: reclaim expired tool results (lossless, index-stable).
    let (messages, current_run_reclaimed) = transforms::reclaim::run(messages);

    // Step 2: generate the summary via the shared chain.
    let evicted = &messages[plan.summarize.clone()];
    let turn_prefix = plan
        .turn_prefix
        .as_ref()
        .map(|range| &messages[range.clone()]);
    let outcome = summary::summarize(
        SummaryRequest {
            evicted,
            turn_prefix,
            prev_state,
            custom_instructions: None,
            file_ops: plan.file_ops.clone(),
            override_text: None,
        },
        contexts,
        config,
        summary::SummaryOptions {
            llm_policy: options.llm_policy,
            timeout: None,
            observer: options.observer,
            cancel: options.cancel.clone(),
        },
    )
    .await;
    let result = match outcome {
        SummaryOutcome::Ready(result) => result,
        SummaryOutcome::Aborted | SummaryOutcome::Cancelled => {
            return ExecutionResult::Skipped(messages)
        }
    };
    if options.cancel.is_cancelled() {
        return ExecutionResult::Skipped(messages);
    }

    // Step 3: build cumulative cross-compaction state first so deterministic
    // verbatim user objectives can ride into the auxiliary context for LLM
    // summaries without duplicating emergency fallback's built-in request list
    // or polluting `last_summary` used for chained updates.
    let mut state = memory::build_state(evicted, turn_prefix, prev_state);
    let verbatim_objectives = (!result.used_fallback)
        .then(|| memory::format_user_objectives_snapshot(&state))
        .flatten();
    let combined_aux =
        super::config::combine_auxiliary_sections([verbatim_objectives, options.auxiliary_context]);

    // Assemble the summary and retained tail without replay repairs.
    // These messages can be persisted in a compact snapshot. Missing-outcome
    // placeholders and failed-turn filtering belong only to the outgoing view.
    // The context message carries the same framing as a manual `/compact`.
    let final_summary = super::config::truncate_summary(
        &super::config::append_auxiliary_context(&result.text, combined_aux.as_deref()),
        config.summary_max_bytes(),
    );
    let summary_text = super::config::compact_summary_text(&final_summary);
    let summary_message = AgentMessage::Llm(Message::User {
        provenance: None,
        content: vec![Content::Text {
            text: summary_text.clone(),
        }],
        timestamp: crate::time::now_ms(),
    });
    let mut rebuilt = Vec::with_capacity(1 + messages.len() - plan.first_kept);
    rebuilt.push(summary_message);
    rebuilt.extend_from_slice(&messages[plan.first_kept..]);

    // Step 4: keep the un-augmented summary for chaining so stale live-task
    // snapshots do not accumulate across compactions, while storing the exact
    // rendered context message so dedupe matches verbatim.
    state.last_summary = Some(result.text);
    state.context_summary_message = Some(summary_text);

    let stats = CompactionStats {
        summary: Some(final_summary),
        before_message_count,
        after_message_count: rebuilt.len(),
        before_tokens,
        after_tokens: total_tokens(&rebuilt),
        messages_evicted: plan.first_kept,
        current_run_reclaimed,
        method: Some(CompactionMethod::Local),
    };

    ExecutionResult::Compacted(Box::new(CompactionOutcome {
        messages: rebuilt,
        state,
        stats,
    }))
}
