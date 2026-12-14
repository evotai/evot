//! Framing for steering messages that arrive while the run is working.
//!
//! A steering message drained while foreground tool work is in flight joins
//! the current run instead of starting a new one. Without a note, the model
//! reads it as a fresh question: it often replies once and ends the run,
//! dropping the unfinished work.

use crate::types::AgentMessage;
use crate::types::InputDelivery;
use crate::types::Message;

pub(super) const STEER_NOTICE_KIND: &str = "steer_notice";

/// Frame mid-run user steering when a genuine user-authored steering message
/// (never a runtime notice or post-settlement `FollowUp`) arrived either while
/// a foreground tool batch was in flight OR while an active step checklist is
/// open.
pub(super) fn should_frame_steer(
    messages: &[AgentMessage],
    interrupted_foreground_tool_batch: bool,
    has_active_steps: bool,
) -> bool {
    if !interrupted_foreground_tool_batch && !has_active_steps {
        return false;
    }
    messages.iter().any(|message| match message {
        AgentMessage::Llm(Message::User { provenance, .. }) => provenance
            .as_ref()
            .is_none_or(|p| p.has_authored_user_input() && p.delivery != InputDelivery::FollowUp),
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

const STEER_FRAMING_BACKGROUND_TEXT: &str =
    "The user sent this message while you were working and background tasks are \
     running. Reply to it, and either continue independent work with a tool \
     call or wait if blocked on the running background tasks.";

const ACTIVE_STEPS_STEER_HINT: &str =
    "If this message changes scope, order, or priorities, update the active \
     checklist with update_steps (sending the full revised list) in the same \
     turn; if it cancels or replaces the remaining plan, mark superseded steps \
     skipped.";

/// Append a runtime notice after mid-run steering messages.
///
/// `skipped_tool_calls` reports that tool calls from the previous response
/// were skipped so the model could read the messages first.
/// `has_active_steps` appends a reminder to revise the active `update_steps`
/// checklist when the steering message alters or supersedes the plan.
/// `has_running_background_tasks` softens the mandatory-tool-call wording when
/// foreground work was detached to the background.
pub(super) fn frame(
    mut messages: Vec<AgentMessage>,
    skipped_tool_calls: bool,
    has_active_steps: bool,
    has_running_background_tasks: bool,
) -> Vec<AgentMessage> {
    if should_frame_steer(&messages, true, has_active_steps) {
        messages.push(AgentMessage::Llm(Message::runtime_user(
            notice_text(
                skipped_tool_calls,
                has_active_steps,
                has_running_background_tasks,
            ),
            STEER_NOTICE_KIND,
            None,
        )));
    }
    messages
}

fn notice_text(
    skipped_tool_calls: bool,
    has_active_steps: bool,
    has_running_background_tasks: bool,
) -> String {
    let base = if has_running_background_tasks && !skipped_tool_calls {
        STEER_FRAMING_BACKGROUND_TEXT
    } else {
        STEER_FRAMING_TEXT
    };
    let mut body = if skipped_tool_calls {
        format!(
            "{base} Tool calls from your previous response that had not \
             started were skipped so you could read it first; re-issue any that are still needed."
        )
    } else {
        base.to_string()
    };
    if has_active_steps {
        body.push(' ');
        body.push_str(ACTIVE_STEPS_STEER_HINT);
    }
    format!("{SYSTEM_MESSAGE_PREAMBLE}\n<SYSTEM_MESSAGE>\n{body}\n</SYSTEM_MESSAGE>")
}
