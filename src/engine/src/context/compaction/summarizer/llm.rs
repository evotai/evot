//! LLM-based summarization — calls the provider to generate structured summaries.

use std::time::Instant;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::mode::SummarizerContext;
use super::prompt;
use super::types::SummarizerError;
use super::types::SummarizerInput;
use super::types::SummarizerOutput;
use crate::context::compaction::config::truncate_summary;
use crate::context::compaction::types::notify_compaction_activity;
use crate::context::compaction::types::CompactionActivity;
use crate::context::compaction::types::CompactionObserver;
use crate::context::compaction::types::FileOps;
use crate::provider::StreamConfig;
use crate::provider::StreamEvent;
use crate::time::now_ms;
use crate::types::*;

/// Previous summaries above this size get explicit convergence guidance so
/// repeated incremental compactions do not grow without bound.
pub const DEFAULT_SUMMARY_SOFT_CAP_TOKENS: usize = 2_000;

/// Retries of a summary request after a transient provider failure.
const SUMMARY_RETRIES: usize = 2;
/// Retries when the model produces invalid summary output (e.g. attempts a
/// tool call during summarization or returns empty text).
const SUMMARY_VALIDATION_RETRIES: usize = 2;
/// Linear backoff step between summary retries.
const SUMMARY_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);

/// Generate a summary using the LLM provider.
pub async fn summarize(
    input: SummarizerInput,
    ctx: &SummarizerContext,
    reserve_tokens: u32,
    cancel: CancellationToken,
) -> Result<SummarizerOutput, SummarizerError> {
    summarize_with_observer(input, ctx, reserve_tokens, cancel, None).await
}

pub async fn summarize_with_observer(
    input: SummarizerInput,
    ctx: &SummarizerContext,
    _reserve_tokens: u32,
    cancel: CancellationToken,
    observer: Option<CompactionObserver>,
) -> Result<SummarizerOutput, SummarizerError> {
    let build_history_prompt = || {
        let user_prompt = match &input.previous_summary {
            Some(previous) => prompt::format_update(
                &input.conversation,
                previous,
                input.custom_instructions.as_deref(),
                crate::context::estimate_tokens(previous) > DEFAULT_SUMMARY_SOFT_CAP_TOKENS,
            ),
            None => {
                prompt::format_initial(&input.conversation, input.custom_instructions.as_deref())
            }
        };
        truncate_summary(&user_prompt, input.request_max_bytes)
    };

    // Emit initial Waiting once across single-pass and concurrent split-turn
    // execution so concurrent stages never regress Generating -> Waiting.
    notify_compaction_activity(&observer, CompactionActivity::Waiting);

    // A split can begin at the current turn, leaving no prior history. Match
    // pi by avoiding a useless first model request in that case. When both
    // history and split-turn prefix exist, summarize them concurrently so
    // split-turn compaction does not pay 2x sequential LLM latency.
    let mut summary = match (
        input.conversation.trim().is_empty(),
        input.turn_prefix.as_deref(),
    ) {
        (true, Some(prefix_text)) => {
            let prefix_prompt = truncate_summary(
                &prompt::format_turn_prefix(prefix_text, input.custom_instructions.as_deref()),
                input.request_max_bytes,
            );
            let prefix_summary =
                call_provider(ctx, &prefix_prompt, cancel, &observer, "turn_prefix").await?;
            format!(
                "No prior history.\n\n---\n\n**Turn Context (split turn):**\n\n{prefix_summary}"
            )
        }
        (false, Some(prefix_text)) => {
            let user_prompt = build_history_prompt();
            let prefix_prompt = truncate_summary(
                &prompt::format_turn_prefix(prefix_text, input.custom_instructions.as_deref()),
                input.request_max_bytes,
            );
            let stage_cancel = cancel.child_token();
            let history_fut = call_provider(
                ctx,
                &user_prompt,
                stage_cancel.clone(),
                &observer,
                "history",
            );
            let prefix_fut = call_provider(
                ctx,
                &prefix_prompt,
                stage_cancel.clone(),
                &observer,
                "turn_prefix",
            );
            let (mut main_summary, prefix_summary) = match tokio::try_join!(history_fut, prefix_fut)
            {
                Ok(pair) => pair,
                Err(error) => {
                    stage_cancel.cancel();
                    return Err(error);
                }
            };
            main_summary.push_str("\n\n---\n\n**Turn Context (split turn):**\n\n");
            main_summary.push_str(&prefix_summary);
            main_summary
        }
        (_, None) => {
            let user_prompt = build_history_prompt();
            call_provider(ctx, &user_prompt, cancel, &observer, "history").await?
        }
    };

    // Append file operations (rule-based, not LLM-generated)
    summary.push_str(&format_file_ops_xml(&input.file_ops));

    Ok(SummarizerOutput { summary })
}

