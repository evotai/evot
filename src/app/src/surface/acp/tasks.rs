//! A session's background tasks, timers and crons, pushed to the client as
//! the `_evot/background_tasks` extension notification.
//!
//! ACP v1 has no update for work that outlives a tool call, so clients that
//! understand this extension can list it apart from the transcript. Clients
//! that don't ignore it, as ACP requires for `_`-prefixed methods.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use evot_engine::tools::ProcessStatus;
use evot_engine::tools::ProcessSummary;
use evot_engine::tools::TaskKind;
use serde::Serialize;
use tokio_util::sync::CancellationToken;

use super::connection::Connection;
use crate::agent::Agent;

/// Agent → client notification carrying the session's task list.
pub(super) const TASKS_METHOD: &str = "_evot/background_tasks";
/// Client → agent request stopping one listed task.
pub(super) const STOP_METHOD: &str = "_evot/background_tasks/stop";

/// How often the session's tasks are compared with the last notification.
const POLL: Duration = Duration::from_secs(1);
const PROMPT_LABEL_CHARS: usize = 60;

/// `agentCapabilities._meta` announcing the extension, so a client can tell
/// an evot that never sends it from one with nothing running yet.
pub(super) fn capability() -> agent_client_protocol_schema::v1::Meta {
    let mut meta = agent_client_protocol_schema::v1::Meta::new();
    meta.insert(
        "evot/backgroundTasks".into(),
        serde_json::json!({"notification": TASKS_METHOD, "stop": STOP_METHOD}),
    );
    meta
}

/// One task as the client sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TaskView {
    pub(super) task_id: String,
    /// `shell`, `timer` or `cron`.
    pub(super) kind: &'static str,
    /// `running`, `completed`, `failed`, `timed_out` or `killed`.
    pub(super) status: &'static str,
    pub(super) label: String,
    pub(super) command: String,
    /// `agent` or `user` (a `!command`).
    pub(super) origin: &'static str,
    pub(super) started_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) output_path: Option<String>,
    /// Timers and crons: what the agent is asked to do when it fires.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cron_expression: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) next_fire_at_ms: Option<u64>,
}

impl TaskView {
    fn from_summary(summary: &ProcessSummary) -> Self {
        let output_path = summary.output_path.to_string_lossy();
        Self {
            task_id: summary.task_id.clone(),
            kind: summary.kind.as_str(),
            status: summary.status.as_str(),
            label: label(summary),
            command: summary.command.clone(),
            origin: summary.origin.as_str(),
            started_at_ms: summary.started_at_ms,
            exit_code: summary.exit_code,
            output_path: (!output_path.is_empty()).then(|| output_path.into_owned()),
            prompt: summary.timer_prompt.clone(),
            cron_expression: summary.cron_expression.clone(),
            next_fire_at_ms: summary.next_fire_at_ms,
        }
    }

    fn running(&self) -> bool {
        self.status == "running"
    }
}

/// Shells by their description, else their command; schedules by their
/// span or expression and the start of their prompt.
fn label(summary: &ProcessSummary) -> String {
    if summary.kind == TaskKind::Shell {
        return summary
            .description
            .as_deref()
            .map(str::trim)
            .filter(|description| !description.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| evot_engine::tools::task_label(&summary.command));
    }
    let prompt = summary
        .timer_prompt
        .as_deref()
        .map(|prompt| prompt.split_whitespace().collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    if prompt.is_empty() {
        return summary.command.clone();
    }
    let short = match prompt.char_indices().nth(PROMPT_LABEL_CHARS) {
        Some((end, _)) => format!("{}…", &prompt[..end]),
        None => prompt,
    };
    format!("{} · {short}", summary.command)
}

/// What the client was last told, so only changes are sent.
#[derive(Default)]
pub(super) struct TaskWatch {
    sent: HashMap<String, TaskView>,
}

impl TaskWatch {
    /// The next notification's tasks, or `None` when nothing changed.
    ///
    /// The list holds every running background task, so a running task the
    /// client knows but the list lacks is gone. Ended tasks are listed once,
    /// when they end. A foreground command is the running tool call itself
    /// and appears only once it moves to the background.
    pub(super) fn next(&mut self, summaries: &[ProcessSummary]) -> Option<Vec<TaskView>> {
        let mut changed = false;
        let mut tasks = Vec::new();
        let mut current = HashMap::new();
        for summary in summaries {
            if summary.status == ProcessStatus::RunningForeground {
                continue;
            }
            let view = TaskView::from_summary(summary);
            let fresh = self.sent.get(&view.task_id) != Some(&view);
            changed |= fresh;
            if fresh || view.running() {
                tasks.push(view.clone());
            }
            current.insert(view.task_id.clone(), view);
        }
        changed |= self
            .sent
            .iter()
            .any(|(id, view)| view.running() && !current.contains_key(id));
        self.sent = current;
        changed.then_some(tasks)
    }
}

/// Notify the client of the session's task changes until `stop` is cancelled.
pub(super) fn watch(
    agent: Arc<Agent>,
    connection: Arc<Connection>,
    session_id: String,
    stop: CancellationToken,
) {
    tokio::spawn(async move {
        let mut watch = TaskWatch::default();
        let mut tick = tokio::time::interval(POLL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                () = stop.cancelled() => return,
                _ = tick.tick() => {}
            }
            if let Some(tasks) = watch.next(&agent.background_processes(&session_id)) {
                connection.notify(
                    TASKS_METHOD,
                    serde_json::json!({"sessionId": session_id, "tasks": tasks}),
                );
            }
        }
    });
}
