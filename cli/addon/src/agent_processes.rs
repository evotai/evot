//! Background process control on `NapiAgent`.

use evot::api::BackgroundReason;
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::agent::NapiAgent;

#[napi]
impl NapiAgent {
    #[napi]
    pub async fn start_user_background_process(
        &self,
        session_id: String,
        command: String,
    ) -> Result<String> {
        let summary = self
            .agent
            .start_user_background_process(&session_id, command)
            .await
            .map_err(|e| Error::from_reason(format!("start user background process: {e}")))?;
        serialize_process_summary(summary)
    }

    #[napi]
    pub fn background_processes(&self, session_id: String) -> Result<String> {
        serialize_process_summaries(self.agent.background_processes(&session_id))
    }

    #[napi]
    pub async fn restore_session_schedules(&self, session_id: String) -> Result<String> {
        let summaries = self
            .agent
            .restore_session_schedules(&session_id)
            .await
            .map_err(|e| Error::from_reason(format!("restore session schedules: {e}")))?;
        serialize_process_summaries(summaries)
    }

    #[napi]
    pub async fn send_background_process_input(
        &self,
        session_id: String,
        task_id: String,
        input: String,
        close_stdin: Option<bool>,
    ) -> Result<String> {
        let summary = self
            .agent
            .send_background_process_input(
                &session_id,
                &task_id,
                &input,
                close_stdin.unwrap_or(false),
            )
            .await
            .map_err(|e| Error::from_reason(format!("send background process input: {e}")))?;
        serialize_process_summary(summary)
    }

    #[napi]
    pub async fn stop_background_process(
        &self,
        session_id: String,
        task_id: String,
    ) -> Result<Option<String>> {
        let summary = self
            .agent
            .stop_background_process(&session_id, &task_id)
            .await
            .map_err(|e| Error::from_reason(format!("stop background process: {e}")))?;
        summary.map(serialize_process_summary).transpose()
    }

    #[napi]
    pub fn trigger_background_schedule(
        &self,
        session_id: String,
        task_id: String,
    ) -> Result<Option<String>> {
        let summary = self
            .agent
            .trigger_background_schedule(&session_id, &task_id)
            .map_err(|e| Error::from_reason(format!("trigger background schedule: {e}")))?;
        summary.map(serialize_process_summary).transpose()
    }

    /// Detach every foreground shell in a session so the turn can be reclaimed.
    ///
    /// The processes keep running; only the waiting ends. Returns how many moved.
    #[napi]
    pub fn background_foreground_processes(&self, session_id: String) -> u32 {
        self.agent
            .background_foreground_processes(&session_id, BackgroundReason::UserRequested)
            as u32
    }

    /// Same detach, attributed to a queued message needing delivery.
    ///
    /// Steering is only inspected between tool calls, so a foreground shell
    /// holds a typed message until it finishes. Detaching lets the message land
    /// while the command keeps running.
    #[napi]
    pub fn background_foreground_processes_for_message(&self, session_id: String) -> u32 {
        self.agent
            .background_foreground_processes(&session_id, BackgroundReason::MessageDelivery)
            as u32
    }

    /// Blocking `task_output` waits in flight for this session.
    ///
    /// Such a wait holds the turn while the task it watches is already
    /// backgrounded, so no foreground shell exists to detach.
    #[napi]
    pub fn blocking_task_waits(&self, session_id: String) -> u32 {
        self.agent.blocking_task_waits(&session_id) as u32
    }

    /// End in-flight blocking waits, returning how many were released. The
    /// watched tasks keep running; only the waiting ends.
    #[napi]
    pub fn release_blocking_task_waits(&self, session_id: String) -> u32 {
        self.agent.release_blocking_task_waits(&session_id) as u32
    }

    /// Completion notices queued for this session but not yet delivered.
    ///
    /// Does not consume them: only a turn can carry them, so the UI polls this
    /// to decide whether to open one.
    #[napi]
    pub fn pending_process_notifications(&self, session_id: String) -> u32 {
        self.agent.pending_process_notifications(&session_id) as u32
    }

    #[napi]
    pub fn pending_process_wake_notifications(&self, session_id: String) -> u32 {
        self.agent.pending_process_wake_notifications(&session_id) as u32
    }

