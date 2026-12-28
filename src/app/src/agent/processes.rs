//! Session-scoped background process registries.
//!
//! One `ProcessManager` per interactive session survives per-turn tool
//! reconstruction. The registry owns admission (a bounded number of retained
//! managers, reclaiming idle ones first) and every lifecycle operation the
//! product exposes for background tasks. It never awaits while locked.

use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use evot_engine::tools::BackgroundReason;
use evot_engine::tools::PersistedMessage;
use evot_engine::tools::PersistedSchedule;
use evot_engine::tools::ProcessManager;
use evot_engine::tools::ProcessStatus;
use evot_engine::tools::ProcessSummary;
use parking_lot::Mutex;

use crate::base::error::EvotError;
use crate::base::error::Result;

const PROCESS_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SESSION_PROCESS_MANAGERS: usize = 256;
/// Grace period after an external interactive watcher (`wait_for_process_wake`)
/// returns before backend idle auto-wake may assume the UI detached. Covers the
/// async NAPI/JS hop between `waitForProcessWake() -> true` and `runQuery('')`
/// so headless backend wake never steals (and gets aborted by) a TUI wake.
const EXTERNAL_WAKE_HANDOFF_GRACE: Duration = Duration::from_millis(750);

/// Session-scoped persistence callback for active schedules (keeps
/// `ProcessRegistry` decoupled from concrete storage backends).
pub type SessionScheduleSaver = Arc<dyn Fn(String, Vec<PersistedSchedule>) + Send + Sync>;

/// Session-scoped persistence callback for undelivered bus messages.
pub type SessionMessageSaver = Arc<dyn Fn(String, Vec<PersistedMessage>) + Send + Sync>;

#[derive(Default)]
pub struct ProcessRegistry {
    managers: Mutex<HashMap<String, Arc<ProcessManager>>>,
    schedule_saver: Mutex<Option<SessionScheduleSaver>>,
    message_saver: Mutex<Option<SessionMessageSaver>>,
    /// Sessions already restored from persisted schedules in this process.
    schedules_restored: Mutex<HashSet<String>>,
    /// Sessions already told which transcript-announced tasks died with a
    /// previous process. Announcing once is enough; the notice stays in the
    /// context the model reads.
    orphans_announced: Mutex<HashSet<String>>,
    /// Signals waiters watching a session that did not yet have a manager when
    /// the watch started (and wakes them on retire/teardown).
    registry_notify: Arc<tokio::sync::Notify>,
    /// Refcount of interactive external surfaces (e.g. TUI REPL) actively
    /// awaiting `wait_for_wake_notification` per session, so backend idle wake
    /// scheduling defers cleanly instead of stealing live streamed runs.
    external_wake_watchers: Arc<Mutex<HashMap<String, usize>>>,
    /// Timestamp of the most recent `woke == true` handoff to an external UI
    /// watcher per session, bridging the brief gap while the TUI handles
    /// `waitForProcessWake() -> true` and submits `query('')` back into Rust.
    last_external_wake_handoff: Arc<Mutex<HashMap<String, Instant>>>,
}

struct ExternalWakeWatcherGuard {
    watchers: Arc<Mutex<HashMap<String, usize>>>,
    session_id: String,
}

impl Drop for ExternalWakeWatcherGuard {
    fn drop(&mut self) {
        let mut guard = self.watchers.lock();
        if let Some(count) = guard.get_mut(&self.session_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.remove(&self.session_id);
            }
        }
    }
}

impl Drop for ProcessRegistry {
    fn drop(&mut self) {
        self.terminate_all();
    }
}

