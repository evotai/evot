//! Unified schedule runner for one-shot Timers and session-scoped recurring
//! Crons, supporting restart restoration (`PersistedSchedule`) and
//! Message-Bus-driven early cancellation (matching agy's `ScheduleTool`).

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use super::cron::format_cron_label;
use super::cron::format_fire_time_ms;
use super::cron::format_remaining_duration;
use super::cron::CronSchedule;
use super::message_bus::DeliveryPolicy;
use super::message_bus::NotificationPriority;
use super::message_bus::PublishMessage;
use super::message_bus::SessionMessageBus;
use super::notifications::format_cron_fired;
use super::notifications::format_cron_user_cancelled;
use super::notifications::format_timer_fired;
use super::notifications::format_timer_user_cancelled;
use super::types::format_timer_label;
use super::types::now_epoch_ms;
use super::types::PersistedSchedule;
use super::types::ProcessSnapshot;
use super::types::ProcessStatus;
use super::types::ProcessSummary;
use super::types::TaskKind;
use super::types::TaskOrigin;
use super::types::TimerCondition;

pub(super) enum ScheduleConfig {
    Timer {
        duration: Duration,
        condition: TimerCondition,
    },
    Cron {
        schedule: CronSchedule,
        jitter_key: String,
        max_iterations: Option<u32>,
        exact_timing: bool,
    },
}

pub(super) struct ScheduleTask {
    pub(super) id: String,
    pub(super) step_index: Option<u64>,
    pub(super) label: String,
    pub(super) prompt: String,
    pub(super) config: ScheduleConfig,
    pub(super) is_daemon: bool,
    pub(super) started_at: Instant,
    pub(super) started_at_ms: u64,
    pub(super) state: Mutex<ScheduleState>,
    pub(super) cancel: CancellationToken,
}

pub(super) struct ScheduleState {
    pub(super) status: ProcessStatus,
    pub(super) notification_claimed: bool,
    pub(super) stopped_by_user: bool,
    pub(super) cancelled_early: bool,
    pub(super) finished_at: Option<Instant>,
    pub(super) next_fire_at_ms: Option<u64>,
    pub(super) last_scheduled_slot_ms: Option<u64>,
    pub(super) iterations_completed: u32,
}

impl ScheduleTask {
    pub(super) fn kind(&self) -> TaskKind {
        match &self.config {
            ScheduleConfig::Timer { .. } => TaskKind::Timer,
            ScheduleConfig::Cron { .. } => TaskKind::Cron,
        }
    }

    pub(super) fn condition(&self) -> Option<&TimerCondition> {
        match &self.config {
            ScheduleConfig::Timer { condition, .. } => Some(condition),
            ScheduleConfig::Cron { .. } => None,
        }
    }

    fn elapsed(&self, state: &ScheduleState) -> Duration {
        let raw = match state.finished_at {
            Some(finished_at) => finished_at.saturating_duration_since(self.started_at),
            None => self.started_at.elapsed(),
        };
        match &self.config {
            ScheduleConfig::Timer { duration, .. } => raw.min(*duration),
            ScheduleConfig::Cron { .. } => raw,
        }
    }

    pub(super) fn to_persisted(&self) -> Option<PersistedSchedule> {
        let state = self.state.lock();
        if state.status.is_terminal() {
            return None;
        }
        match &self.config {
            ScheduleConfig::Timer {
                duration,
                condition,
            } => Some(PersistedSchedule {
                task_id: self.id.clone(),
                step_index: self.step_index,
                kind: TaskKind::Timer,
                prompt: self.prompt.clone(),
                started_at_ms: self.started_at_ms,
                duration_ms: Some(duration.as_millis() as u64),
                fires_at_ms: state.next_fire_at_ms,
                last_scheduled_slot_ms: None,
                cancel_on: Some(condition.as_str().to_string()),
                cron_expression: None,
                exact_timing: false,
                max_iterations: None,
                iterations_completed: 0,
                is_daemon: false,
            }),
            ScheduleConfig::Cron {
                schedule,
                max_iterations,
                exact_timing,
                ..
            } => Some(PersistedSchedule {
                task_id: self.id.clone(),
                step_index: self.step_index,
                kind: TaskKind::Cron,
                prompt: self.prompt.clone(),
                started_at_ms: self.started_at_ms,
                duration_ms: None,
                fires_at_ms: state.next_fire_at_ms,
                last_scheduled_slot_ms: state.last_scheduled_slot_ms,
                cancel_on: None,
                cron_expression: Some(schedule.expression().to_string()),
                exact_timing: *exact_timing,
                max_iterations: *max_iterations,
                iterations_completed: state.iterations_completed,
                is_daemon: self.is_daemon,
            }),
        }
    }

