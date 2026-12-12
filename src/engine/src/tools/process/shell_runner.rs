//! Background and foreground shell process runner.
//!
//! Each spawned shell runs one unified `tokio::select!` loop (mirroring agy's
//! `runningCommand.waitInBackground`) that handles exit, timeout-to-background,
//! cancellation, per-task `notification_timeout`, and interactive stdin prompt
//! detection without spawning a second watchdog task per command.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use parking_lot::Mutex;
use tokio::process::ChildStdin;
use tokio::sync::OwnedSemaphorePermit;
use tokio_util::sync::CancellationToken;

use super::input_prompt::detect_waiting_for_input;
use super::message_bus::DeliveryPolicy;
use super::message_bus::NotificationPriority;
use super::message_bus::PublishMessage;
use super::message_bus::SessionMessageBus;
use super::notifications::format_notification;
use super::notifications::format_still_running_notification;
use super::notifications::format_waiting_for_input_notification;
use super::output_buffer::read_output;
use super::output_buffer::ProcessOutput;
use super::spawn::SpawnedChild;
use super::types::BackgroundReason;
use super::types::ProcessSnapshot;
use super::types::ProcessStatus;
use super::types::ProcessSummary;
use super::types::TaskKind;
use super::types::TaskOrigin;

const IO_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const WATCHDOG_POLL_INTERVAL: Duration = Duration::from_millis(500);

pub(super) struct ProcessTask {
    pub(super) id: String,
    pub(super) step_index: Option<u64>,
    pub(super) origin: TaskOrigin,
    pub(super) tool_call_id: String,
    pub(super) command: String,
    pub(super) description: Option<String>,
    pub(super) cwd: PathBuf,
    pub(super) output_path: PathBuf,
    pub(super) started_at: Instant,
    pub(super) started_at_ms: u64,
    pub(super) pgid: Option<u32>,
    pub(super) is_daemon: bool,
    pub(super) notification_timeout: Option<Duration>,
    pub(super) stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pub(super) output: Arc<Mutex<ProcessOutput>>,
    pub(super) state: Mutex<ProcessState>,
    pub(super) cancel: CancellationToken,
    pub(super) backgrounded_notify: Arc<tokio::sync::Notify>,
}

pub(super) struct ProcessState {
    pub(super) status: ProcessStatus,
    pub(super) exit_code: Option<i32>,
    pub(super) requested_status: Option<ProcessStatus>,
    pub(super) notify_on_completion: bool,
    pub(super) notification_claimed: bool,
    pub(super) stopped_by_user: bool,
    pub(super) finished_at: Option<Instant>,
    pub(super) stall_wakes: u32,
    pub(super) waiting_for_input: Option<String>,
    pub(super) global_permit: Option<OwnedSemaphorePermit>,
}

impl ProcessTask {
    fn elapsed(&self, state: &ProcessState) -> Duration {
        match state.finished_at {
            Some(finished_at) => finished_at.saturating_duration_since(self.started_at),
            None => self.started_at.elapsed(),
        }
    }

    fn quiet_for(&self, state: &ProcessState, output: &ProcessOutput) -> Duration {
        match state.finished_at {
            Some(finished_at) => finished_at.saturating_duration_since(output.last_activity),
            None => output.last_activity.elapsed(),
        }
    }

    pub(super) fn last_activity(&self) -> Instant {
        self.output.lock().last_activity
    }

    pub(super) fn summary(&self) -> ProcessSummary {
        let state = self.state.lock();
        let output = self.output.lock();
        let output_file_truncated = output.file_truncated;
        ProcessSummary {
            task_id: self.id.clone(),
            step_index: self.step_index,
            kind: TaskKind::Shell,
            origin: self.origin,
            command: self.command.clone(),
            description: self.description.clone(),
            recent_output: output.recent_lines(),
            quiet_for: self.quiet_for(&state, &output),
            cwd: self.cwd.clone(),
            output_path: self.output_path.clone(),
            status: state.status.clone(),
            exit_code: state.exit_code,
            started_at_ms: self.started_at_ms,
            elapsed: self.elapsed(&state),
            timer_duration: None,
            timer_condition: None,
            timer_prompt: None,
            cron_expression: None,
            next_fire_at_ms: None,
            cron_iterations: None,
            cron_max_iterations: None,
            cancelled_early: false,
            output_file_truncated,
            stopped_by_user: state.stopped_by_user,
            is_daemon: self.is_daemon,
            notification_timeout: self.notification_timeout,
            waiting_for_input: state.waiting_for_input.clone(),
        }
    }

