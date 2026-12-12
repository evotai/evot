//! Decide what a completed assistant turn permits before dispatching any work.
//! No event emission, callbacks or queue reads happen here.

use crate::types::*;

pub(super) type Call = (String, String, serde_json::Value);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ToolPlan {
    Reject(&'static str),
    Dispatch,
    EndSegment,
    EndTurn,
}

impl ToolPlan {
    pub(super) fn select(message: &Message, tools: &[Box<dyn AgentTool>], calls: &[Call]) -> Self {
        debug_assert!(!calls.is_empty());
        // Repaired JSON can parse even when the response was cut off mid-argument.
        if matches!(message, Message::Assistant {
            stop_reason: StopReason::Length,
            ..
        }) {
            return Self::Reject(
                "the response hit the output token limit, so its arguments may be truncated. \
                 Re-issue the tool call with complete arguments.",
            );
        }
        let mut all_end_turn = true;
        for (_, name, _) in calls {
            let tool = tools.iter().find(|tool| tool.matches_call_name(name));
            if tool.is_some_and(|t| t.ends_segment()) {
                return if calls.len() == 1 {
                    Self::EndSegment
                } else {
                    Self::Reject(
                        "a segment-ending tool must be called alone. Re-issue it in its own response.",
                    )
                };
            }
            all_end_turn &= tool.is_some_and(|t| t.ends_turn());
        }
        if all_end_turn {
            Self::EndTurn
        } else {
            Self::Dispatch
        }
    }

    /// Failed terminal calls still require a model follow-up. Never settle a
    /// turn merely because a partial or empty result list has no errors.
    pub(super) fn settled(&self, calls: &[Call], results: &[Message]) -> bool {
        matches!(self, Self::EndTurn | Self::EndSegment)
            && calls.len() == results.len()
            && calls.iter().zip(results).all(|((id, _, _), result)| {
                matches!(result, Message::ToolResult { tool_call_id, is_error: false, .. } if tool_call_id == id)
            })
    }
}