    pub(super) fn summary(&self) -> ProcessSummary {
        let state = self.state.lock();
        let elapsed = self.elapsed(&state);
        match &self.config {
            ScheduleConfig::Timer {
                duration,
                condition,
            } => ProcessSummary {
                task_id: self.id.clone(),
                step_index: self.step_index,
                kind: TaskKind::Timer,
                origin: TaskOrigin::Agent,
                command: self.label.clone(),
                description: None,
                recent_output: Vec::new(),
                quiet_for: Duration::ZERO,
                cwd: PathBuf::new(),
                output_path: PathBuf::new(),
                status: state.status.clone(),
                exit_code: matches!(state.status, ProcessStatus::Completed).then_some(0),
                started_at_ms: self.started_at_ms,
                elapsed,
                timer_duration: Some(*duration),
                timer_condition: Some(condition.as_str().to_string()),
                timer_prompt: Some(self.prompt.clone()),
                cron_expression: None,
                next_fire_at_ms: state.next_fire_at_ms,
                cron_iterations: None,
                cron_max_iterations: None,
                cancelled_early: state.cancelled_early,
                output_file_truncated: false,
                stopped_by_user: state.stopped_by_user,
                is_daemon: false,
                notification_timeout: None,
                waiting_for_input: None,
            },
            ScheduleConfig::Cron {
                schedule,
                max_iterations,
                ..
            } => ProcessSummary {
                task_id: self.id.clone(),
                step_index: self.step_index,
                kind: TaskKind::Cron,
                origin: TaskOrigin::Agent,
                command: self.label.clone(),
                description: None,
                recent_output: Vec::new(),
                quiet_for: Duration::ZERO,
                cwd: PathBuf::new(),
                output_path: PathBuf::new(),
                status: state.status.clone(),
                exit_code: matches!(state.status, ProcessStatus::Completed).then_some(0),
                started_at_ms: self.started_at_ms,
                elapsed,
                timer_duration: None,
                timer_condition: None,
                timer_prompt: Some(self.prompt.clone()),
                cron_expression: Some(schedule.expression().to_string()),
                next_fire_at_ms: state.next_fire_at_ms,
                cron_iterations: Some(state.iterations_completed),
                cron_max_iterations: *max_iterations,
                cancelled_early: false,
                output_file_truncated: false,
                stopped_by_user: state.stopped_by_user,
                is_daemon: self.is_daemon,
                notification_timeout: None,
                waiting_for_input: None,
            },
        }
    }