    pub(super) fn snapshot(&self) -> ProcessSnapshot {
        let state = self.state.lock();
        let output = self.output.lock();
        let quiet_for = self.quiet_for(&state, &output);
        ProcessSnapshot {
            task_id: self.id.clone(),
            step_index: self.step_index,
            kind: TaskKind::Shell,
            origin: self.origin,
            tool_call_id: self.tool_call_id.clone(),
            command: self.command.clone(),
            description: self.description.clone(),
            cwd: self.cwd.clone(),
            output_path: self.output_path.clone(),
            output: output.text(),
            output_file_bytes: output.file_bytes,
            output_file_truncated: output.file_truncated,
            total_lines: output.total_lines(),
            status: state.status.clone(),
            exit_code: state.exit_code,
            started_at_ms: self.started_at_ms,
            elapsed: self.elapsed(&state),
            timer_duration: None,
            timer_condition: None,
            timer_prompt: None,
            cron_expression: None,
            next_fire_at_ms: None,
            cron_iterations: None,
            cron_max_iterations: None,
            cancelled_early: false,
            quiet_for,
            stall_wakes: state.stall_wakes,
            stopped_by_user: state.stopped_by_user,
            is_daemon: self.is_daemon,
            notification_timeout: self.notification_timeout,
            waiting_for_input: state.waiting_for_input.clone(),
        }
    }
}

pub(super) struct ShellRunConfig {
    pub(super) timeout: Duration,
    pub(super) background_on_timeout: bool,
    pub(super) prompt_quiet: Duration,
}

pub(super) fn spawn_shell_runner(
    task: Arc<ProcessTask>,
    mut child: SpawnedChild,
    bus: Arc<SessionMessageBus>,
    closed: Arc<AtomicBool>,
    cfg: ShellRunConfig,
) {
    let stdout = child.stdout();
    let stderr = child.stderr();

    let mut stdout_task = stdout.map(|pipe| {
        let output = Arc::clone(&task.output);
        let task_ref = Arc::clone(&task);
        tokio::spawn(read_output(pipe, output, move || {
            let mut state = task_ref.state.lock();
            if state.waiting_for_input.is_some() {
                state.waiting_for_input = None;
            }
        }))
    });
    let mut stderr_task = stderr.map(|pipe| {
        let output = Arc::clone(&task.output);
        let task_ref = Arc::clone(&task);
        tokio::spawn(read_output(pipe, output, move || {
            let mut state = task_ref.state.lock();
            if state.waiting_for_input.is_some() {
                state.waiting_for_input = None;
            }
        }))
    });

    tokio::spawn(async move {
        let timeout = tokio::time::sleep(cfg.timeout);
        tokio::pin!(timeout);
        let mut timed_out = false;

        // Per-task watchdog state (armed once in RunningBackground for agent tasks).
        let mut notif_deadline: Option<tokio::time::Instant> = None;
        let notif_sleep = tokio::time::sleep(Duration::from_secs(365 * 24 * 3600));
        tokio::pin!(notif_sleep);
        let mut notif_armed = false;
        let mut notif_fired = false;
        let mut last_notified_prompt_seq: Option<u64> = None;
        let tick_period = if cfg.prompt_quiet.is_zero() {
            WATCHDOG_POLL_INTERVAL
        } else {
            WATCHDOG_POLL_INTERVAL.min((cfg.prompt_quiet / 2).max(Duration::from_millis(25)))
        };
        let mut watchdog_tick = tokio::time::interval(tick_period);
        watchdog_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        let (wait_result, forced_status) = loop {
            let is_agent_bg = task.origin == TaskOrigin::Agent
                && matches!(
                    task.state.lock().status,
                    ProcessStatus::RunningBackground(_)
                );
            if is_agent_bg && !notif_armed && !notif_fired && !task.is_daemon {
                if let Some(after) = task.notification_timeout {
                    let deadline = tokio::time::Instant::now() + after;
                    notif_deadline = Some(deadline);
                    notif_sleep.as_mut().reset(deadline);
                    notif_armed = true;
                }
            }

            tokio::select! {
                result = child.wait() => break (result, None),
                _ = task.cancel.cancelled() => {
                    let requested = task.state.lock().requested_status.clone()
                        .unwrap_or(ProcessStatus::Killed);
                    let _ = child.kill().await;
                    break (child.wait().await, Some(requested));
                }
                _ = &mut timeout, if !timed_out => {
                    timed_out = true;
                    if !cfg.background_on_timeout {
                        let _ = child.kill().await;
                        break (child.wait().await, Some(ProcessStatus::TimedOut));
                    }
                    let moved = {
                        let mut state = task.state.lock();
                        if matches!(state.status, ProcessStatus::RunningForeground) {
                            state.status = ProcessStatus::RunningBackground(BackgroundReason::TimeoutElapsed);
                            state.notify_on_completion = task.origin == TaskOrigin::Agent;
                            true
                        } else {
                            false
                        }
                    };
                    if moved {
                        bus.notify_waiters();
                    }
                }
                _ = task.backgrounded_notify.notified(), if !notif_armed && !notif_fired => {}
                _ = &mut notif_sleep, if notif_armed && !notif_fired => {
                    notif_fired = true;
                    notif_armed = false;
                    if !closed.load(std::sync::atomic::Ordering::Acquire) {
                        if let Some(after) = task.notification_timeout {
                            let _ = notif_deadline.take();
                            let snapshot = task.snapshot();
                            if matches!(snapshot.status, ProcessStatus::RunningBackground(_)) {
                                bus.publish(PublishMessage {
                                    sender_id: task.id.clone(),
                                    text: format_still_running_notification(&snapshot, after),
                                    wakes_agent: true,
                                    delivery: DeliveryPolicy::NextInvocation,
                                    priority: NotificationPriority::Normal,
                                    marks_sender_claimed: false,
                                    triggers_early_cancel: false,
                                });
                            }
                        }
                    }
                }
                _ = watchdog_tick.tick(), if is_agent_bg && !cfg.prompt_quiet.is_zero() => {
                    if closed.load(std::sync::atomic::Ordering::Acquire) {
                        continue;
                    }
                    check_input_prompt_watchdog(
                        &task,
                        &bus,
                        &mut last_notified_prompt_seq,
                        cfg.prompt_quiet,
                    );
                }
            }
        };

        if let Some(handle) = stdout_task.take() {
            if tokio::time::timeout(IO_DRAIN_TIMEOUT, handle)
                .await
                .is_err()
            {
                tracing::debug!(task_id = %task.id, "timed out draining stdout");
            }
        }
        if let Some(handle) = stderr_task.take() {
            if tokio::time::timeout(IO_DRAIN_TIMEOUT, handle)
                .await
                .is_err()
            {
                tracing::debug!(task_id = %task.id, "timed out draining stderr");
            }
        }
        task.output.lock().finish();
        // Close stdin handle once the child exits so the write-end fd is released.
        let _ = task.stdin.lock().await.take();

        let (final_status, exit_code) = match (forced_status, wait_result) {
            (Some(status), Ok(exit)) => (status, exit.code()),
            (Some(status), Err(_)) => (status, None),
            (None, Ok(exit)) => {
                let code = exit.code();
                let status = if exit.success() {
                    ProcessStatus::Completed
                } else {
                    ProcessStatus::Failed
                };
                (status, code)
            }
            (None, Err(error)) => {
                tracing::warn!(%error, task_id = %task.id, "background process wait failed");
                (ProcessStatus::Failed, None)
            }
        };

        let snapshot = {
            let mut state = task.state.lock();
            state.status = final_status;
            state.exit_code = exit_code;
            state.finished_at = Some(Instant::now());
            state.waiting_for_input = None;
            state.global_permit = None;
            drop(state);
            task.snapshot()
        };

        if !closed.load(std::sync::atomic::Ordering::Acquire) {
            let should_publish = {
                let state = task.state.lock();
                if state.notify_on_completion && !state.notification_claimed {
                    Some(!state.stopped_by_user)
                } else {
                    None
                }
            };
            if let Some(wakes_agent) = should_publish {
                let priority = if matches!(
                    snapshot.status,
                    ProcessStatus::Failed | ProcessStatus::TimedOut
                ) {
                    NotificationPriority::Failure
                } else {
                    NotificationPriority::Normal
                };
                bus.publish(PublishMessage {
                    sender_id: task.id.clone(),
                    text: format_notification(&snapshot),
                    wakes_agent,
                    delivery: DeliveryPolicy::NextInvocation,
                    priority,
                    marks_sender_claimed: true,
                    triggers_early_cancel: true,
                });
            } else {
                // Even if the notification was already claimed, notify any
                // conditional timers waiting on this task.
                bus.broadcast_sender_event(task.id.clone());
                bus.notify_waiters();
            }
        }
    });
}

