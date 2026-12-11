//! Background watchdogs:
//! 1. Per-task watchdog: fires `notification_timeout` ("still running after Ns")
//!    and detects quiet interactive stdin prompts ("appears to be waiting for input").
//! 2. Session-level idle nudger: reminds the model when the conversation sits
//!    idle with finite (non-daemon) background shells still running.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::Weak;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::input_prompt::detect_waiting_for_input;
use super::manager::signal_wake;
use super::manager::ProcessManagerInner;
use super::manager::ProcessTask;
use super::notifications::format_idle_nudge;
use super::notifications::format_still_running_notification;
use super::notifications::format_waiting_for_input_notification;
use super::notifications::next_seq;
use super::notifications::DeliveryPolicy;
use super::notifications::NotificationPriority;
use super::notifications::ProcessNotification;
use super::notifications::IDLE_NUDGE_TASK_ID;
use super::types::ProcessStatus;
use super::types::TaskOrigin;

/// Default idle duration before nudging the agent when non-daemon background
/// shells are still running without an explicit `schedule_timer`.
pub const DEFAULT_IDLE_NUDGE_DURATION: Duration = Duration::from_secs(10 * 60);
const IDLE_NUDGE_ENV: &str = "EVOT_BACKGROUND_TASK_IDLE_NUDGE_SECONDS";

/// Quiet duration required before declaring a trailing prompt line as waiting
/// for interactive stdin input (avoids firing mid-output).
pub(super) const DEFAULT_INPUT_PROMPT_QUIET: Duration = Duration::from_secs(3);
const INPUT_PROMPT_POLL_INTERVAL: Duration = Duration::from_millis(500);

pub(super) fn default_idle_nudge_duration() -> Option<Duration> {
    if let Ok(raw) = std::env::var(IDLE_NUDGE_ENV) {
        if let Ok(secs) = raw.trim().parse::<u64>() {
            return (secs > 0).then(|| Duration::from_secs(secs));
        }
    }
    Some(DEFAULT_IDLE_NUDGE_DURATION)
}

/// Returns `(has_finite_bg_shells, has_active_timers)`.
/// Long-lived daemon tasks (`is_daemon == true`) and user-origin `!` shells are
/// intentionally excluded so standing servers never trigger idle nudges.
pub(super) fn idle_work_status(inner: &ProcessManagerInner) -> (bool, bool) {
    let has_bg_shells = inner.tasks.read().values().any(|task| {
        task.origin == TaskOrigin::Agent
            && !task.is_daemon
            && matches!(
                task.state.lock().status,
                ProcessStatus::RunningBackground(_)
            )
    });
    let has_active_timers = inner
        .timers
        .read()
        .values()
        .any(|timer| !timer.state.lock().status.is_terminal());
    (has_bg_shells, has_active_timers)
}

/// Spawn the per-task background watchdog (idempotent — only spawns once per
/// task, only for agent-origin shells).
///
/// Handles:
/// - Optional `notification_timeout` (when `!is_daemon`): fires once if the
///   task is still running after `notification_timeout` elapses in background.
/// - Interactive waiting-for-input detection: checks quiet trailing output and
///   surfaces a prompt notification at most once per `activity_seq`.
pub(super) fn ensure_task_watchdog(inner: &Arc<ProcessManagerInner>, task: &Arc<ProcessTask>) {
    if task.origin != TaskOrigin::Agent {
        return;
    }
    if task.watchdog_started.swap(true, Ordering::AcqRel) {
        return;
    }
    let weak_inner = Arc::downgrade(inner);
    let task = Arc::clone(task);
    let prompt_quiet = *inner.input_prompt_quiet.lock();
    let notif_timeout = (!task.is_daemon)
        .then_some(task.notification_timeout)
        .flatten();

    tokio::spawn(async move {
        run_task_watchdog(weak_inner, task, notif_timeout, prompt_quiet).await;
    });
}