    /// Wait asynchronously for an agent-waking process notification on
    /// `session_id`, coalescing burst completions within `coalesce_ms` (default
    /// 100ms) up to `timeout_ms` (default 5000ms, clamped to 50..=30000ms).
    #[napi]
    pub async fn wait_for_process_wake(
        &self,
        session_id: String,
        coalesce_ms: Option<u32>,
        timeout_ms: Option<u32>,
    ) -> bool {
        let coalesce = u64::from(coalesce_ms.unwrap_or(100)).min(2_000);
        let timeout = u64::from(timeout_ms.unwrap_or(5_000)).clamp(50, 30_000);
        self.agent
            .wait_for_process_wake(&session_id, coalesce, timeout)
            .await
    }

    #[napi]
    pub async fn stop_all_background_processes(&self, session_id: String) -> Result<String> {
        serialize_process_summaries(self.agent.stop_all_background_processes(&session_id).await)
    }

    /// Kill every background process across all sessions without awaiting.
    /// Safe to call immediately before `fastExit`, which skips async teardown.
    #[napi]
    pub fn kill_all_background_processes_now(&self) -> u32 {
        self.agent.kill_all_background_processes_now() as u32
    }
}

fn process_summary_json(summary: &evot_engine::tools::ProcessSummary) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("task_id".into(), serde_json::json!(summary.task_id));
    if let Some(step_index) = summary.step_index {
        map.insert("step_index".into(), serde_json::json!(step_index));
    }
    map.insert("kind".into(), serde_json::json!(summary.kind.as_str()));
    map.insert("origin".into(), serde_json::json!(summary.origin.as_str()));
    map.insert("command".into(), serde_json::json!(summary.command));
    map.insert("description".into(), serde_json::json!(summary.description));
    map.insert(
        "recent_output".into(),
        serde_json::json!(summary.recent_output),
    );
    map.insert(
        "quiet_for_ms".into(),
        serde_json::json!(summary.quiet_for.as_millis()),
    );
    map.insert("cwd".into(), serde_json::json!(summary.cwd));
    map.insert("output_path".into(), serde_json::json!(summary.output_path));
    map.insert("status".into(), serde_json::json!(summary.status.as_str()));
    map.insert("exit_code".into(), serde_json::json!(summary.exit_code));
    map.insert(
        "started_at_ms".into(),
        serde_json::json!(summary.started_at_ms),
    );
    map.insert(
        "elapsed_ms".into(),
        serde_json::json!(summary.elapsed.as_millis()),
    );
    if let Some(duration) = summary.timer_duration {
        map.insert(
            "timer_duration_ms".into(),
            serde_json::json!(duration.as_millis()),
        );
    }
    if let Some(condition) = &summary.timer_condition {
        map.insert("timer_condition".into(), serde_json::json!(condition));
    }
    if let Some(prompt) = &summary.timer_prompt {
        map.insert("timer_prompt".into(), serde_json::json!(prompt));
    }
    if let Some(expr) = &summary.cron_expression {
        map.insert("cron_expression".into(), serde_json::json!(expr));
    }
    if let Some(next_ms) = summary.next_fire_at_ms {
        map.insert("next_fire_at_ms".into(), serde_json::json!(next_ms));
    }
    if let Some(iters) = summary.cron_iterations {
        map.insert("cron_iterations".into(), serde_json::json!(iters));
    }
    if let Some(max_iters) = summary.cron_max_iterations {
        map.insert("cron_max_iterations".into(), serde_json::json!(max_iters));
    }
    if summary.cancelled_early {
        map.insert("cancelled_early".into(), serde_json::json!(true));
    }
    map.insert(
        "output_file_truncated".into(),
        serde_json::json!(summary.output_file_truncated),
    );
    map.insert(
        "stopped_by_user".into(),
        serde_json::json!(summary.stopped_by_user),
    );
    if summary.is_daemon {
        map.insert("is_daemon".into(), serde_json::json!(true));
    }
    if let Some(prompt) = &summary.waiting_for_input {
        map.insert("waiting_for_input".into(), serde_json::json!(prompt));
    }
    if let Some(timeout) = summary.notification_timeout {
        map.insert(
            "notification_timeout_secs".into(),
            serde_json::json!(timeout.as_secs()),
        );
    }
    serde_json::Value::Object(map)
}

fn serialize_process_summary(summary: evot_engine::tools::ProcessSummary) -> Result<String> {
    serde_json::to_string(&process_summary_json(&summary))
        .map_err(|e| Error::from_reason(format!("serialize background process: {e}")))
}

fn serialize_process_summaries(
    summaries: Vec<evot_engine::tools::ProcessSummary>,
) -> Result<String> {
    let values = summaries
        .iter()
        .map(process_summary_json)
        .collect::<Vec<_>>();
    serde_json::to_string(&values)
        .map_err(|e| Error::from_reason(format!("serialize background processes: {e}")))
}
