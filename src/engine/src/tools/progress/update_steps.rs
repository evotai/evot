use std::collections::HashSet;

use async_trait::async_trait;
use serde::Deserialize;
use serde::Serialize;

use crate::context::COMPACT_SUMMARY_PREFIX;
use crate::types::AgentMessage;
use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Message;
use crate::types::Retention;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

const MAX_STEPS: usize = 12;
const ACTIVE_STEPS_HEADING: &str = "# Active Steps";

const DESCRIPTION_WITH_FOCUS: &str = "\
Shows the user a live checklist of the steps you are carrying out.

When to use:
- Call it once you have committed to an ordered list of 3 to 12 distinct steps for the current request, whatever their source: an approved plan, a list the user gave you, a skill's procedure, or steps you worked out yourself.
- Skip it for requests that take 1-2 steps, pure questions, and open-ended exploration where you cannot name the steps yet (use update_focus for that). Never invent steps just to fill the list.

How to use:
- Always send the full list. Each call replaces the previous one, so to re-plan, send the new list. Keep steps in the order you do them: when you split or add a step, put it where it happens, not at the end.
- Mark the step you are working on \"in_progress\"; the rest are \"pending\", \"done\", \"skipped\" or \"failed\". When you work on several steps at once (for example, parallel subagents), mark each of them \"in_progress\".
- Call it in parallel with the first tool call of a step, so it adds no extra turn: once at the start (first step in_progress), then each time you move on (mark the finished step done and the next one in_progress in the same call).
- When the last step is finished, call it once more with every step done before writing your final reply.
- Each time you mark a step done, tell the user in one or two sentences what you did and what comes next, in your message alongside that call.

Titles:
- Short and imperative (2-6 words), in plain words the user would use, e.g. \"Merge branch into main\".
- No numbers, IDs or labels from your plan (\"0.1\", \"Step 2:\", \"P0\"), and no code identifiers unless the user named them.
- Aim for 3 to 8 steps; group small tasks into one step rather than listing each.
- Keep using update_focus for the finer-grained activity inside a step.";

const DESCRIPTION_WITHOUT_FOCUS: &str = "\
Shows the user a live checklist of the steps you are carrying out.

When to use:
- Call it once you have committed to an ordered list of 3 to 12 distinct steps for the current request, whatever their source: an approved plan, a list the user gave you, a skill's procedure, or steps you worked out yourself.
- Skip it for requests that take 1-2 steps, pure questions, and open-ended exploration where you cannot name the steps yet. Never invent steps just to fill the list.

How to use:
- Always send the full list. Each call replaces the previous one, so to re-plan, send the new list. Keep steps in the order you do them: when you split or add a step, put it where it happens, not at the end.
- Mark the step you are working on \"in_progress\"; the rest are \"pending\", \"done\", \"skipped\" or \"failed\". When you work on several steps at once (for example, parallel subagents), mark each of them \"in_progress\".
- Call it in parallel with the first tool call of a step, so it adds no extra turn: once at the start (first step in_progress), then each time you move on (mark the finished step done and the next one in_progress in the same call).
- When the last step is finished, call it once more with every step done before writing your final reply.
- Each time you mark a step done, tell the user in one or two sentences what you did and what comes next, in your message alongside that call.

Titles:
- Short and imperative (2-6 words), in plain words the user would use, e.g. \"Merge branch into main\".
- No numbers, IDs or labels from your plan (\"0.1\", \"Step 2:\", \"P0\"), and no code identifiers unless the user named them.
- Aim for 3 to 8 steps; group small tasks into one step rather than listing each.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Pending,
    InProgress,
    Done,
    Skipped,
    Failed,
}

impl StepStatus {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "pending" => Some(Self::Pending),
            "in_progress" => Some(Self::InProgress),
            "done" => Some(Self::Done),
            "skipped" => Some(Self::Skipped),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::InProgress => "in_progress",
            Self::Done => "done",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepItem {
    pub title: String,
    pub status: StepStatus,
}

/// Collapse whitespace and strip accidental leading step numbers / plan labels
/// (e.g. "1. ", "Step 2: ", "0.1 ", "P0: "), matching agy's `normalizeStepTitles`.
/// Falls back to the whitespace-collapsed original if stripping leaves nothing.
pub fn normalize_step_title(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return collapsed;
    }
    let stripped = strip_leading_label(&collapsed).trim();
    if stripped.is_empty() {
        collapsed
    } else {
        stripped.to_string()
    }
}

fn strip_leading_label(s: &str) -> &str {
    // Strip optional "Step N[:.-]" / "Phase N[:.-]" prefix (case-insensitive).
    let lower = s.to_ascii_lowercase();
    for word in ["step ", "phase ", "task "] {
        if lower.starts_with(word) {
            let rest = &s[word.len()..];
            if let Some(after) = strip_numeric_prefix(rest) {
                return after;
            }
        }
    }
    // Strip "P0:", "P1 -", etc.
    if (s.starts_with('P') || s.starts_with('p'))
        && s.as_bytes().get(1).is_some_and(u8::is_ascii_digit)
    {
        if let Some(after) = strip_numeric_prefix(&s[1..]) {
            return after;
        }
    }
    // Strip "1.", "1)", "0.1", "2:" etc.
    if s.as_bytes().first().is_some_and(u8::is_ascii_digit) {
        if let Some(after) = strip_numeric_prefix(s) {
            return after;
        }
    }
    s
}

fn strip_numeric_prefix(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    let after_digits = &s[i..];
    // Require a delimiter (., ), :, -, or whitespace after dotted number like "0.1 ").
    let rest = if let Some(r) = after_digits
        .strip_prefix(':')
        .or_else(|| after_digits.strip_prefix(')'))
        .or_else(|| after_digits.strip_prefix(" - "))
        .or_else(|| after_digits.strip_prefix('-'))
    {
        r
    } else if s[..i].ends_with('.') || s[..i].contains('.') {
        after_digits
    } else {
        return None;
    };
    let trimmed = rest.trim_start();
    (!trimmed.is_empty()).then_some(trimmed)
}

pub struct UpdateStepsTool {
    with_focus_hint: bool,
}

impl UpdateStepsTool {
    pub fn new(with_focus_hint: bool) -> Self {
        Self { with_focus_hint }
    }
}

#[async_trait]
impl AgentTool for UpdateStepsTool {
    fn name(&self) -> &str {
        "update_steps"
    }

    fn name_aliases(&self) -> Vec<(String, String)> {
        vec![("claude".into(), "UpdateSteps".into())]
    }

    fn label(&self) -> &str {
        "Update Steps"
    }

    fn description(&self) -> &str {
        if self.with_focus_hint {
            DESCRIPTION_WITH_FOCUS
        } else {
            DESCRIPTION_WITHOUT_FOCUS
        }
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Update the live checklist of steps for multi-step tasks (3 to 12 steps)")
    }

    fn prompt_guidelines(&self) -> Vec<&str> {
        vec![
            "When a background `<task-notification>` arrives or a mid-turn user message changes scope, order, or priorities while you have an active checklist, call {{update_steps}} in the same turn with the full revised list.",
        ]
    }

    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "maxItems": MAX_STEPS,
                    "description": "The full ordered list of steps (at most 12). Replaces any previous list.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": {
                                "type": "string",
                                "description": "Short imperative title of the step (2-6 words), e.g. 'Merge branch into main'."
                            },
                            "status": {
                                "type": "string",
                                "enum": ["pending", "in_progress", "done", "skipped", "failed"],
                                "description": "Current status of the step."
                            }
                        },
                        "required": ["title", "status"]
                    }
                }
            },
            "required": ["steps"]
        })
    }

    async fn execute(
        &self,
        params: serde_json::Value,
        ctx: ToolContext,
    ) -> Result<ToolResult, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let normalized = parse_steps_params(&params)?;

        Ok(ToolResult {
            content: vec![Content::Text { text: "OK".into() }],
            details: serde_json::json!({
                "steps": normalized,
            }),
            retention: Retention::Normal,
        })
    }
}

