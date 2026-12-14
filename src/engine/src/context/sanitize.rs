//! Normalize tool exchanges without changing persisted transcripts.
//!
//! Missing outcomes become explicit failed results, never invented successful
//! executions. Duplicate or displaced results cannot satisfy a later exchange.

use std::collections::HashSet;

use crate::types::*;

/// Complete missing results before the next user/assistant message or EOF.
/// Preserve assistant content (including signed thinking) and call order.
/// UI-only extensions do not interrupt an exchange. Failed/aborted assistant
/// turns are not replayed, nor are tool results belonging only to those turns.
pub fn sanitize_tool_pairs(messages: Vec<AgentMessage>) -> Vec<AgentMessage> {
    let mut result = Vec::with_capacity(messages.len());
    let mut pending: Vec<(String, String)> = Vec::new();
    let mut unanswered = HashSet::new();
    let mut timestamp = 0;

    for message in messages {
        match message {
            AgentMessage::Llm(Message::Assistant {
                mut content,
                stop_reason,
                model,
                provider,
                usage,
                timestamp: assistant_timestamp,
                error_message,
                response_id,
            }) => {
                complete_exchange(&mut result, &mut pending, &mut unanswered, timestamp);
                if matches!(stop_reason, StopReason::Error | StopReason::Aborted) {
                    continue;
                }
                content.retain(|block| match block {
                    Content::ToolCall { id, .. } => unanswered.insert(id.clone()),
                    _ => true,
                });
                pending = content
                    .iter()
                    .filter_map(|block| match block {
                        Content::ToolCall { id, name, .. } => Some((id.clone(), name.clone())),
                        _ => None,
                    })
                    .collect();
                timestamp = assistant_timestamp;
                result.push(AgentMessage::Llm(Message::Assistant {
                    content,
                    stop_reason,
                    model,
                    provider,
                    usage,
                    timestamp: assistant_timestamp,
                    error_message,
                    response_id,
                }));
            }
            AgentMessage::Llm(Message::ToolResult {
                ref tool_call_id, ..
            }) => {
                if unanswered.remove(tool_call_id) {
                    result.push(message);
                }
            }
            AgentMessage::Llm(Message::User { .. }) => {
                complete_exchange(&mut result, &mut pending, &mut unanswered, timestamp);
                result.push(message);
            }
            AgentMessage::Extension(_) => result.push(message),
        }
    }
    complete_exchange(&mut result, &mut pending, &mut unanswered, timestamp);
    result
}

fn complete_exchange(
    result: &mut Vec<AgentMessage>,
    pending: &mut Vec<(String, String)>,
    unanswered: &mut HashSet<String>,
    timestamp: u64,
) {
    for (id, name) in pending.drain(..) {
        if unanswered.remove(&id) {
            result.push(AgentMessage::Llm(Message::ToolResult {
                tool_call_id: id,
                tool_name: name,
                content: vec![Content::Text {
                    text: "No result provided".into(),
                }],
                is_error: true,
                // Stable across repeated normalization; this is a missing
                // historical outcome, not a tool execution happening now.
                timestamp,
                retention: Retention::Normal,
            }));
        }
    }
    unanswered.clear();
}

/// Runtime notice kinds that should ride inside an immediately preceding
/// `ToolResult` instead of creating a synthetic `user` turn right after tool
/// output (aligned with agy's `mergeSystemMessagesIntoPrecedingToolResult`).
fn is_mergeable_runtime_notice(message: &Message) -> bool {
    let Message::User {
        provenance: Some(provenance),
        content,
        ..
    } = message
    else {
        return false;
    };
    if content.is_empty()
        || !content
            .iter()
            .all(|block| matches!(block, Content::Text { .. }))
    {
        return false;
    }
    provenance.sources.iter().any(|source| {
        matches!(
            source,
            InputSource::Runtime { kind, .. }
                if matches!(kind.as_str(), "tool_availability" | "system_instruction_update")
        )
    })
}

/// Merge inline runtime system notices (`tool_availability`,
/// `system_instruction_update`) into an immediately preceding `ToolResult`
/// message so non-Anthropic providers never receive a spurious trailing `user`
/// turn between `tool_result` and the next `assistant` response.
pub fn merge_runtime_notices_into_preceding_tool_result(messages: Vec<Message>) -> Vec<Message> {
    let mut merged: Vec<Message> = Vec::with_capacity(messages.len());
    for message in messages {
        if is_mergeable_runtime_notice(&message) {
            if let Some(Message::ToolResult { content: prev, .. }) = merged.last_mut() {
                if let Message::User { content, .. } = message {
                    for block in content {
                        if let Content::Text { text } = block {
                            if !text.trim().is_empty() {
                                prev.push(Content::Text {
                                    text: format!("\n\n{text}"),
                                });
                            }
                        }
                    }
                    continue;
                }
            }
        }
        merged.push(message);
    }
    merged
}

fn is_mergeable_ephemeral_guard(message: &Message) -> bool {
    let Message::User {
        provenance: Some(provenance),
        content,
        ..
    } = message
    else {
        return false;
    };
    !content.is_empty()
        && content
            .iter()
            .all(|block| matches!(block, Content::Text { .. }))
        && provenance.is_ephemeral_guard()
}

/// Coalesce text-only ephemeral runtime guard notices (`steer_notice`,
/// `incomplete_steps_guard`, `thinking_only_guard`, etc.) into an immediately
/// preceding `Message::User` turn so non-Anthropic providers see one coherent
/// user message instead of consecutive fragmented `"role": "user"` turns.
pub fn merge_ephemeral_guards_into_preceding_user(messages: Vec<Message>) -> Vec<Message> {
    let mut merged: Vec<Message> = Vec::with_capacity(messages.len());
    for message in messages {
        if is_mergeable_ephemeral_guard(&message) {
            if let Some(Message::User { content: prev, .. }) = merged.last_mut() {
                if let Message::User { content, .. } = message {
                    for block in content {
                        if let Content::Text { text } = block {
                            if !text.trim().is_empty() {
                                prev.push(Content::Text {
                                    text: format!("\n\n{text}"),
                                });
                            }
                        }
                    }
                    continue;
                }
            }
        }
        merged.push(message);
    }
    merged
}
