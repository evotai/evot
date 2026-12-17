//! Looping session idle nudger (matching agy's `idleNudger.run` + `workStatus`).
//!
//! Monitors non-daemon agent background shells while the conversation is idle:
//! - Ignores `is_daemon == true` tasks and user-origin `!` shells.
//! - Defers whenever any parked schedule (timer or cron) is active so it never
//!   double-wakes alongside an explicit `schedule` call.
//! - Defers smoothly when a running shell recently produced output (`last_activity`).
//! - Loops to re-arm after issuing an advisory nudge rather than giving up
//!   permanently after a single warning.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use tokio_util::sync::CancellationToken;

use super::manager::ProcessManagerInner;
use super::message_bus::DeliveryPolicy;
use super::message_bus::NotificationPriority;
use super::message_bus::PublishMessage;
use super::notifications::format_idle_nudge;
use super::notifications::IDLE_NUDGE_TASK_ID;
use super::types::ProcessStatus;
use super::types::TaskOrigin;

/// Default passive idle-nudge duration when non-daemon background shells remain
/// running without an explicit `schedule` timer/cron (10 minutes).
pub const DEFAULT_IDLE_NUDGE_DURATION: Duration = Duration::from_secs(10 * 60);

/// Default quiet duration before checking a background shell's tail for an
/// interactive waiting-for-input prompt.
pub(super) const DEFAULT_INPUT_PROMPT_QUIET: Duration = Duration::from_secs(3);

pub(super) fn default_idle_nudge_duration() -> Option<Duration> {
    for var_name in [
        "EVOT_BACKGROUND_TASK_IDLE_NUDGE_SECONDS",
        "EVOT_BACKGROUND_IDLE_NUDGE_SECONDS",
    ] {
        if let Ok(raw) = std::env::var(var_name) {
            if let Ok(secs) = raw.trim().parse::<u64>() {
                return (secs > 0).then(|| Duration::from_secs(secs));
            }
        }
    }
    Some(DEFAULT_IDLE_NUDGE_DURATION)
}

struct IdleWorkStatus {
    has_non_daemon_work: bool,
    has_parked_schedule: bool,
    latest_activity: Option<Instant>,
}

fn inspect_idle_work(inner: &ProcessManagerInner) -> IdleWorkStatus {
    let mut has_non_daemon_work = !inner.external_senders.read().is_empty();
    let mut latest_activity: Option<Instant> = None;

    for task in inner.tasks.read().values() {
        if task.origin != TaskOrigin::Agent || task.is_daemon {
            continue;
        }
        if matches!(
            task.state.lock().status,
            ProcessStatus::RunningBackground(_)
        ) {
            has_non_daemon_work = true;
            let activity = task.last_activity();
            latest_activity = Some(match latest_activity {
                Some(prev) => prev.max(activity),
                None => activity,
            });
        }
    }

    // Only non-daemon parked schedules represent an explicit check-in timer for
    // in-flight work; standing `is_daemon == true` crons neither trigger nor
    // suppress idle nudges for unrelated dangling background tasks (agy parity).
    let has_parked_schedule = inner
        .schedules
        .read()
        .values()
        .any(|schedule| !schedule.is_daemon && !schedule.state.lock().status.is_terminal());

    IdleWorkStatus {
        has_non_daemon_work,
        has_parked_schedule,
        latest_activity,
    }
}

/// Start (or restart) the looping idle nudger when the conversation enters idle
/// with non-daemon background shells still running.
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
    if !inspect_idle_work(inner).has_non_daemon_work {
        return;
    }
    let cancel = CancellationToken::new();
    *inner.idle_nudge_cancel.lock() = Some(cancel.clone());
    let weak_inner = Arc::downgrade(inner);

    tokio::spawn(async move {
        let mut next_sleep = duration;
        loop {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(next_sleep) => {}
            }
            let Some(inner) = weak_inner.upgrade() else {
                return;
            };
            if inner.closed.load(Ordering::Acquire) || cancel.is_cancelled() {
                return;
            }
            let status = inspect_idle_work(&inner);
            if !status.has_non_daemon_work {
                return;
            }
            // Defer to any explicit timer or cron so we never double-wake.
            if status.has_parked_schedule {
                next_sleep = duration;
                continue;
            }
            // If a background shell recently produced output, defer smoothly
            // until `last_activity + duration` (matching agy's idleNudger.run).
            if let Some(last) = status.latest_activity {
                let quiet_for = last.elapsed();
                if quiet_for < duration {
                    next_sleep = duration.saturating_sub(quiet_for);
                    continue;
                }
            }
            inner.bus.publish_if_absent(PublishMessage {
                sender_id: IDLE_NUDGE_TASK_ID.to_string(),
                text: format_idle_nudge(duration),
                wakes_agent: true,
                delivery: DeliveryPolicy::WhenIdle,
                priority: NotificationPriority::Advisory,
                marks_sender_claimed: false,
                triggers_early_cancel: false,
            });
            next_sleep = duration;
        }
    });
}
