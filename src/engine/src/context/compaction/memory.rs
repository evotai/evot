//! Memory extraction — the cumulative [`CompactionState`] carried across
//! compactions (file ops, environment facts, completed requests), read from
//! the messages a compaction evicts.

use super::config::append_auxiliary_context;
use super::config::combine_auxiliary_sections;
use super::config::compact_summary_text;
use super::config::truncate_summary;
use super::config::CompactionConfig;
use super::types::CompactionState;
use super::types::FileOps;
use crate::time::now_ms;
use crate::types::*;

/// Finalized summary text and cumulative cross-compaction state, shared by the
/// in-memory engine executor and session-level compaction orchestrators.
pub struct AssembledCompaction {
    pub rendered_summary: String,
    pub context_summary_text: String,
    pub state: CompactionState,
}

/// Locate the previously-injected compaction summary user message in `messages`
/// so follow-up compactions feed the prior summary once via `previous_summary`.
pub fn recorded_summary_index(
    messages: &[AgentMessage],
    prev_state: Option<&CompactionState>,
) -> Option<usize> {
    let expected = prev_state?.context_summary_message.as_deref()?;
    messages
        .iter()
        .position(|message| exact_user_text(message) == Some(expected))
}

/// Extract plain text when `message` is a single-block user text message.
pub fn exact_user_text(message: &AgentMessage) -> Option<&str> {
    let AgentMessage::Llm(Message::User { content, .. }) = message else {
        return None;
    };
    match content.as_slice() {
        [Content::Text { text }] => Some(text.as_str()),
        _ => None,
    }
}

/// Build cumulative `CompactionState`, merge auxiliary sections (including
/// `# User Objectives (Verbatim)` when `include_verbatim_objectives` is true),
/// and frame the context summary message.
#[allow(clippy::too_many_arguments)]
pub fn assemble_compacted_state(
    evicted: &[AgentMessage],
    split_prefix: Option<&[AgentMessage]>,
    prev_state: Option<&CompactionState>,
    extra_file_ops: Option<&FileOps>,
    plain_summary: String,
    auxiliary_context: Option<String>,
    include_verbatim_objectives: bool,
    config: &CompactionConfig,
) -> AssembledCompaction {
    let mut state = build_state(evicted, split_prefix, prev_state);
    if let Some(extra) = extra_file_ops {
        state.file_ops.read.extend(extra.read.iter().cloned());
        state.file_ops.written.extend(extra.written.iter().cloned());
        state.file_ops.edited.extend(extra.edited.iter().cloned());
    }
    let verbatim_objectives = include_verbatim_objectives
        .then(|| format_user_objectives_snapshot(&state))
        .flatten();
    let combined_aux = combine_auxiliary_sections([verbatim_objectives, auxiliary_context]);
    let rendered_summary = truncate_summary(
        &append_auxiliary_context(&plain_summary, combined_aux.as_deref()),
        config.summary_max_bytes(),
    );
    let context_summary_text = compact_summary_text(&rendered_summary);
    state.last_summary = Some(plain_summary);
    state.context_summary_message = Some(context_summary_text.clone());
    AssembledCompaction {
        rendered_summary,
        context_summary_text,
        state,
    }
}

/// Build the cumulative state from evicted messages + previous state.
pub fn build_state(
    evicted: &[AgentMessage],
    split_prefix: Option<&[AgentMessage]>,
    prev_state: Option<&CompactionState>,
) -> CompactionState {
    let file_ops = extract_file_ops(evicted, prev_state);
    let env_discoveries = extract_env_discoveries(evicted, prev_state);
    let completed_requests = extract_user_requests(evicted);
    let primary_requests = extract_primary_user_requests(evicted);

    let mut all_requests = prev_state
        .map(|s| s.completed_requests.clone())
        .unwrap_or_default();
    all_requests.extend(completed_requests);
    // Keep bounded
    if all_requests.len() > 20 {
        all_requests = all_requests.split_off(all_requests.len() - 20);
    }

    let mut all_primary = prev_state
        .map(|s| s.primary_requests.clone())
        .unwrap_or_default();
    for req in primary_requests {
        if all_primary.last().map(String::as_str) != Some(req.as_str()) {
            all_primary.push(req);
        }
    }
    if all_primary.len() > 20 {
        all_primary = all_primary.split_off(all_primary.len() - 20);
    }

    // Include split prefix file ops
    let file_ops = if let Some(prefix) = split_prefix {
        let mut ops = file_ops;
        collect_file_ops_from_messages(prefix, &mut ops);
        ops
    } else {
        file_ops
    };

    CompactionState {
        file_ops,
        env_discoveries,
        completed_requests: all_requests,
        primary_requests: all_primary,
        timestamp: now_ms(),
        generation: prev_state.map(|s| s.generation + 1).unwrap_or(1),
        last_summary: None,
        context_summary_message: None,
    }
}

