//! Framing for steering messages that arrive while the run is working.
//!
//! A steering message drained after a provider response joins the current run
//! instead of starting a new one. Without a note, the model reads it as a fresh
//! question: it often replies once and ends the run, dropping the unfinished
//! work. The notice says when the message arrived and asks the model to keep
//! going unless the message replaces or stops that work.

use crate::types::AgentMessage;
use crate::types::Message;

pub(super) const STEER_NOTICE_KIND: &str = "steer_notice";

/// Append a runtime notice after mid-run steering messages.
///
/// `skipped_tool_calls` reports that tool calls from the previous response
/// were skipped so the model could read the messages first.
pub(super) fn frame(
    mut messages: Vec<AgentMessage>,
    skipped_tool_calls: bool,
) -> Vec<AgentMessage> {
    let has_user_message = messages
        .iter()
        .any(|message| matches!(message, AgentMessage::Llm(Message::User { .. })));
    if has_user_message {
        messages.push(AgentMessage::Llm(Message::runtime_user(
            notice_text(skipped_tool_calls),
            STEER_NOTICE_KIND,
            None,
        )));
    }
    messages
}

fn notice_text(skipped_tool_calls: bool) -> String {
    let skipped = if skipped_tool_calls {
        " Tool calls from your previous response that had not started were skipped so \
         you could read it first; re-issue any that are still needed."
    } else {
        ""
    };
    format!(
        "<system-reminder>\n\
         The user sent the message above while you were working.{skipped} Reply to it, \
         continue any unfinished work it does not replace, and include your next tool \
         call in this response. End the turn without a tool call only if the message \
         asks you to stop or wait, or no work remains.\n\
         </system-reminder>"
    )
}