impl ProcessRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_schedule_saver(&self, saver: SessionScheduleSaver) {
        *self.schedule_saver.lock() = Some(saver);
    }

    pub fn set_message_saver(&self, saver: SessionMessageSaver) {
        *self.message_saver.lock() = Some(saver);
    }

    pub fn get(&self, session_id: &str) -> Option<Arc<ProcessManager>> {
        self.managers.lock().get(session_id).cloned()
    }

    /// Return the session's manager, creating one when the session has none.
    ///
    /// Idle managers nobody else references are dropped first; when the
    /// retained set is still full, reclaimable ones give up their outputs.
    pub fn acquire(&self, session_id: &str) -> Result<Arc<ProcessManager>> {
        let mut managers = self.managers.lock();
        managers.retain(|_, manager| !manager.is_idle() || Arc::strong_count(manager) > 1);
        if let Some(manager) = managers.get(session_id) {
            return Ok(manager.clone());
        }
        if managers.len() >= MAX_SESSION_PROCESS_MANAGERS {
            let reclaimable = managers
                .iter()
                .filter(|(_, manager)| Arc::strong_count(manager) == 1 && manager.is_reclaimable())
                .map(|(session_id, _)| session_id.clone())
                .collect::<Vec<_>>();
            for reclaimable_id in reclaimable {
                if managers.len() < MAX_SESSION_PROCESS_MANAGERS {
                    break;
                }
                if let Some(manager) = managers.remove(&reclaimable_id) {
                    manager.cleanup_reclaimable_outputs();
                }
            }
        }
        if managers.len() >= MAX_SESSION_PROCESS_MANAGERS {
            return Err(EvotError::Run(format!(
                "too many sessions with retained background tasks (limit: {MAX_SESSION_PROCESS_MANAGERS}); inspect or clear completed tasks before starting another interactive session"
            )));
        }
        let manager = Arc::new(ProcessManager::for_session(session_id));
        if let Some(saver) = self.schedule_saver.lock().clone() {
            let sid = session_id.to_string();
            manager.set_schedule_persister(Arc::new(move |schedules| {
                saver(sid.clone(), schedules);
            }));
        }
        if let Some(saver) = self.message_saver.lock().clone() {
            let sid = session_id.to_string();
            manager.set_message_persister(Arc::new(move |messages| {
                saver(sid.clone(), messages);
            }));
        }
        managers.insert(session_id.to_string(), manager.clone());
        drop(managers);
        self.registry_notify.notify_waiters();
        Ok(manager)
    }

    /// Record whether `session_id` has already restored persisted schedules in
    /// this process. Returns true once per session (until retired).
    pub fn mark_schedules_restored(&self, session_id: &str) -> bool {
        self.schedules_restored
            .lock()
            .insert(session_id.to_string())
    }

    /// Record that `session_id` has been told about its orphaned tasks.
    /// Returns false when it already had been, so a notice is worded once.
    pub fn mark_orphans_announced(&self, session_id: &str) -> bool {
        self.orphans_announced.lock().insert(session_id.to_string())
    }

    /// Forget the session's manager and terminate everything it still runs.
    /// The caller holds the session lifecycle gate through this operation and
    /// any clear/delete that follows, so no new turn acquires a replacement.
    pub async fn retire(&self, session_id: &str) {
        self.orphans_announced.lock().remove(session_id);
        self.schedules_restored.lock().remove(session_id);
        self.last_external_wake_handoff.lock().remove(session_id);
        let manager = self.managers.lock().remove(session_id);
        if let Some(manager) = manager {
            manager
                .terminate_all_and_wait(PROCESS_SHUTDOWN_TIMEOUT)
                .await;
        }
        let saver = self.schedule_saver.lock().clone();
        if let Some(saver) = saver {
            saver(session_id.to_string(), Vec::new());
        }
    }

    /// Launch a user-initiated `!command` in the background (origin = User).
    pub async fn start_user_background(
        &self,
        session_id: &str,
        command: String,
        cwd: std::path::PathBuf,
    ) -> Result<ProcessSummary> {
        let manager = self.acquire(session_id)?;
        let output_dir = std::env::temp_dir().join("evot-tasks");
        manager
            .start_user_command(command, cwd, output_dir)
            .await
            .map_err(|e| EvotError::Run(e.to_string()))
    }

    /// Listing view of a session's background tasks. Uses the summary form so a
    /// polling caller never copies captured output.
    pub fn summaries(&self, session_id: &str) -> Vec<ProcessSummary> {
        self.get(session_id)
            .map(|manager| manager.summaries())
            .unwrap_or_default()
    }

    /// Deliver stdin input (and optional EOF) to a running background shell task.
    pub async fn send_input(
        &self,
        session_id: &str,
        task_id: &str,
        input: &str,
        close_stdin: bool,
    ) -> Result<ProcessSummary> {
        let Some(manager) = self.get(session_id) else {
            return Err(EvotError::Run(format!(
                "No background task found with ID: {task_id}"
            )));
        };
        manager
            .send_input(task_id, input, close_stdin)
            .await
            .map_err(|e| EvotError::Run(e.to_string()))
    }

    /// Stop one background task by id, qualified `<session>/task-<step>`, or unique legacy prefix.
    pub async fn stop_background(
        &self,
        session_id: &str,
        task_id: &str,
    ) -> Result<Option<ProcessSummary>> {
        let Some(manager) = self.get(session_id) else {
            return Ok(None);
        };
        let resolved = match manager.resolve_existing_id(task_id) {
            Ok(Some(id)) => id,
            Ok(None) => return Ok(None),
            Err(error) => return Err(EvotError::Run(error.to_string())),
        };
        if !matches!(
            manager.summary(&resolved).map(|summary| summary.status),
            Some(ProcessStatus::RunningBackground(_))
        ) {
            return Ok(None);
        }
        // The pending notification is deliberately left in place: the model has
        // to learn the user stopped this task, and `summaries()` below reports
        // the outcome to the caller.
        manager.stop_by_user(&resolved).await;
        Ok(manager
            .summaries()
            .into_iter()
            .find(|summary| summary.task_id == resolved))
    }

    /// Trigger an active schedule (timer or cron) immediately on user demand.
    pub fn trigger_schedule_now(
        &self,
        session_id: &str,
        task_id: &str,
    ) -> Result<Option<ProcessSummary>> {
        let Some(manager) = self.get(session_id) else {
            return Ok(None);
        };
        manager
            .trigger_schedule_now(task_id)
            .map_err(|e| EvotError::Run(e.to_string()))
    }

    /// Record that an interactive external host (e.g. TUI REPL) owns the
    /// immediate wakeup for `session_id`, so headless backend idle wake defers
    /// for `EXTERNAL_WAKE_HANDOFF_GRACE`.
    pub(crate) fn record_external_wake_handoff(&self, session_id: &str) {
        self.last_external_wake_handoff
            .lock()
            .insert(session_id.to_string(), Instant::now());
    }

    /// Detach every foreground shell in a session, returning how many moved.
    pub fn background_foreground(&self, session_id: &str, reason: BackgroundReason) -> usize {
        self.get(session_id)
            .map(|manager| manager.background_all_foreground(reason).len())
            .unwrap_or(0)
    }

    /// Blocking `task_output` waits in flight for a session.
    pub fn blocking_waiters(&self, session_id: &str) -> usize {
        self.get(session_id)
            .map(|manager| manager.blocking_waiters())
            .unwrap_or(0)
    }

    /// End in-flight blocking waits, returning how many were released.
    pub fn release_blocking_waiters(&self, session_id: &str) -> usize {
        self.get(session_id)
            .map(|manager| manager.release_blocking_waiters())
            .unwrap_or(0)
    }

    /// Completion notices queued for a session but not yet delivered to a turn.
    pub fn pending_notifications(&self, session_id: &str) -> usize {
        self.get(session_id)
            .map(|manager| manager.pending_notifications())
            .unwrap_or(0)
    }

    pub fn pending_wake_notifications(&self, session_id: &str) -> usize {
        self.get(session_id)
            .map(|manager| manager.pending_wake_notifications())
            .unwrap_or_default()
    }

    pub fn has_running_agent_tasks(&self, session_id: &str) -> bool {
        self.get(session_id)
            .is_some_and(|manager| manager.has_running_agent_tasks())
    }

    pub fn has_active_wake_sources(&self, session_id: &str) -> bool {
        self.get(session_id)
            .is_some_and(|manager| manager.has_active_wake_sources())
    }

    pub fn has_running_finite_agent_tasks(&self, session_id: &str) -> bool {
        self.get(session_id)
            .is_some_and(|manager| manager.has_running_finite_agent_tasks())
    }

    pub fn has_external_wake_watcher(&self, session_id: &str) -> bool {
        self.external_wake_watchers
            .lock()
            .get(session_id)
            .copied()
            .unwrap_or(0)
            > 0
    }

    /// True while an external UI watcher is actively awaiting wakes OR just
    /// received a `woke == true` handoff within `EXTERNAL_WAKE_HANDOFF_GRACE`.
    pub(crate) fn should_defer_backend_wake(&self, session_id: &str) -> bool {
        if self.has_external_wake_watcher(session_id) {
            return true;
        }
        let mut handoffs = self.last_external_wake_handoff.lock();
        if let Some(handed_off_at) = handoffs.get(session_id).copied() {
            if handed_off_at.elapsed() < EXTERNAL_WAKE_HANDOFF_GRACE {
                return true;
            }
            handoffs.remove(session_id);
        }
        false
    }

    /// Wait asynchronously on behalf of an external interactive host (such as
    /// the TUI REPL) for an agent-waking process notification on `session_id`,
    /// coalescing burst completions within `coalesce`.
    pub async fn wait_for_wake_notification(
        &self,
        session_id: &str,
        coalesce: Duration,
        timeout: Duration,
    ) -> bool {
        {
            let mut guard = self.external_wake_watchers.lock();
            *guard.entry(session_id.to_string()).or_insert(0) += 1;
        }
        let _guard = ExternalWakeWatcherGuard {
            watchers: Arc::clone(&self.external_wake_watchers),
            session_id: session_id.to_string(),
        };
        let woke = self
            .wait_for_wake_notification_internal(session_id, coalesce, timeout)
            .await;
        if woke {
            self.last_external_wake_handoff
                .lock()
                .insert(session_id.to_string(), Instant::now());
        }
        woke
    }

    /// Internal wake waiter used by backend idle auto-wake scheduling without
    /// registering as an external UI watcher.
    pub(crate) async fn wait_for_wake_notification_internal(
        &self,
        session_id: &str,
        coalesce: Duration,
        timeout: Duration,
    ) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let reg_waiter = self.registry_notify.notified();
            tokio::pin!(reg_waiter);
            reg_waiter.as_mut().enable();
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            if let Some(manager) = self.get(session_id) {
                if manager
                    .wait_for_wake_notification(coalesce, remaining)
                    .await
                {
                    return true;
                }
                if tokio::time::Instant::now() >= deadline {
                    return false;
                }
                // Manager closed before deadline (e.g. session cleared); yield
                // briefly to see whether a replacement manager was installed.
                let new_manager = self
                    .get(session_id)
                    .is_some_and(|current| !Arc::ptr_eq(&current, &manager));
                if new_manager {
                    continue;
                }
                if tokio::time::timeout_at(deadline, reg_waiter).await.is_err() {
                    return false;
                }
                continue;
            }
            if tokio::time::timeout_at(deadline, reg_waiter).await.is_err() {
                return false;
            }
        }
    }

    pub fn stop_idle_nudge(&self, session_id: &str) {
        if let Some(manager) = self.get(session_id) {
            manager.stop_idle_nudge();
        }
    }

    pub fn maybe_start_idle_nudge(&self, session_id: &str) {
        if let Some(manager) = self.get(session_id) {
            manager.maybe_start_idle_nudge();
        }
    }

    pub async fn stop_all_background(&self, session_id: &str) -> Vec<ProcessSummary> {
        match self.get(session_id) {
            Some(manager) => manager.stop_all_background(PROCESS_SHUTDOWN_TIMEOUT).await,
            None => Vec::new(),
        }
    }

    /// Kill every background process across all sessions, synchronously.
    pub fn kill_all_now(&self) -> usize {
        let managers = self.managers.lock().values().cloned().collect::<Vec<_>>();
        managers.iter().map(|manager| manager.kill_all_now()).sum()
    }

    /// Request termination everywhere without waiting; used on drop paths.
    fn terminate_all(&self) {
        for manager in self.managers.lock().values() {
            manager.terminate_all();
        }
    }
}
