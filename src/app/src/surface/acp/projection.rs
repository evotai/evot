//! evot run events → ACP `session/update` payloads and the turn's stop reason.

use std::collections::HashMap;

use agent_client_protocol_schema::v1 as acp;

use crate::session::conversation::AssistantContentType;
use crate::session::conversation::RunEvent;
use crate::session::conversation::RunEventPayload;

/// Upper bound for tool output mirrored into a `tool_call_update`. The full
/// result stays in the session; clients only need enough to render it.
const MAX_TOOL_TEXT_BYTES: usize = 32 * 1024;

/// Folds one run's events into ACP updates and remembers how the turn ended.
#[derive(Default)]
pub(super) struct TurnProjection {
    /// Tool calls start `pending` because they wait for client approval.
    approval: bool,
    stop_reason: Option<String>,
    error: Option<String>,
    /// Arguments captured on `update_steps` start as a fallback if tool result
    /// details are absent.
    steps_args: HashMap<String, serde_json::Value>,
}

impl TurnProjection {
    pub(super) fn new(approval: bool) -> Self {
        Self {
            approval,
            ..Self::default()
        }
    }

    pub(super) fn apply(&mut self, event: &RunEvent) -> Option<acp::SessionUpdate> {
        match &event.payload {
            RunEventPayload::AssistantDelta {
                content_type,
                delta,
                ..
            } => {
                if delta.is_empty() {
                    return None;
                }
                let chunk = acp::ContentChunk::new(acp::ContentBlock::from(delta.clone()));
                Some(match content_type {
                    AssistantContentType::Text => acp::SessionUpdate::AgentMessageChunk(chunk),
                    AssistantContentType::Thinking => acp::SessionUpdate::AgentThoughtChunk(chunk),
                })
            }
            // Started once per executable call with validated arguments; the
            // model-stream tool deltas before it are not projected, so each ID
            // gets exactly one `tool_call`.
            RunEventPayload::ToolStarted {
                tool_call_id,
                tool_name,
                args,
                preview_command,
            } => {
                if evot_engine::tools::is_update_steps_name(tool_name) {
                    self.steps_args.insert(tool_call_id.clone(), args.clone());
                    return None;
                }
                let title = preview_command.clone().unwrap_or_else(|| tool_name.clone());
                let status = if self.approval {
                    acp::ToolCallStatus::Pending
                } else {
                    acp::ToolCallStatus::InProgress
                };
                Some(acp::SessionUpdate::ToolCall(
                    acp::ToolCall::new(tool_call_id.clone(), title)
                        .kind(tool_kind(tool_name))
                        .status(status)
                        .raw_input(args.clone()),
                ))
            }
            RunEventPayload::ToolFinished {
                tool_call_id,
                tool_name,
                content,
                is_error,
                details,
                ..
            } => {
                if evot_engine::tools::is_update_steps_name(tool_name) {
                    let saved_args = self.steps_args.remove(tool_call_id);
                    if *is_error {
                        return None;
                    }
                    let raw_steps = details
                        .get("steps")
                        .or_else(|| saved_args.as_ref().and_then(|args| args.get("steps")));
                    return raw_steps
                        .and_then(plan_entries_from_steps)
                        .map(|entries| acp::SessionUpdate::Plan(acp::Plan::new(entries)));
                }
                let status = if *is_error {
                    acp::ToolCallStatus::Failed
                } else {
                    acp::ToolCallStatus::Completed
                };
                let fields = acp::ToolCallUpdateFields::new()
                    .status(status)
                    .content(vec![acp::ToolCallContent::from(bounded(content))]);
                Some(acp::SessionUpdate::ToolCallUpdate(
                    acp::ToolCallUpdate::new(tool_call_id.clone(), fields),
                ))
            }
            RunEventPayload::AssistantCompleted {
                stop_reason,
                error_message,
                ..
            } => {
                self.stop_reason = Some(stop_reason.clone());
                if stop_reason == "error" {
                    self.error = error_message.clone().or_else(|| self.error.take());
                }
                None
            }
            RunEventPayload::LlmCallCompleted {
                usage,
                context_window,
                ..
            } if *context_window > 0 => {
                let used = usage.input + usage.cache_read + usage.cache_write + usage.output;
                Some(acp::SessionUpdate::UsageUpdate(acp::UsageUpdate::new(
                    used,
                    *context_window as u64,
                )))
            }
            RunEventPayload::Error { message } => {
                self.error = Some(message.clone());
                None
            }
            _ => None,
        }
    }

    /// Whether the turn so far ended normally, so a continuation may follow:
    /// no error, and the model was neither cut off nor aborted.
    pub(super) fn settled(&self) -> bool {
        self.error.is_none()
            && !matches!(
                self.stop_reason.as_deref(),
                Some("length" | "aborted" | "error")
            )
    }

    /// ACP stop reason for a turn that was not cancelled by the client, or the
    /// error that ended it.
    pub(super) fn finish(self) -> Result<acp::StopReason, String> {
        if let Some(error) = self.error {
            return Err(error);
        }
        Ok(match self.stop_reason.as_deref() {
            Some("length") => acp::StopReason::MaxTokens,
            Some("aborted") => acp::StopReason::Cancelled,
            _ => acp::StopReason::EndTurn,
        })
    }
}

fn plan_entries_from_steps(raw: &serde_json::Value) -> Option<Vec<acp::PlanEntry>> {
    let items = raw.as_array()?;
    let mut entries = Vec::with_capacity(items.len());
    for item in items {
        let title = item.get("title").and_then(|v| v.as_str())?;
        let normalized = evot_engine::tools::normalize_step_title(title);
        if normalized.is_empty() {
            continue;
        }
        let status = match item.get("status").and_then(|v| v.as_str()) {
            Some("in_progress") => acp::PlanEntryStatus::InProgress,
            Some("done" | "skipped") => acp::PlanEntryStatus::Completed,
            Some("pending" | "failed") => acp::PlanEntryStatus::Pending,
            _ => continue,
        };
        entries.push(acp::PlanEntry::new(
            normalized,
            acp::PlanEntryPriority::Medium,
            status,
        ));
    }
    (!entries.is_empty()).then_some(entries)
}

pub(super) fn tool_kind(name: &str) -> acp::ToolKind {
    match name {
        "bash" => acp::ToolKind::Execute,
        "read" => acp::ToolKind::Read,
        "write" | "edit" => acp::ToolKind::Edit,
        "grep" | "glob" | "semantic_code_search" => acp::ToolKind::Search,
        "web_fetch" => acp::ToolKind::Fetch,
        _ => acp::ToolKind::Other,
    }
}

pub(super) fn bounded(text: &str) -> String {
    if text.len() <= MAX_TOOL_TEXT_BYTES {
        return text.to_string();
    }
    let mut end = MAX_TOOL_TEXT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[truncated]", &text[..end])
}
