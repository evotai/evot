//! Current tool availability at the model boundary, independent of UI state.

use std::collections::BTreeSet;

use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Message;

/// History can outlive a run-scoped capability (for example, `/loop stop`
/// removes the scheduler tools), or name a tool this run never had (an
/// imported session, a hallucinated call). Preserve that history, but
/// explicitly retire its tool-dependent instructions in the next model request.
/// Derive this from the actual run tools so resume, retries and custom history
/// conversion cannot miss a one-shot UI notification. The reminder is
/// request-local, not another persisted user turn.
pub fn tool_availability_reminder(
    messages: &[Message],
    tools: &[Box<dyn AgentTool>],
) -> Option<Message> {
    let mut unavailable: BTreeSet<&str> = messages
        .iter()
        .filter_map(|message| match message {
            Message::Assistant { content, .. } => Some(content),
            _ => None,
        })
        .flatten()
        .filter_map(|block| match block {
            Content::ToolCall { name, .. } => Some(name.as_str()),
            _ => None,
        })
        .collect();
    // Match each distinct name once, not every call in a long-lived session.
    unavailable.retain(|name| {
        !tools.iter().any(|tool| tool.matches_call_name(name))
            && !is_superseded_by_active_tool(name, tools)
    });
    if unavailable.is_empty() {
        return None;
    }

    // JSON quoting keeps names as data, not instructions. Tool definitions in
    // this request remain the authority; historical calls never grant access.
    let names = serde_json::json!(unavailable);
    Some(Message::runtime_user(
        format!(
            "<system-reminder>\n\
             Tools called earlier in this conversation are not declared in this \
             run: {names}.\n\
             Earlier instructions to call these tools or continue a workflow that \
             requires them are no longer active. Do not call them, emulate them with \
             other tools, or restart their workflow on your own. If the user wants \
             that workflow back, say so and let them re-enable it. Follow the user's \
             current request using only the tools declared now.\n\
             </system-reminder>"
        ),
        "tool_availability",
        None,
    ))
}

/// Build an inline mid-conversation dynamic instruction update (MCDI-style)
/// that appends dynamic guidance without mutating the cached top-level system
/// prompt. Merged into the preceding `ToolResult` when following tool output.
pub fn format_system_instruction_update(kind: &str, body: &str) -> Message {
    Message::runtime_user(
        format!(
            "<system_instruction_update kind=\"{kind}\">\n{body}\n</system_instruction_update>"
        ),
        "system_instruction_update",
        None,
    )
}

/// Legacy background tool names consolidated into unified engine tools.
/// When the replacement tool is active in this run, historical calls from an
/// older binary should not trigger a revoked-workflow reminder every turn.
fn is_superseded_by_active_tool(historical_name: &str, tools: &[Box<dyn AgentTool>]) -> bool {
    let normalized = historical_name.to_ascii_lowercase().replace('-', "_");
    let replacement = match normalized.as_str() {
        "task_list" | "tasklist" | "task_output" | "taskoutput" | "task_send_input"
        | "tasksendinput" | "task_stop" | "taskstop" => "manage_task",
        "schedule_timer" | "scheduletimer" => "schedule",
        _ => return false,
    };
    tools.iter().any(|tool| tool.matches_call_name(replacement))
}