fn summary_thinking_level(ctx: &SummarizerContext) -> ThinkingLevel {
    // Summarization is extraction, not the normal turn's reasoning task.
    // Never raise an explicitly lower setting.
    let capped = match ctx.thinking_level {
        ThinkingLevel::Off | ThinkingLevel::Minimal => ctx.thinking_level,
        _ => ThinkingLevel::Low,
    };
    if capped == ThinkingLevel::Low {
        if let Some(model) = ctx.model_config.as_ref() {
            // `clamp_thinking_level` searches upward first, so models that only
            // expose `[Off, High, Max]` (e.g. DeepSeek V4 Pro / Reasoner) would
            // otherwise escalate `Low` up to `High` during summarization.
            if !matches!(
                model.effective_thinking_level(ThinkingLevel::Low),
                ThinkingLevel::Off | ThinkingLevel::Minimal | ThinkingLevel::Low
            ) && model.can_disable_thinking()
            {
                return ThinkingLevel::Off;
            }
        }
    }
    capped
}

/// Call the provider for a single summarization request, retrying with
/// corrective feedback if the model calls a tool or emits empty output
/// (aligned with agy's `generateContextSummary`).
async fn call_provider(
    ctx: &SummarizerContext,
    user_prompt: &str,
    cancel: CancellationToken,
    observer: &Option<CompactionObserver>,
    stage: &'static str,
) -> Result<String, SummarizerError> {
    let mut messages = vec![Message::User {
        provenance: None,
        content: vec![Content::Text {
            text: user_prompt.to_string(),
        }],
        timestamp: now_ms(),
    }];

    for validation_attempt in 0..=SUMMARY_VALIDATION_RETRIES {
        let config = StreamConfig {
            model: ctx.model.clone(),
            system_prompt: prompt::SYSTEM_PROMPT.to_string(),
            messages: messages.clone(),
            tools: vec![],
            thinking_level: summary_thinking_level(ctx),
            api_key: ctx.api_key.clone(),
            // Do not set a small artificial output cap: on models where
            // reasoning shares the completion token budget, a 2k-4k cap either
            // starves visible text (triggering retry storms) or truncates the
            // summary mid-section. Storage remains bounded by `summary_max_bytes()`.
            max_tokens: None,
            model_config: ctx.model_config.clone(),
            // A summary request is sent once and never continued, so a cache
            // write is paid for and never read (Anthropic bills it at 1.25x).
            cache_config: CacheConfig {
                enabled: false,
                strategy: CacheStrategy::Disabled,
            },
            prompt_cache_key: None,
            client: None,
        };

        let resolved_max_tokens = config.resolved_max_tokens();
        let thinking_level = crate::provider::effective_thinking_level(
            config.thinking_level,
            config.model_config.as_ref(),
        );
        tracing::info!(
            stage,
            model = %ctx.model,
            thinking_level = thinking_level.as_str(),
            validation_attempt,
            input_bytes = user_prompt.len() + prompt::SYSTEM_PROMPT.len(),
            estimated_input_tokens = crate::context::estimate_tokens(user_prompt)
                + crate::context::estimate_tokens(prompt::SYSTEM_PROMPT),
            resolved_max_tokens,
            "compaction summary request started"
        );
        let mut retries = 0;
        let result = loop {
            if retries > 0 || validation_attempt > 0 {
                notify_compaction_activity(observer, CompactionActivity::Waiting);
            }
            let mut progress = RequestProgress::new();
            let (tx, mut rx) = mpsc::channel::<StreamEvent>(64);
            let stream = ctx.provider.stream(config.clone(), tx, cancel.clone());
            tokio::pin!(stream);
            let mut events_open = true;
            let result = loop {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => {
                        // One poll lets a cooperative provider observe cancellation and
                        // clean up; a provider that ignores its token is dropped here.
                        let _ = futures::poll!(&mut stream);
                        progress.finish(stage, &ctx.model, "cancelled");
                        return Err(SummarizerError::Cancelled);
                    }
                    result = &mut stream => break result,
                    event = rx.recv(), if events_open => {
                        match event {
                            Some(event) => progress.observe(&event, observer),
                            None => events_open = false,
                        }
                    }
                }
            };

            // Drain already-buffered events for accurate timings, without waiting for
            // sender clones a provider may retain after returning. The final message
            // remains authoritative; deltas are used only for activity and metrics.
            rx.close();
            while let Ok(event) = rx.try_recv() {
                progress.observe(&event, observer);
            }
            match result {
                Ok(outcome) => {
                    progress.finish(stage, &ctx.model, "returned");
                    break outcome;
                }
                // A single overload or dropped connection must not cost the
                // compaction: under the required policy the summary would be
                // skipped, and overflow recovery would fall back to the far
                // weaker deterministic summary.
                Err(error) if error.is_transient() && retries < SUMMARY_RETRIES => {
                    progress.finish(stage, &ctx.model, "retrying");
                    retries += 1;
                    let delay = SUMMARY_RETRY_DELAY * retries as u32;
                    tracing::warn!(stage, model = %ctx.model, %error, retries, "compaction summary request failed; retrying");
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(SummarizerError::Cancelled),
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
                Err(error) => {
                    progress.finish(stage, &ctx.model, "failed");
                    tracing::warn!(stage, model = %ctx.model, %error, "compaction summary request failed");
                    return Err(SummarizerError::Failed(error.to_string()));
                }
            }
        };

        if cancel.is_cancelled() {
            return Err(SummarizerError::Cancelled);
        }

        let message = result.into_message();
        match message {
            Message::Assistant {
                content,
                stop_reason,
                error_message,
                ..
            } => {
                if stop_reason == StopReason::Error {
                    return Err(SummarizerError::Failed(
                        error_message.unwrap_or_else(|| "Unknown error".into()),
                    ));
                }
                if stop_reason == StopReason::Length {
                    return Err(SummarizerError::Failed(
                        "compaction summary truncated: output token limit reached before completion"
                            .into(),
                    ));
                }
                let attempted_tool = content.iter().find_map(|c| match c {
                    Content::ToolCall { name, .. } => Some(name.as_str()),
                    _ => None,
                });
                let text = content
                    .iter()
                    .filter_map(|c| match c {
                        Content::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let extracted = prompt::extract_summary(&text);

                let invalid_reason = if let Some(tool_name) = attempted_tool {
                    Some(format!(
                        "model called tool {tool_name:?} during context summarization"
                    ))
                } else if extracted.trim().is_empty() {
                    Some("summary output was empty".to_string())
                } else {
                    None
                };

                if let Some(reason) = invalid_reason {
                    if validation_attempt < SUMMARY_VALIDATION_RETRIES {
                        tracing::warn!(
                            stage,
                            model = %ctx.model,
                            attempt = validation_attempt + 1,
                            max_attempts = SUMMARY_VALIDATION_RETRIES + 1,
                            %reason,
                            "Context summarization produced invalid output, retrying with feedback"
                        );
                        messages.push(Message::User {
                            provenance: None,
                            content: vec![Content::Text {
                                text: format!(
                                    "Your previous response was invalid ({reason}). \
                                     Do NOT call any tools. Output ONLY the structured \
                                     continuation summary wrapped in <summary></summary> tags."
                                ),
                            }],
                            timestamp: now_ms(),
                        });
                        continue;
                    }
                    return Err(SummarizerError::Failed(format!(
                        "invalid compaction summary after {} attempts: {reason}",
                        validation_attempt + 1
                    )));
                }
                return Ok(extracted);
            }
            _ => return Err(SummarizerError::Failed("Unexpected response type".into())),
        }
    }

    Err(SummarizerError::Failed(
        "compaction summary validation exhausted".into(),
    ))
}

/// Track timings only; never retain or log streamed summary/thinking text.
struct RequestProgress {
    started: Instant,
    first_event_ms: Option<u64>,
    first_content_ms: Option<u64>,
    first_text_ms: Option<u64>,
    text_bytes: usize,
}

impl RequestProgress {
    fn new() -> Self {
        Self {
            started: Instant::now(),
            first_event_ms: None,
            first_content_ms: None,
            first_text_ms: None,
            text_bytes: 0,
        }
    }

    fn observe(&mut self, event: &StreamEvent, observer: &Option<CompactionObserver>) {
        let elapsed_ms = self.started.elapsed().as_millis() as u64;
        self.first_event_ms.get_or_insert(elapsed_ms);
        let has_content = match event {
            StreamEvent::TextDelta { delta, .. } if !delta.is_empty() => {
                self.first_text_ms.get_or_insert(elapsed_ms);
                self.text_bytes += delta.len();
                true
            }
            StreamEvent::ThinkingDelta { delta, .. } => !delta.is_empty(),
            _ => false,
        };
        if has_content && self.first_content_ms.is_none() {
            self.first_content_ms = Some(elapsed_ms);
            notify_compaction_activity(observer, CompactionActivity::Generating);
        }
    }

    fn finish(&self, stage: &str, model: &str, status: &str) {
        tracing::info!(
            stage,
            model,
            status,
            elapsed_ms = self.started.elapsed().as_millis() as u64,
            first_event_ms = self.first_event_ms,
            first_content_ms = self.first_content_ms,
            first_text_ms = self.first_text_ms,
            streamed_text_bytes = self.text_bytes,
            "compaction summary request finished"
        );
    }
}

/// Format file operations as XML tags (appended to LLM summary).
fn format_file_ops_xml(file_ops: &FileOps) -> String {
    let mut sections: Vec<String> = Vec::new();

    let read_only = file_ops.read_only();
    if !read_only.is_empty() {
        let files: Vec<&str> = read_only.iter().map(|s| s.as_str()).collect();
        sections.push(format!("<read-files>\n{}\n</read-files>", files.join("\n")));
    }

    let modified = file_ops.modified();
    if !modified.is_empty() {
        let files: Vec<&str> = modified.iter().map(|s| s.as_str()).collect();
        sections.push(format!(
            "<modified-files>\n{}\n</modified-files>",
            files.join("\n")
        ));
    }

    if sections.is_empty() {
        String::new()
    } else {
        format!("\n\n{}", sections.join("\n\n"))
    }
}