    pub(super) fn snapshot(&self) -> ProcessSnapshot {
        let state = self.state.lock();
        let elapsed = self.elapsed(&state);
        let now = now_epoch_ms();
        match &self.config {
            ScheduleConfig::Timer {
                duration,
                condition,
            } => {
                let remaining = state
                    .next_fire_at_ms
                    .map(|at| Duration::from_millis(at.saturating_sub(now)))
                    .unwrap_or_else(|| duration.saturating_sub(elapsed));
                let status_line = if state.status.is_terminal() {
                    format!("Status: {}", state.status.as_str())
                } else if let Some(at) = state.next_fire_at_ms {
                    format!(
                        "Still waiting. Remaining time: {} (expected at {})",
                        format_remaining_duration(remaining),
                        format_fire_time_ms(at, None)
                    )
                } else {
                    format!(
                        "Still waiting. Remaining time: {}",
                        format_remaining_duration(remaining)
                    )
                };
                let output = format!(
                    "{status_line}\nEarly Termination: {condition}\nPrompt: {}",
                    self.prompt
                );
                let total_lines = output.lines().count();
                ProcessSnapshot {
                    task_id: self.id.clone(),
                    step_index: self.step_index,
                    kind: TaskKind::Timer,
                    origin: TaskOrigin::Agent,
                    tool_call_id: String::new(),
                    command: self.label.clone(),
                    description: None,
                    cwd: PathBuf::new(),
                    output_path: PathBuf::new(),
                    output,
                    output_file_bytes: 0,
                    output_file_truncated: false,
                    total_lines,
                    status: state.status.clone(),
                    exit_code: matches!(state.status, ProcessStatus::Completed).then_some(0),
                    started_at_ms: self.started_at_ms,
                    elapsed,
                    timer_duration: Some(*duration),
                    timer_condition: Some(condition.as_str().to_string()),
                    timer_prompt: Some(self.prompt.clone()),
                    cron_expression: None,
                    next_fire_at_ms: state.next_fire_at_ms,
                    cron_iterations: None,
                    cron_max_iterations: None,
                    cancelled_early: state.cancelled_early,
                    quiet_for: Duration::ZERO,
                    stall_wakes: 0,
                    stopped_by_user: state.stopped_by_user,
                    is_daemon: false,
                    notification_timeout: None,
                    waiting_for_input: None,
                }
            }
            ScheduleConfig::Cron {
                schedule,
                max_iterations,
                ..
            } => {
                let iter_line = match max_iterations {
                    Some(max) => format!("{}/{max}", state.iterations_completed),
                    None => state.iterations_completed.to_string(),
                };
                let next_line = if state.status.is_terminal() {
                    "none".to_string()
                } else if let Some(at) = state.next_fire_at_ms {
                    let rem = Duration::from_millis(at.saturating_sub(now));
                    format!(
                        "{} (in {})",
                        format_fire_time_ms(at, schedule.timezone_name()),
                        format_remaining_duration(rem)
                    )
                } else {
                    "pending".to_string()
                };
                let output = format!(
                    "Cron: {}\nMode: {}\nIterations: {}\nNext fire: {}\nPrompt: {}",
                    schedule.expression(),
                    if self.is_daemon { "daemon" } else { "active" },
                    iter_line,
                    next_line,
                    self.prompt
                );
                let total_lines = output.lines().count();
                ProcessSnapshot {
                    task_id: self.id.clone(),
                    step_index: self.step_index,
                    kind: TaskKind::Cron,
                    origin: TaskOrigin::Agent,
                    tool_call_id: String::new(),
                    command: self.label.clone(),
                    description: None,
                    cwd: PathBuf::new(),
                    output_path: PathBuf::new(),
                    output,
                    output_file_bytes: 0,
                    output_file_truncated: false,
                    total_lines,
                    status: state.status.clone(),
                    exit_code: matches!(state.status, ProcessStatus::Completed).then_some(0),
                    started_at_ms: self.started_at_ms,
                    elapsed,
                    timer_duration: None,
                    timer_condition: None,
                    timer_prompt: Some(self.prompt.clone()),
                    cron_expression: Some(schedule.expression().to_string()),
                    next_fire_at_ms: state.next_fire_at_ms,
                    cron_iterations: Some(state.iterations_completed),
                    cron_max_iterations: *max_iterations,
                    cancelled_early: false,
                    quiet_for: Duration::ZERO,
                    stall_wakes: 0,
                    stopped_by_user: state.stopped_by_user,
                    is_daemon: self.is_daemon,
                    notification_timeout: None,
                    waiting_for_input: None,
                }
            }
        }
    }
}

pub(super) fn build_timer_label(duration: Duration) -> String {
    format_timer_label(duration)
}

pub(super) fn build_cron_label(expr: &str) -> String {
    format_cron_label(expr)
}