fn is_update_steps_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("update_steps") || name.eq_ignore_ascii_case("updatesteps")
}

fn is_checklist_incomplete(steps: &[StepItem]) -> bool {
    steps
        .iter()
        .any(|step| !matches!(step.status, StepStatus::Done | StepStatus::Skipped))
}

fn parse_steps_params(params: &serde_json::Value) -> Result<Vec<StepItem>, ToolError> {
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

fn parse_active_steps_section(text: &str) -> Option<Vec<StepItem>> {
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

/// Return the most recent non-error checklist when at least one step is still
/// neither `done` nor `skipped`. Falls back to an `# Active Steps` block inside
/// a compaction summary so active checklists survive chained compactions.
pub fn latest_active_steps(messages: &[AgentMessage]) -> Option<Vec<StepItem>> {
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
                        return is_checklist_incomplete(&steps).then_some(steps);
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
                            return is_checklist_incomplete(&steps).then_some(steps);
                        }
                    }
                }
                // Match agy's `latestChecklist`: a fresh external user prompt
                // bounds the checklist scope so an unfinished or failed list
                // from an earlier request never resurfaces on later requests.
                // Runtime-only user messages (e.g. `<task-notification>` or
                // guard nudges) continue the current request and do not reset it.
                let is_runtime_only = provenance.as_ref().is_some_and(|p| {
                    !p.sources.is_empty()
                        && p.sources
                            .iter()
                            .all(|s| matches!(s, crate::InputSource::Runtime { .. }))
                });
                if !is_runtime_only {
                    return None;
                }
            }
            _ => {}
        }
    }
    None
}

/// True when the active conversation holds an unfinished `update_steps` checklist.
pub fn has_active_steps(messages: &[AgentMessage]) -> bool {
    latest_active_steps(messages).is_some()
}

/// Render the active unfinished checklist as a compact markdown block suitable
/// for appending to a compaction summary.
pub fn format_active_steps_snapshot(messages: &[AgentMessage]) -> Option<String> {
    let steps = latest_active_steps(messages)?;
    let mut out = format!("{ACTIVE_STEPS_HEADING}\n\n");
    for step in &steps {
        out.push_str(&format!("- [{}] {}\n", step.status.as_str(), step.title));
    }
    out.pop();
    Some(out)
}
