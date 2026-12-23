//! Inline-tool-call guard: detect a model that wrote a tool call as plain text
//! (copying the `[Historical tool call] {...}` replay record) instead of
//! calling the tool. Such a reply ends with a normal `stop`, so without this
//! guard the run finishes as if the work was done while nothing was executed.

use crate::provider::anthropic::request::HISTORICAL_TOOL_CALL_MARKER;
use crate::time::now_ms;
use crate::types::*;

/// Maximum number of nudges before the run fails visibly.
const MAX_RETRIES: usize = 2;

pub(super) const INLINE_TOOL_CALL_GUARD_KIND: &str = "inline_tool_call_guard";

/// Tracks text-only replies that imitate a tool call and injects nudges.
pub struct InlineToolCallGuard {
    retries: usize,
}

impl Default for InlineToolCallGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl InlineToolCallGuard {
    pub fn new() -> Self {
        Self { retries: 0 }
    }

    /// Whether the nudge budget is spent: another imitated call means the
    /// model cannot be steered back to real tool calls in this run.
    pub fn exhausted(&self) -> bool {
        self.retries >= MAX_RETRIES
    }

    /// A real tool call (or any normal reply) ends the streak.
    pub fn reset(&mut self) {
        self.retries = 0;
    }

    /// Returns a steering message when the reply wrote a tool call as text and
    /// a retry is still allowed.
    pub fn check(&mut self, message: &Message) -> Option<AgentMessage> {
        if !is_inline_tool_call(message) {
            self.reset();
            return None;
        }
        if self.exhausted() {
            return None;
        }
        self.retries += 1;
        Some(build_nudge())
    }
}

/// True for a completed reply with no real tool call whose text holds a line
/// shaped like a replayed call record: the marker followed by a JSON object.
/// A reply that only mentions the marker in a sentence does not match.
pub fn is_inline_tool_call(message: &Message) -> bool {
    let Message::Assistant {
        content,
        stop_reason: StopReason::Stop,
        ..
    } = message
    else {
        return false;
    };
    if content
        .iter()
        .any(|block| matches!(block, Content::ToolCall { .. }))
    {
        return false;
    }
    content.iter().any(|block| match block {
        Content::Text { text } => text.lines().any(|line| {
            line.trim_start()
                .strip_prefix(HISTORICAL_TOOL_CALL_MARKER)
                .is_some_and(|rest| rest.trim_start().starts_with('{'))
        }),
        _ => false,
    })
}

fn build_nudge() -> AgentMessage {
    let text = format!(
        "<system-reminder>\n\
         Status: Your previous reply wrote a tool call as plain text \
         (`{HISTORICAL_TOOL_CALL_MARKER} {{...}}`). That text was NOT executed: no command ran \
         and no file changed. The marker only labels records of past tool activity. Do not \
         write it. If the work still needs that tool, call it now with a real tool call and \
         the same arguments. Otherwise answer in normal prose.\n\
         </system-reminder>"
    );
    AgentMessage::Llm(Message::User {
        provenance: Some(crate::InputProvenance::runtime(
            1,
            INLINE_TOOL_CALL_GUARD_KIND,
            None,
        )),
        content: vec![Content::Text { text }],
        timestamp: now_ms(),
    })
}