fn check_input_prompt_watchdog(
    task: &Arc<ProcessTask>,
    bus: &Arc<SessionMessageBus>,
    last_notified_prompt_seq: &mut Option<u64>,
    prompt_quiet: Duration,
) {
    let (tail, open_line, seq, last_activity) = task.output.lock().tail_for_prompt_detection();
    if seq > 0 && *last_notified_prompt_seq != Some(seq) && last_activity.elapsed() >= prompt_quiet
    {
        if let Some(prompt) = detect_waiting_for_input(&tail, open_line) {
            *last_notified_prompt_seq = Some(seq);
            let should_notify = {
                let mut state = task.state.lock();
                if state.status.is_terminal() {
                    false
                } else {
                    state.waiting_for_input = Some(prompt.clone());
                    matches!(state.status, ProcessStatus::RunningBackground(_))
                }
            };
            if should_notify {
                let snapshot = task.snapshot();
                bus.publish(PublishMessage {
                    sender_id: task.id.clone(),
                    text: format_waiting_for_input_notification(&snapshot, &prompt),
                    wakes_agent: true,
                    delivery: DeliveryPolicy::NextInvocation,
                    priority: NotificationPriority::Failure,
                    marks_sender_claimed: false,
                    triggers_early_cancel: false,
                });
            }
        }
    }
}
