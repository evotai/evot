//! Conversation checklist derivation, validation, and compaction snapshots.

use std::collections::HashSet;

use super::types::normalize_step_title;
use super::types::StepItem;
use super::types::StepStatus;
use super::types::ACTIVE_STEPS_HEADING;
use super::types::MAX_STEPS;
use crate::context::COMPACT_SUMMARY_PREFIX;
use crate::types::AgentMessage;
use crate::types::Content;
use crate::types::Message;
use crate::types::ToolError;

pub fn is_update_steps_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("update_steps") || name.eq_ignore_ascii_case("updatesteps")
}

pub(crate) fn parse_steps_params(params: &serde_json::Value) -> Result<Vec<StepItem>, ToolError> {
    let raw_steps = params["steps"]
        .as_array()
        .ok_or_else(|| ToolError::InvalidArgs("steps must be an array".into()))?;
    if raw_steps.is_empty() {
        return Err(ToolError::InvalidArgs("steps must not be empty".into()));
    }
    if raw_steps.len() > MAX_STEPS {
        return Err(ToolError::InvalidArgs(format!(
            "at most {MAX_STEPS} steps are allowed, got {}",
            raw_steps.len()
        )));
    }

    let mut normalized = Vec::with_capacity(raw_steps.len());
    for (idx, item) in raw_steps.iter().enumerate() {
        let raw_title = item["title"]
            .as_str()
            .ok_or_else(|| ToolError::InvalidArgs(format!("step {idx} has an empty title")))?;
        let title = normalize_step_title(raw_title);
        if title.is_empty() {
            return Err(ToolError::InvalidArgs(format!(
                "step {idx} has an empty title"
            )));
        }
        let raw_status = item["status"].as_str().unwrap_or("");
        let status = StepStatus::parse(raw_status).ok_or_else(|| {
            ToolError::InvalidArgs(format!(
                "step {idx} has invalid status {raw_status:?}; use pending, in_progress, done, skipped or failed"
            ))
        })?;
        normalized.push(StepItem { title, status });
    }
    Ok(normalized)
}

pub(crate) fn parse_active_steps_section(text: &str) -> Option<Vec<StepItem>> {
    let mut lines = text.lines();
    lines.find(|line| line.trim() == ACTIVE_STEPS_HEADING)?;
    let mut steps = Vec::new();
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if !steps.is_empty() {
                break;
            }
            continue;
        }
        if trimmed.starts_with('#') {
            break;
        }
        let rest = trimmed.strip_prefix("- [")?;
        let (raw_status, raw_title) = rest.split_once(']')?;
        let status = StepStatus::parse(raw_status)?;
        let title = normalize_step_title(raw_title);
        if title.is_empty() {
            continue;
        }
        steps.push(StepItem { title, status });
        if steps.len() >= MAX_STEPS {
            break;
        }
    }
    (!steps.is_empty()).then_some(steps)
}

/// Find the most recent valid checklist belonging to the current user request.
///
/// A fresh request-opening prompt (`Prompt` or post-settlement `FollowUp`)
/// bounds the scan. Mid-run user steering (`Steer`) and runtime notices
/// continue the active request so its checklist survives until revised.
fn latest_scoped_checklist(messages: &[AgentMessage]) -> Option<Vec<StepItem>> {
    let errored_ids: HashSet<&str> = messages
        .iter()
        .filter_map(|message| match message {
            AgentMessage::Llm(Message::ToolResult {
                tool_call_id,
                is_error: true,
                ..
            }) => Some(tool_call_id.as_str()),
            _ => None,
        })
        .collect();

    for message in messages.iter().rev() {
        match message {
            AgentMessage::Llm(Message::Assistant { content, .. }) => {
                for block in content.iter().rev() {
                    let Content::ToolCall {
                        id,
                        name,
                        arguments,
                        ..
                    } = block
                    else {
                        continue;
                    };
                    if !is_update_steps_name(name) || errored_ids.contains(id.as_str()) {
                        continue;
                    }
                    if let Ok(steps) = parse_steps_params(arguments) {
                        return Some(steps);
                    }
                }
            }
            AgentMessage::Llm(Message::User {
                content,
                provenance,
                ..
            }) => {
                for block in content.iter().rev() {
                    let Content::Text { text } = block else {
                        continue;
                    };
                    if text.starts_with(COMPACT_SUMMARY_PREFIX) {
                        if let Some(steps) = parse_active_steps_section(text) {
                            return Some(steps);
                        }
                    }
                }
                if provenance.as_ref().is_none_or(|p| p.opens_user_request()) {
                    return None;
                }
            }
            _ => {}
        }
    }
    None
}

/// Return the most recent non-error checklist when at least one step keeps the
/// live tray open (`pending`, `in_progress`, or `failed`). Falls back to an
/// `# Active Steps` block inside a compaction summary across compactions.
pub fn latest_active_steps(messages: &[AgentMessage]) -> Option<Vec<StepItem>> {
    let steps = latest_scoped_checklist(messages)?;
    steps
        .iter()
        .any(|step| step.status.keeps_tray_open())
        .then_some(steps)
}

/// Return the most recent non-error checklist when at least one step is still
/// unfinished (`pending` or `in_progress`). Used by `IncompleteStepsGuard` so
/// terminal `done` / `skipped` / `failed` checklists settle without looping.
pub fn latest_unfinished_steps(messages: &[AgentMessage]) -> Option<Vec<StepItem>> {
    let steps = latest_scoped_checklist(messages)?;
    steps
        .iter()
        .any(|step| step.status.is_unfinished())
        .then_some(steps)
}

/// True when the active conversation holds a checklist that stays open in the
/// live tray (`pending`, `in_progress`, or `failed`).
pub fn has_active_steps(messages: &[AgentMessage]) -> bool {
    latest_active_steps(messages).is_some()
}

/// True when the active conversation holds unfinished (`pending` / `in_progress`)
/// steps requiring either more execution or explicit closure.
pub fn has_unfinished_steps(messages: &[AgentMessage]) -> bool {
    latest_unfinished_steps(messages).is_some()
}

/// Render the active checklist as a compact markdown block suitable for
/// appending to a compaction summary.
pub fn format_active_steps_snapshot(messages: &[AgentMessage]) -> Option<String> {
    let steps = latest_active_steps(messages)?;
    let mut out = format!("{ACTIVE_STEPS_HEADING}\n\n");
    for step in &steps {
        out.push_str(&format!("- [{}] {}\n", step.status.as_str(), step.title));
    }
    out.pop();
    Some(out)
}