async fn run_task_watchdog(
    weak_inner: Weak<ProcessManagerInner>,
    task: Arc<ProcessTask>,
    notification_timeout: Option<Duration>,
    prompt_quiet: Duration,
) {
    let notif_deadline = notification_timeout.map(|d| tokio::time::Instant::now() + d);
    let mut notif_fired = false;
    let mut last_notified_prompt_seq: Option<u64> = None;

    let poll_step = prompt_quiet
        .min(INPUT_PROMPT_POLL_INTERVAL)
        .max(Duration::from_millis(50));

    loop {
        let sleep_until = match (notif_deadline, notif_fired) {
            (Some(deadline), false) => {
                let next_poll = tokio::time::Instant::now() + poll_step;
                deadline.min(next_poll)
            }
            _ => tokio::time::Instant::now() + poll_step,
        };

        tokio::select! {
            _ = task.cancel.cancelled() => return,
            _ = tokio::time::sleep_until(sleep_until) => {}
        }

        let Some(inner) = weak_inner.upgrade() else {
            return;
        };
        if inner.closed.load(Ordering::Acquire) {
            return;
        }
        if task.state.lock().status.is_terminal() {
            return;
        }

        // 1. Check per-task `notification_timeout_seconds`.
        if let (Some(deadline), Some(after), false) =
            (notif_deadline, notification_timeout, notif_fired)
        {
            if tokio::time::Instant::now() >= deadline {
                notif_fired = true;
                let snapshot = task.snapshot();
                if matches!(snapshot.status, ProcessStatus::RunningBackground(_)) {
                    let text = format_still_running_notification(&snapshot, after);
                    {
                        let mut notifications = inner.notifications.lock();
                        notifications.push(ProcessNotification {
                            seq: next_seq(&inner),
                            task_id: task.id.clone(),
                            text,
                            wakes_agent: true,
                            delivery: DeliveryPolicy::NextInvocation,
                            priority: NotificationPriority::Normal,
                            leased: false,
                            marks_task_claimed: false,
                        });
                    }
                    signal_wake(&inner, true);
                }
            }
        }

        // 2. Check for interactive waiting-for-input prompts on quiet output.
        if !prompt_quiet.is_zero() {
            let (tail, open_line, seq, last_activity) =
                task.output.lock().tail_for_prompt_detection();
            if seq > 0
                && last_notified_prompt_seq != Some(seq)
                && last_activity.elapsed() >= prompt_quiet
            {
                if let Some(prompt) = detect_waiting_for_input(&tail, open_line) {
                    last_notified_prompt_seq = Some(seq);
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
                        let text = format_waiting_for_input_notification(&snapshot, &prompt);
                        {
                            let mut notifications = inner.notifications.lock();
                            notifications.push(ProcessNotification {
                                seq: next_seq(&inner),
                                task_id: task.id.clone(),
                                text,
                                wakes_agent: true,
                                delivery: DeliveryPolicy::NextInvocation,
                                // High priority so blocked interactive prompts surface right away.
                                priority: NotificationPriority::Failure,
                                leased: false,
                                marks_task_claimed: false,
                            });
                        }
                        signal_wake(&inner, true);
                    }
                }
            }
        }
    }
}

/// Spawn the session-level idle nudger when the conversation enters idle with
/// non-daemon background shells still running.
pub(super) fn spawn_idle_nudge(inner: &Arc<ProcessManagerInner>) {
    if let Some(cancel) = inner.idle_nudge_cancel.lock().take() {
        cancel.cancel();
    }
    if inner.closed.load(Ordering::Acquire) {
        return;
    }
    let Some(duration) = *inner.idle_nudge_duration.lock() else {
        return;
    };
    let (has_bg_shells, _) = idle_work_status(inner);
    if !has_bg_shells {
        return;
    }
    let cancel = CancellationToken::new();
    *inner.idle_nudge_cancel.lock() = Some(cancel.clone());
    let weak_inner = Arc::downgrade(inner);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(duration) => {}
            }
            let Some(inner) = weak_inner.upgrade() else {
                return;
            };
            if inner.closed.load(Ordering::Acquire) || cancel.is_cancelled() {
                return;
            }
            let (has_bg_shells, has_active_timers) = idle_work_status(&inner);
            if !has_bg_shells {
                return;
            }
            // Defer to the model's explicit `schedule_timer` so we never
            // double-wake; re-check after another idle window.
            if has_active_timers {
                continue;
            }
            let mut pushed = false;
            {
                let mut notifications = inner.notifications.lock();
                if !notifications
                    .iter()
                    .any(|n| n.task_id == IDLE_NUDGE_TASK_ID)
                {
                    notifications.push(ProcessNotification {
                        seq: next_seq(&inner),
                        task_id: IDLE_NUDGE_TASK_ID.to_string(),
                        text: format_idle_nudge(duration),
                        wakes_agent: true,
                        delivery: DeliveryPolicy::WhenIdle,
                        priority: NotificationPriority::Advisory,
                        leased: false,
                        marks_task_claimed: false,
                    });
                    pushed = true;
                }
            }
            if pushed {
                signal_wake(&inner, false);
            }
            return;
        }
    });
}