pub(super) fn spawn_schedule_runner(
    task: Arc<ScheduleTask>,
    bus: Arc<SessionMessageBus>,
    closed: Arc<AtomicBool>,
    sync_persisted: Arc<dyn Fn() + Send + Sync>,
) {
    match &task.config {
        ScheduleConfig::Timer { condition, .. } => {
            let condition = condition.clone();
            let mut sender_rx = bus.subscribe_senders();
            tokio::spawn(async move {
                // Anti-race check (agy `pendingCancellation`): if a matching
                // sender message is already queued on the bus, cancel early
                // immediately without emitting a duplicate notice.
                if bus.pending_cancellation_sender(&condition).is_some() {
                    mark_cancelled_early(&task);
                    (sync_persisted)();
                    return;
                }

                let wait_ms = {
                    let state = task.state.lock();
                    let now = now_epoch_ms();
                    state
                        .next_fire_at_ms
                        .map(|at| at.saturating_sub(now))
                        .unwrap_or(0)
                };
                let sleep = tokio::time::sleep(Duration::from_millis(wait_ms));
                tokio::pin!(sleep);

                enum TimerOutcome {
                    Fired,
                    CancelledEarly,
                    Cancelled,
                }

                let outcome = loop {
                    tokio::select! {
                        _ = &mut sleep => break TimerOutcome::Fired,
                        _ = task.cancel.cancelled() => break TimerOutcome::Cancelled,
                        recv = sender_rx.recv(), if !matches!(condition, TimerCondition::Never) => {
                            match recv {
                                Ok(sender_id) if sender_id != task.id && condition.matches_sender(&sender_id) => {
                                    break TimerOutcome::CancelledEarly;
                                }
                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                    if bus.pending_cancellation_sender(&condition).is_some() {
                                        break TimerOutcome::CancelledEarly;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                };

                let emit = {
                    let mut state = task.state.lock();
                    if state.status.is_terminal() {
                        None
                    } else {
                        state.finished_at = Some(Instant::now());
                        state.next_fire_at_ms = None;
                        match outcome {
                            TimerOutcome::Fired => {
                                state.status = ProcessStatus::Completed;
                                Some((true, false))
                            }
                            TimerOutcome::CancelledEarly => {
                                state.status = ProcessStatus::Killed;
                                state.cancelled_early = true;
                                state.notification_claimed = true;
                                None
                            }
                            TimerOutcome::Cancelled => {
                                state.status = ProcessStatus::Killed;
                                if state.cancelled_early {
                                    state.notification_claimed = true;
                                    None
                                } else if state.stopped_by_user {
                                    Some((false, true))
                                } else {
                                    state.notification_claimed = true;
                                    None
                                }
                            }
                        }
                    }
                };

                if !closed.load(Ordering::Acquire) {
                    (sync_persisted)();
                }

                if let Some((wakes_agent, user_cancelled)) = emit {
                    if !closed.load(Ordering::Acquire) && !task.state.lock().notification_claimed {
                        let (text, priority) = if user_cancelled {
                            (
                                format_timer_user_cancelled(&task.id, &task.label),
                                NotificationPriority::Normal,
                            )
                        } else {
                            (
                                format_timer_fired(&task.id, &task.label, &task.prompt),
                                NotificationPriority::High,
                            )
                        };
                        bus.publish(PublishMessage {
                            sender_id: task.id.clone(),
                            text,
                            wakes_agent,
                            delivery: DeliveryPolicy::NextInvocation,
                            priority,
                            marks_sender_claimed: true,
                            triggers_early_cancel: false,
                        });
                    }
                }
            });
        }
        ScheduleConfig::Cron {
            schedule,
            jitter_key,
            max_iterations,
            exact_timing,
        } => {
            let schedule = schedule.clone();
            let jitter_key = jitter_key.clone();
            let max_iterations = *max_iterations;
            let exact_timing = *exact_timing;
            tokio::spawn(async move {
                loop {
                    let next_fire_ms = {
                        let mut state = task.state.lock();
                        if state.status.is_terminal() {
                            return;
                        }
                        let now = now_epoch_ms();
                        match state.next_fire_at_ms {
                            Some(existing) if existing > now => Some(existing),
                            _ => {
                                let resolved = schedule.next_slot_and_fire_epoch_ms(
                                    now,
                                    state.last_scheduled_slot_ms,
                                    &jitter_key,
                                    exact_timing,
                                );
                                if let Some((slot_ms, fire_ms)) = resolved {
                                    state.last_scheduled_slot_ms = Some(slot_ms);
                                    state.next_fire_at_ms = Some(fire_ms);
                                    Some(fire_ms)
                                } else {
                                    state.next_fire_at_ms = None;
                                    None
                                }
                            }
                        }
                    };
                    if !closed.load(Ordering::Acquire) {
                        (sync_persisted)();
                    }

                    let Some(target_ms) = next_fire_ms else {
                        let mut state = task.state.lock();
                        state.status = ProcessStatus::Completed;
                        state.finished_at = Some(Instant::now());
                        state.next_fire_at_ms = None;
                        drop(state);
                        if !closed.load(Ordering::Acquire) {
                            (sync_persisted)();
                        }
                        return;
                    };

                    let wait_ms = target_ms.saturating_sub(now_epoch_ms());
                    let fired = tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => true,
                        _ = task.cancel.cancelled() => false,
                    };

                    if !fired {
                        if closed.load(Ordering::Acquire) {
                            return;
                        }
                        let notify_user_cancel = {
                            let mut state = task.state.lock();
                            if state.status.is_terminal() {
                                false
                            } else {
                                state.status = ProcessStatus::Killed;
                                state.finished_at = Some(Instant::now());
                                state.next_fire_at_ms = None;
                                if state.stopped_by_user {
                                    true
                                } else {
                                    state.notification_claimed = true;
                                    false
                                }
                            }
                        };
                        (sync_persisted)();
                        if notify_user_cancel && !closed.load(Ordering::Acquire) {
                            bus.publish(PublishMessage {
                                sender_id: task.id.clone(),
                                text: format_cron_user_cancelled(&task.id, &task.label),
                                wakes_agent: false,
                                delivery: DeliveryPolicy::NextInvocation,
                                priority: NotificationPriority::Normal,
                                marks_sender_claimed: true,
                                triggers_early_cancel: false,
                            });
                        }
                        return;
                    }

                    if closed.load(Ordering::Acquire) {
                        return;
                    }

                    let (iteration, completed) = {
                        let mut state = task.state.lock();
                        if state.status.is_terminal() {
                            return;
                        }
                        state.iterations_completed = state.iterations_completed.saturating_add(1);
                        let iter = state.iterations_completed;
                        let done = max_iterations.is_some_and(|max| iter >= max);
                        if done {
                            state.status = ProcessStatus::Completed;
                            state.finished_at = Some(Instant::now());
                            state.next_fire_at_ms = None;
                        } else {
                            // Clear so the next iteration computes a fresh future timestamp.
                            state.next_fire_at_ms = None;
                        }
                        (iter, done)
                    };

                    bus.publish(PublishMessage {
                        sender_id: task.id.clone(),
                        text: format_cron_fired(
                            &task.id,
                            &task.label,
                            iteration,
                            max_iterations,
                            &task.prompt,
                        ),
                        wakes_agent: true,
                        delivery: DeliveryPolicy::NextInvocation,
                        priority: NotificationPriority::High,
                        marks_sender_claimed: completed,
                        triggers_early_cancel: false,
                    });

                    if completed {
                        if !closed.load(Ordering::Acquire) {
                            (sync_persisted)();
                        }
                        return;
                    }
                }
            });
        }
    }
}

fn mark_cancelled_early(task: &Arc<ScheduleTask>) {
    let mut state = task.state.lock();
    if !state.status.is_terminal() {
        state.status = ProcessStatus::Killed;
        state.cancelled_early = true;
        state.notification_claimed = true;
        state.finished_at = Some(Instant::now());
        state.next_fire_at_ms = None;
    }
}
