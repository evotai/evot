//! Background process control on the agent.

use super::agent::Agent;
use crate::base::error::Result;

impl Agent {
    /// Launch a user-initiated `!command` in the background for a session.
    pub async fn start_user_background_process(
        &self,
        session_id: &str,
        command: String,
    ) -> Result<evot_engine::tools::ProcessSummary> {
        let cwd = std::path::PathBuf::from(self.cwd());
        let manager = self.assembler.processes.acquire(session_id)?;
        if manager.step_floor() == 0 {
            if let Ok(entries) = self.storage.load_active_entries(session_id).await {
                if let Some(last) = entries.last() {
                    manager.sync_step_floor(last.seq);
                }
            }
        }
        self.assembler
            .processes
            .start_user_background(session_id, command, cwd)
            .await
    }

    /// Listing view of a session's background tasks. Uses the summary form so a
    /// polling caller never copies captured output.
    pub fn background_processes(
        &self,
        session_id: &str,
    ) -> Vec<evot_engine::tools::ProcessSummary> {
        self.assembler.processes.summaries(session_id)
    }

    /// Restore any persisted schedules and undelivered notifications for
    /// `session_id` without waiting for a user turn (e.g. immediately upon
    /// `/resume` or `evot -c`), returning the current task summaries.
    pub async fn restore_session_schedules(
        &self,
        session_id: &str,
    ) -> Result<Vec<evot_engine::tools::ProcessSummary>> {
        self.assembler
            .ensure_session_schedules_restored(session_id, self.storage.as_ref())
            .await?;
        Ok(self.background_processes(session_id))
    }

    pub async fn send_background_process_input(
        &self,
        session_id: &str,
        task_id: &str,
        input: &str,
        close_stdin: bool,
    ) -> Result<evot_engine::tools::ProcessSummary> {
        self.assembler
            .processes
            .send_input(session_id, task_id, input, close_stdin)
            .await
    }

    pub async fn stop_background_process(
        &self,
        session_id: &str,
        task_id: &str,
    ) -> Result<Option<evot_engine::tools::ProcessSummary>> {
        self.assembler
            .processes
            .stop_background(session_id, task_id)
            .await
    }

    /// Trigger an active schedule (timer or cron) immediately on user demand.
    /// Stamps an external wake handoff lease before publishing so the calling
    /// interactive host owns the resulting wake turn without racing headless
    /// backend auto-wake.
    pub fn trigger_background_schedule(
        &self,
        session_id: &str,
        task_id: &str,
    ) -> Result<Option<evot_engine::tools::ProcessSummary>> {
        self.assembler
            .processes
            .record_external_wake_handoff(session_id);
        self.assembler
            .processes
            .trigger_schedule_now(session_id, task_id)
    }

    /// Detach every foreground shell in a session, returning how many moved.
    ///
    /// The processes keep running; only the waiting ends. Used when the user
    /// wants the turn back without discarding work in flight.
    pub fn background_foreground_processes(
        &self,
        session_id: &str,
        reason: evot_engine::tools::BackgroundReason,
    ) -> usize {
        self.assembler
            .processes
            .background_foreground(session_id, reason)
    }

    /// Blocking `task_output` waits in flight for a session.
    ///
    /// Such a wait holds the whole turn while the task it watches is already
    /// backgrounded, so there is no foreground shell to detach — the UI needs
    /// this count to know ctrl+b has something to release.
    pub fn blocking_task_waits(&self, session_id: &str) -> usize {
        self.assembler.processes.blocking_waiters(session_id)
    }

    /// End in-flight blocking waits, returning how many were released.
    ///
    /// The watched tasks keep running; only the waiting ends.
    pub fn release_blocking_task_waits(&self, session_id: &str) -> usize {
        self.assembler
            .processes
            .release_blocking_waiters(session_id)
    }

    /// Completion notices queued for a session but not yet delivered to a turn.
    ///
    /// Non-consuming: the caller is deciding *whether* to open a turn, and a
    /// turn is the only thing that can actually carry these. `build_turn`
    /// drains them via `take_notifications`.
    pub fn pending_process_notifications(&self, session_id: &str) -> usize {
        self.assembler.processes.pending_notifications(session_id)
    }

    pub fn pending_process_wake_notifications(&self, session_id: &str) -> usize {
        self.assembler
            .processes
            .pending_wake_notifications(session_id)
    }

    /// Whether a session still has agent work that ends on its own and will
    /// report back: a non-daemon background shell, a subagent, or a one-shot
    /// timer. Recurring crons are excluded.
    pub fn has_finite_background_work(&self, session_id: &str) -> bool {
        self.assembler
            .processes
            .has_running_finite_agent_tasks(session_id)
    }

    pub async fn wait_for_process_wake(
        &self,
        session_id: &str,
        coalesce_ms: u64,
        timeout_ms: u64,
    ) -> bool {
        self.assembler
            .processes
            .wait_for_wake_notification(
                session_id,
                std::time::Duration::from_millis(coalesce_ms),
                std::time::Duration::from_millis(timeout_ms),
            )
            .await
    }

    pub async fn stop_all_background_processes(
        &self,
        session_id: &str,
    ) -> Vec<evot_engine::tools::ProcessSummary> {
        self.assembler
            .processes
            .stop_all_background(session_id)
            .await
    }

    /// Kill every background process across all sessions, synchronously.
    ///
    /// Used on process-exit paths that bypass async teardown, where waiting is
    /// not possible and orphaned children are the failure mode.
    pub fn kill_all_background_processes_now(&self) -> usize {
        self.assembler.processes.kill_all_now()
    }
}
