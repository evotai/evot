//! Reclaim transform — always-on, lossless cleanup.
//!
//! Clears expired `Retention::CurrentRun` tool results once their run is over
//! (a later user message exists), replacing the content with a short marker.

use crate::context::tokens::content_tokens;
use crate::context::tokens::message_tokens;
use crate::types::*;

/// Minimum byte length for an old `Retention::Normal` tool result to be
/// mechanically trimmed before escalating to a full LLM compaction.
pub const DEFAULT_MICRO_RECLAIM_MIN_BYTES: usize = 8 * 1024;

const MICRO_RECLAIM_PREVIEW_BYTES: usize = 320;
const MICRO_RECLAIM_MARKER: &str = "bytes cleared from older";

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct MicroReclaimStats {
    pub cleared_results: usize,
    pub cleared_images: usize,
    pub saved_tokens: usize,
}

/// Mechanically slim bulky `Retention::Normal` tool results and inline images
/// strictly older than the protected recent tail (aligned with agy's
/// `stepcompactor` pre-summarization pass). Preserves a short head preview and
/// any saved output-file path so the model can still inspect full output via
/// `read` or `search_transcript`.
pub fn micro_reclaim_old_tool_results(
    messages: &mut [AgentMessage],
    keep_recent_tokens: usize,
    min_bytes: usize,
) -> MicroReclaimStats {
    if messages.len() < 3 {
        return MicroReclaimStats::default();
    }

    // Walk backwards to protect the recent tail budget AND at least the latest
    // request-opening user turn (falling back to latest non-runtime user turn).
    // A brief mid-run steer must not shrink the protected tool-result tail of
    // the active request.
    let mut kept_tokens = 0usize;
    let mut protect_from = messages.len();
    for i in (0..messages.len()).rev() {
        kept_tokens = kept_tokens.saturating_add(message_tokens(&messages[i]));
        protect_from = i;
        if kept_tokens >= keep_recent_tokens {
            break;
        }
    }
    let last_request_user = messages
        .iter()
        .rposition(|m| {
            matches!(
                m,
                AgentMessage::Llm(Message::User { provenance, .. })
                    if provenance.as_ref().is_none_or(|p| p.opens_user_request())
            )
        })
        .or_else(|| {
            messages.iter().rposition(|m| {
                matches!(
                    m,
                    AgentMessage::Llm(Message::User { provenance, .. })
                        if provenance.as_ref().is_none_or(|p| p.has_authored_user_input())
                )
            })
        });
    if let Some(last_user) = last_request_user {
        protect_from = protect_from.min(last_user);
    }

    let mut stats = MicroReclaimStats::default();
    for msg in messages.iter_mut().take(protect_from) {
        let AgentMessage::Llm(Message::ToolResult {
            tool_name,
            content,
            retention: Retention::Normal,
            ..
        }) = msg
        else {
            continue;
        };

        let before_tokens = content_tokens(content);
        let mut modified = false;

        // 1. Strip inline images from old tool results.
        let mut new_content = Vec::with_capacity(content.len());
        let mut text_total_bytes = 0usize;
        let mut all_text = String::new();
        for block in content.iter() {
            match block {
                Content::Image { .. } => {
                    stats.cleared_images += 1;
                    modified = true;
                    new_content.push(Content::Text {
                        text: format!("[image omitted from older {tool_name} result]"),
                    });
                }
                Content::Text { text } => {
                    text_total_bytes += text.len();
                    if !all_text.is_empty() {
                        all_text.push('\n');
                    }
                    all_text.push_str(text);
                    new_content.push(block.clone());
                }
                other => new_content.push(other.clone()),
            }
        }

        // 2. Replace bulky old text payloads with preview + saved-path pointer.
        if text_total_bytes >= min_bytes && !all_text.contains(MICRO_RECLAIM_MARKER) {
            let preview_end = all_text.floor_char_boundary(MICRO_RECLAIM_PREVIEW_BYTES);
            let preview = all_text[..preview_end].trim_end();
            let saved_hint = extract_saved_path_hint(&all_text)
                .map(|p| format!("; full output at {p}"))
                .unwrap_or_default();
            let summary_block = format!(
                "{preview}\n\n[... {text_total_bytes} bytes cleared from older {tool_name} result{saved_hint}; use read or search_transcript if needed ...]"
            );
            let non_text: Vec<Content> = new_content
                .into_iter()
                .filter(|b| !matches!(b, Content::Text { .. }))
                .collect();
            let mut compacted = vec![Content::Text {
                text: summary_block,
            }];
            compacted.extend(non_text);
            new_content = compacted;
            stats.cleared_results += 1;
            modified = true;
        }

        if modified {
            let after_tokens = content_tokens(&new_content);
            if after_tokens < before_tokens {
                *content = new_content;
                stats.saved_tokens = stats
                    .saved_tokens
                    .saturating_add(before_tokens - after_tokens);
            }
        }
    }

    stats
}

fn extract_saved_path_hint(text: &str) -> Option<&str> {
    for marker in [
        "Full output saved to: ",
        "Full output: ",
        "Output file: ",
        "was saved to:\n",
        "was saved to: ",
    ] {
        if let Some(idx) = text.find(marker) {
            let rest = text[idx + marker.len()..].trim_start();
            let end = rest
                .find(|c: char| c.is_whitespace() || c == ']' || c == ')')
                .unwrap_or(rest.len());
            let candidate = rest[..end].trim();
            if !candidate.is_empty() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Run reclaim on all messages. Returns transformed messages and the number of
/// `CurrentRun` tool results that were cleared.
pub fn run(messages: Vec<AgentMessage>) -> (Vec<AgentMessage>, usize) {
    clear_current_run(messages)
}

fn clear_current_run(messages: Vec<AgentMessage>) -> (Vec<AgentMessage>, usize) {
    // Mark which messages have a subsequent request-opening user message
    // (`Prompt` or post-settlement `FollowUp`). Mid-run `Steer` and runtime
    // notices remain part of the current run and must not clear its results.
    let mut has_user_after = vec![false; messages.len()];
    let mut seen_user = false;
    for i in (0..messages.len()).rev() {
        has_user_after[i] = seen_user;
        if matches!(
            &messages[i],
            AgentMessage::Llm(Message::User { provenance, .. })
                if provenance.as_ref().is_none_or(|p| p.opens_user_request())
        ) {
            seen_user = true;
        }
    }

    let mut reclaimed = 0usize;
    let result = messages
        .into_iter()
        .enumerate()
        .map(|(idx, msg)| {
            let should_clear = matches!(
                &msg,
                AgentMessage::Llm(Message::ToolResult {
                    retention: Retention::CurrentRun,
                    ..
                })
            ) && has_user_after[idx];

            if !should_clear {
                return msg;
            }

            if let AgentMessage::Llm(Message::ToolResult {
                tool_call_id,
                tool_name,
                content,
                is_error,
                timestamp,
                retention,
            }) = msg
            {
                let before_tokens = content_tokens(&content);
                let marker = vec![Content::Text {
                    text: format!("[{tool_name} result cleared after use]"),
                }];
                let marker_tokens = content_tokens(&marker);
                let replacement = if marker_tokens < before_tokens {
                    marker
                } else {
                    Vec::new()
                };

                reclaimed += 1;

                AgentMessage::Llm(Message::ToolResult {
                    tool_call_id,
                    tool_name,
                    content: replacement,
                    is_error,
                    timestamp,
                    retention,
                })
            } else {
                msg
            }
        })
        .collect();

    (result, reclaimed)
}
