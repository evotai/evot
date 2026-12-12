//! Framing for steering messages that arrive while the run is working.
//!
//! A steering message drained while foreground tool work is in flight joins
//! the current run instead of starting a new one. Without a note, the model
//! reads it as a fresh question: it often replies once and ends the run,
//! dropping the unfinished work.

use crate::types::AgentMessage;
use crate::types::InputSource;
use crate::types::Message;

pub(super) const STEER_NOTICE_KIND: &str = "steer_notice";

/// Mirror agy's `prehooks.shouldFrameSteer`: frame steering ONLY when a genuine
/// user-authored message (not purely runtime notices) arrived while an
/// unfinished foreground tool batch was in flight.
pub(super) fn should_frame_steer(
    messages: &[AgentMessage],
    interrupted_foreground_tool_batch: bool,
) -> bool {
    if !interrupted_foreground_tool_batch {
        return false;
    }
    messages.iter().any(|message| match message {
        AgentMessage::Llm(Message::User { provenance, .. }) => {
            !provenance.as_ref().is_some_and(|p| {
                p.sources
                    .iter()
                    .all(|s| matches!(s, InputSource::Runtime { .. }))
            })
        }
        _ => false,
    })
}

const SYSTEM_MESSAGE_PREAMBLE: &str =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. \
     It is provided by the system as important information to pay attention to.";

const STEER_FRAMING_TEXT: &str =
    "The user sent this message while you were working. Reply to it, continue \
     any unfinished work it does not replace, and include your next tool call \
     in this turn.";

const ACTIVE_STEPS_STEER_HINT: &str =
    "If this message changes scope, order, or priorities, update the active \
     checklist with update_steps (sending the full revised list) in the same turn.";

/// Append a runtime notice after mid-run steering messages.
///
/// `skipped_tool_calls` reports that tool calls from the previous response
/// were skipped so the model could read the messages first.
/// `has_active_steps` appends a reminder to revise the active `update_steps`
/// checklist when the steering message alters the plan.
pub(super) fn frame(
    mut messages: Vec<AgentMessage>,
    skipped_tool_calls: bool,
    has_active_steps: bool,
) -> Vec<AgentMessage> {
    if should_frame_steer(&messages, true) {
        messages.push(AgentMessage::Llm(Message::runtime_user(
            notice_text(skipped_tool_calls, has_active_steps),
            STEER_NOTICE_KIND,
            None,
        )));
    }
    messages
}

fn notice_text(skipped_tool_calls: bool, has_active_steps: bool) -> String {
    let mut body = if skipped_tool_calls {
        format!(
            "{STEER_FRAMING_TEXT} Tool calls from your previous response that had not \
             started were skipped so you could read it first; re-issue any that are still needed."
        )
    } else {
        STEER_FRAMING_TEXT.to_string()
    };
    if has_active_steps {
        body.push(' ');
        body.push_str(ACTIVE_STEPS_STEER_HINT);
    }
    format!("{SYSTEM_MESSAGE_PREAMBLE}\n<SYSTEM_MESSAGE>\n{body}\n</SYSTEM_MESSAGE>")
}
