//! Incomplete-steps guard: when the model finishes a turn with no running
//! background tasks while an `update_steps` checklist still has open entries,
//! inject a single runtime reminder so it either completes the remaining work
//! or marks finished/skipped/failed items cleanly before handing control back.

use crate::tools::latest_active_steps;
use crate::tools::StepItem;
use crate::types::AgentMessage;
use crate::types::AgentTool;
use crate::types::Message;
use crate::types::StopReason;

pub(super) const INCOMPLETE_STEPS_GUARD_KIND: &str = "incomplete_steps_guard";

const MAX_NUDGES: usize = 1;

/// Tracks how many end-of-turn checklist closure reminders were emitted since
/// the last explicit (non-runtime) user prompt.
#[derive(Default)]
pub(super) struct IncompleteStepsGuard {
    nudges: usize,
}

impl IncompleteStepsGuard {
    pub(super) fn new() -> Self {
        Self { nudges: 0 }
    }

    /// Re-arm once a fresh user message enters the conversation (never reset on
    /// runtime reminders, preventing unbounded back-to-back nudges).
    pub(super) fn on_message(&mut self, message: &AgentMessage) {
        if is_external_user_message(message) {
            self.nudges = 0;
        }
    }

    pub(super) fn check(
        &mut self,
        assistant_message: &Message,
        messages: &[AgentMessage],
        tools: &[Box<dyn AgentTool>],
        has_running_background_tasks: bool,
    ) -> Option<AgentMessage> {
        if self.nudges >= MAX_NUDGES || has_running_background_tasks {
            return None;
        }
        if matches!(assistant_message, Message::Assistant {
            stop_reason: StopReason::Aborted | StopReason::Error | StopReason::Length,
            ..
        }) {
            return None;
        }
        if !has_update_steps_tool(tools) {
            return None;
        }
        let steps = latest_active_steps(messages)?;
        self.nudges += 1;
        Some(build_nudge(&steps))
    }
}

fn is_external_user_message(message: &AgentMessage) -> bool {
    let AgentMessage::Llm(Message::User { provenance, .. }) = message else {
        return false;
    };
    !provenance.as_ref().is_some_and(|p| {
        !p.sources.is_empty()
            && p.sources
                .iter()
                .all(|source| matches!(source, crate::InputSource::Runtime { .. }))
    })
}

fn has_update_steps_tool(tools: &[Box<dyn AgentTool>]) -> bool {
    tools.iter().any(|tool| {
        let name = tool.name();
        name.eq_ignore_ascii_case("update_steps") || name.eq_ignore_ascii_case("updatesteps")
    })
}

fn build_nudge(steps: &[StepItem]) -> AgentMessage {
    let mut open = String::new();
    for step in steps {
        open.push_str(&format!("- [{}] {}\n", step.status.as_str(), step.title));
    }
    let text = format!(
        "<system-reminder>\n\
         Your active checklist still has unfinished steps and no background tasks are running:\n\
         {open}\
         If work remains and you are not blocked waiting on the user, continue executing it now. \
         Otherwise, call update_steps once with the revised full list (marking finished, skipped, \
         or failed items accurately) before ending your reply.\n\
         </system-reminder>"
    );
    AgentMessage::Llm(Message::runtime_user(
        text,
        INCOMPLETE_STEPS_GUARD_KIND,
        None,
    ))
}