// ---------------------------------------------------------------------------
// Extraction helpers
// ---------------------------------------------------------------------------

const ANCHOR_MAX_CHARS: usize = 200;
const CONCLUSION_MAX_CHARS: usize = 300;

pub fn extract_user_requests(messages: &[AgentMessage]) -> Vec<String> {
    extract_user_requests_filtered(messages, false)
}

pub fn extract_primary_user_requests(messages: &[AgentMessage]) -> Vec<String> {
    extract_user_requests_filtered(messages, true)
}

fn extract_user_requests_filtered(messages: &[AgentMessage], primary_only: bool) -> Vec<String> {
    let mut requests = Vec::new();
    for msg in messages {
        if let AgentMessage::Llm(Message::User {
            provenance,
            content,
            ..
        }) = msg
        {
            // Skip purely runtime-injected user messages (background task
            // notifications, tool availability notices, steer framing).
            if provenance.as_ref().is_some_and(|p| p.is_runtime_only()) {
                continue;
            }
            if primary_only && provenance.as_ref().is_some_and(|p| !p.opens_user_request()) {
                continue;
            }
            let text: String = content
                .iter()
                .filter_map(|c| match c {
                    Content::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(" ");
            let trimmed = text.trim();
            if trimmed.is_empty()
                || trimmed.starts_with("[Context compacted")
                || trimmed.starts_with(super::config::COMPACT_SUMMARY_PREFIX.trim())
                || trimmed.starts_with("<task-notification>")
                || trimmed.starts_with("<system-reminder>")
            {
                continue;
            }
            let short = if trimmed.len() > ANCHOR_MAX_CHARS {
                format!(
                    "{}…",
                    &trimmed[..trimmed.floor_char_boundary(ANCHOR_MAX_CHARS)]
                )
            } else {
                trimmed.to_string()
            };
            if requests.last().map(String::as_str) != Some(short.as_str()) {
                requests.push(short);
            }
        }
    }
    requests
}

/// Deterministic verbatim user objectives section appended across compaction
/// boundaries (aligned with agy's `CaptureUserRequests` / `# USER Objective:`).
/// Keeps the original opening objective, the latest request-opening objective
/// (so short mid-run steers cannot evict the active goal), plus the latest
/// distinct user messages so repeated LLM summarization cannot paraphrase away
/// core requirements.
pub fn format_user_objectives_snapshot(state: &CompactionState) -> Option<String> {
    if state.completed_requests.is_empty() && state.primary_requests.is_empty() {
        return None;
    }
    let mut picked: Vec<&str> = Vec::new();
    // Always preserve the opening objective.
    if let Some(first) = state
        .completed_requests
        .first()
        .or_else(|| state.primary_requests.first())
    {
        picked.push(first.as_str());
    }
    // Always preserve the latest request-opening prompt even after many short
    // mid-run steering refinements.
    if let Some(latest_primary) = state.primary_requests.last() {
        if !picked.contains(&latest_primary.as_str()) {
            picked.push(latest_primary.as_str());
        }
    }
    let total = state.completed_requests.len();
    let tail_start = total.saturating_sub(5).max(1);
    for req in &state.completed_requests[tail_start.min(total)..] {
        if !picked.contains(&req.as_str()) {
            picked.push(req.as_str());
        }
    }
    let mut out = String::from("# User Objectives (Verbatim)\n");
    for (i, req) in picked.iter().enumerate() {
        out.push_str(&format!("{}. {req}\n", i + 1));
    }
    out.pop();
    Some(out)
}

pub fn extract_file_ops(
    messages: &[AgentMessage],
    prev_state: Option<&CompactionState>,
) -> FileOps {
    let mut ops = prev_state.map(|s| s.file_ops.clone()).unwrap_or_default();
    collect_file_ops_from_messages(messages, &mut ops);
    ops
}

pub(crate) fn collect_file_ops_from_messages(messages: &[AgentMessage], ops: &mut FileOps) {
    for msg in messages {
        if let AgentMessage::Llm(Message::Assistant { content, .. }) = msg {
            for block in content {
                if let Content::ToolCall {
                    name, arguments, ..
                } = block
                {
                    let path = arguments
                        .get("path")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    if let Some(path) = path {
                        match name.to_lowercase().as_str() {
                            "read" => {
                                ops.read.insert(path);
                            }
                            "write" => {
                                ops.written.insert(path);
                            }
                            "edit" => {
                                ops.edited.insert(path);
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }
}

pub fn extract_env_discoveries(
    messages: &[AgentMessage],
    prev_state: Option<&CompactionState>,
) -> Vec<String> {
    let mut env = prev_state
        .map(|s| s.env_discoveries.clone())
        .unwrap_or_default();

    for (i, msg) in messages.iter().enumerate() {
        if let AgentMessage::Llm(Message::ToolResult {
            tool_name,
            is_error: false,
            content,
            tool_call_id,
            ..
        }) = msg
        {
            if tool_name != "bash" && tool_name != "Bash" {
                continue;
            }

            let cmd =
                find_tool_call_param(messages, i, tool_call_id, "command").unwrap_or_default();

            let is_env_probe = cmd.contains("which ")
                || cmd.contains("find /")
                || cmd.contains("rustup")
                || cmd.starts_with("export PATH=");

            if !is_env_probe {
                continue;
            }

            let text: String = content
                .iter()
                .filter_map(|c| match c {
                    Content::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");

            for line in text.lines().take(5) {
                let trimmed = line.trim();
                if trimmed.contains("/bin/")
                    || trimmed.contains("/usr/")
                    || trimmed.contains("toolchain")
                    || trimmed.contains("rustup")
                {
                    let entry = if trimmed.len() > 100 {
                        format!("{}...", &trimmed[..trimmed.floor_char_boundary(97)])
                    } else {
                        trimmed.to_string()
                    };
                    if !env.contains(&entry) {
                        env.push(entry);
                    }
                    if env.len() >= 10 {
                        return env;
                    }
                    break;
                }
            }
        }
    }
    env
}

pub fn latest_assistant_text(messages: &[AgentMessage]) -> Option<String> {
    for msg in messages.iter().rev() {
        if let AgentMessage::Llm(Message::Assistant { content, .. }) = msg {
            for c in content.iter().rev() {
                if let Content::Text { text } = c {
                    let t = text.trim();
                    if t.is_empty() || is_filler(t) || t.starts_with("[Summary]") {
                        continue;
                    }
                    let trimmed = if t.chars().count() > CONCLUSION_MAX_CHARS {
                        format!(
                            "{}…",
                            t.chars().take(CONCLUSION_MAX_CHARS).collect::<String>()
                        )
                    } else {
                        t.to_string()
                    };
                    return Some(trimmed);
                }
            }
        }
    }
    None
}

fn is_filler(text: &str) -> bool {
    let t = text.trim().to_lowercase();
    matches!(
        t.as_str(),
        "done"
            | "done."
            | "ok"
            | "ok."
            | "sure"
            | "sure."
            | "i'll fix this"
            | "let me check"
            | "let me look"
    )
}

fn find_tool_call_param(
    messages: &[AgentMessage],
    tool_result_idx: usize,
    target_id: &str,
    param: &str,
) -> Option<String> {
    for msg in messages[..tool_result_idx].iter().rev() {
        if let AgentMessage::Llm(Message::Assistant { content, .. }) = msg {
            for block in content {
                if let Content::ToolCall { id, arguments, .. } = block {
                    if id == target_id {
                        return arguments
                            .get(param)
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                    }
                }
            }
        }
    }
    None
}
