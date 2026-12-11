//! Session-scoped coordinator for background shell commands and scheduled
//! timers. Delegates buffering (`output_buffer`), notification leasing & XML
//! formatting (`notifications`), interactive prompt detection (`input_prompt`),
//! and timeout/idle watchdogs (`watchdog`) to focused submodules.

use std::collections::HashMap;
use std::collections::VecDeque;
use std::fs::File;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::LazyLock;
use std::time::Duration;
use std::time::Instant;

use parking_lot::Mutex;
use parking_lot::RwLock;
use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;
use tokio::sync::Notify;
use tokio::sync::OwnedSemaphorePermit;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::notifications::append_before_closing_notification_tag;
use super::notifications::format_notification;
use super::notifications::format_remaining_tasks_block;
use super::notifications::format_timer_fired;
use super::notifications::format_timer_user_cancelled;
use super::notifications::next_seq;
use super::notifications::notification_command;
use super::notifications::notification_text;
use super::notifications::DeliveryPolicy;
use super::notifications::NotificationLease;
use super::notifications::NotificationPriority;
use super::notifications::ProcessNotification;
use super::output_buffer::read_output;
use super::output_buffer::remove_output_file;
use super::output_buffer::ProcessOutput;
use super::spawn::kill_process_group;
use super::spawn::SpawnedChild;
use super::types::format_timer_label;
use super::types::now_epoch_ms;
use super::types::BackgroundReason;
use super::types::ProcessSnapshot;
use super::types::ProcessStatus;
use super::types::ProcessSummary;
use super::types::StartProcess;
use super::types::StartTimer;
use super::types::TaskKind;
use super::types::TaskOrigin;
use super::types::TimerCondition;
use super::watchdog::default_idle_nudge_duration;
use super::watchdog::ensure_task_watchdog;
use super::watchdog::spawn_idle_nudge;
use super::watchdog::DEFAULT_INPUT_PROMPT_QUIET;
use crate::types::ToolError;

const IO_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_RUNNING_TASKS: usize = 32;
const MAX_RUNNING_TIMERS: usize = 16;
const MAX_GLOBAL_RUNNING_TASKS: usize = 128;
const MAX_TRACKED_TASKS: usize = 96;
const MAX_RETAINED_TERMINAL_TASKS: usize = 64;
const MAX_RETAINED_TERMINAL_TIMERS: usize = 32;
const MAX_TOMBSTONES: usize = 256;

static GLOBAL_PROCESS_PERMITS: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_GLOBAL_RUNNING_TASKS)));

#[derive(Clone)]
pub struct ProcessManager {
    inner: Arc<ProcessManagerInner>,
}

pub(super) struct ProcessManagerInner {
    blocking_waiters: AtomicUsize,
    wait_release_generation: AtomicU64,
    pub(super) next_notification_seq: AtomicU64,
    pub(super) mid_turn_wake_seq: AtomicU64,
    pub(super) wake_notify: Arc<Notify>,
    pub(super) tasks: RwLock<HashMap<String, Arc<ProcessTask>>>,
    pub(super) timers: RwLock<HashMap<String, Arc<TimerTask>>>,
    tombstones: Mutex<VecDeque<ProcessTombstone>>,
    pub(super) notifications: Mutex<Vec<ProcessNotification>>,
    pub(super) idle_nudge_duration: Mutex<Option<Duration>>,
    pub(super) idle_nudge_cancel: Mutex<Option<CancellationToken>>,
    pub(super) input_prompt_quiet: Mutex<Duration>,
    lifecycle: Mutex<()>,
    pub(super) closed: AtomicBool,
}

#[derive(Clone)]
struct ProcessTombstone {
    task_id: String,
    command: String,
    status: ProcessStatus,
    exit_code: Option<i32>,
    output_path: PathBuf,
    output_retained: bool,
}

pub(super) fn signal_wake(inner: &ProcessManagerInner, mid_turn_wake: bool) {
    if mid_turn_wake {
        inner.mid_turn_wake_seq.fetch_add(1, Ordering::AcqRel);
    }
    inner.wake_notify.notify_waiters();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopOrigin {
    Model,
    User,
}

/// Keeps the blocking-wait count accurate even if the wait exits by `?`.
pub(super) struct BlockingWaitGuard {
    inner: Arc<ProcessManagerInner>,
}

impl Drop for BlockingWaitGuard {
    fn drop(&mut self) {
        self.inner.blocking_waiters.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(super) struct ProcessTask {
    pub(super) id: String,
    pub(super) origin: TaskOrigin,
    tool_call_id: String,
    command: String,
    description: Option<String>,
    cwd: PathBuf,
    output_path: PathBuf,
    started_at: Instant,
    started_at_ms: u64,
    pgid: Option<u32>,
    pub(super) is_daemon: bool,
    pub(super) notification_timeout: Option<Duration>,
    pub(super) watchdog_started: AtomicBool,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pub(super) output: Arc<Mutex<ProcessOutput>>,
    pub(super) state: Mutex<ProcessState>,
    pub(super) cancel: CancellationToken,
}

pub(super) struct TimerTask {
    pub(super) id: String,
    label: String,
    duration: Duration,
    prompt: String,
    condition: TimerCondition,
    started_at: Instant,
    started_at_ms: u64,
    pub(super) state: Mutex<TimerState>,
    pub(super) cancel: CancellationToken,
}

pub(super) struct TimerState {
    pub(super) status: ProcessStatus,
    pub(super) notification_claimed: bool,
    stopped_by_user: bool,
    cancelled_early: bool,
    finished_at: Option<Instant>,
}

pub(super) struct ProcessState {
    pub(super) status: ProcessStatus,
    exit_code: Option<i32>,
    requested_status: Option<ProcessStatus>,
    notify_on_completion: bool,
    pub(super) notification_claimed: bool,
    stopped_by_user: bool,
    finished_at: Option<Instant>,
    stall_wakes: u32,
    pub(super) waiting_for_input: Option<String>,
    global_permit: Option<OwnedSemaphorePermit>,
}

impl Default for ProcessManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(ProcessManagerInner {
                blocking_waiters: AtomicUsize::new(0),
                wait_release_generation: AtomicU64::new(0),
                next_notification_seq: AtomicU64::new(1),
                mid_turn_wake_seq: AtomicU64::new(0),
                wake_notify: Arc::new(Notify::new()),
                tasks: RwLock::new(HashMap::new()),
                timers: RwLock::new(HashMap::new()),
                tombstones: Mutex::new(VecDeque::new()),
                notifications: Mutex::new(Vec::new()),
                idle_nudge_duration: Mutex::new(default_idle_nudge_duration()),
                idle_nudge_cancel: Mutex::new(None),
                input_prompt_quiet: Mutex::new(DEFAULT_INPUT_PROMPT_QUIET),
                lifecycle: Mutex::new(()),
                closed: AtomicBool::new(false),
            }),
        }
    }

    pub async fn start(&self, mut request: StartProcess) -> Result<String, ToolError> {
        let _lifecycle = self.inner.lifecycle.lock();
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(ToolError::Failed(
                "Background process manager is closed for this session".into(),
            ));
        }
        self.prune_claimed_terminal_tasks();
        let tasks = self.inner.tasks.read();
        let running = tasks
            .values()
            .filter(|task| !task.state.lock().status.is_terminal())
            .count();
        if running >= MAX_RUNNING_TASKS {
            return Err(ToolError::Failed(format!(
                "Too many running background processes (limit: {MAX_RUNNING_TASKS}). \
                 Use task_stop on tasks you no longer need before starting more."
            )));
        }
        if tasks.len() >= MAX_TRACKED_TASKS {
            return Err(ToolError::Failed(format!(
                "Too many retained background tasks (limit: {MAX_TRACKED_TASKS}). Read completed task output before starting more commands."
            )));
        }
        drop(tasks);

        let global_permit = GLOBAL_PROCESS_PERMITS
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                ToolError::Failed(format!(
                    "Too many running processes across sessions (limit: {MAX_GLOBAL_RUNNING_TASKS}). \
                     Other sessions hold some of these; use task_stop on tasks this session no longer needs."
                ))
            })?;
        let task_id = Uuid::new_v4().to_string();
        let output_path = request
            .output_dir
            .join(format!("{}-bash-output.txt", task_id));
        std::fs::create_dir_all(&request.output_dir).map_err(|error| {
            ToolError::Failed(format!(
                "Failed to create process output directory {}: {error}",
                request.output_dir.display()
            ))
        })?;
        let file = File::create(&output_path).map_err(|error| {
            ToolError::Failed(format!(
                "Failed to create process output file {}: {error}",
                output_path.display()
            ))
        })?;

        // Pipe stdin so running background tasks can receive interactive input
        // via `task_send_input`, while `setsid()` in `SpawnedChild::spawn`
        // keeps them completely isolated from evot's controlling TTY.
        request.command.stdin(std::process::Stdio::piped());
        request.command.stdout(std::process::Stdio::piped());
        request.command.stderr(std::process::Stdio::piped());
        let mut child = match SpawnedChild::spawn(&mut request.command) {
            Ok(child) => child,
            Err(error) => {
                remove_output_file(&output_path);
                return Err(ToolError::Failed(format!("Failed to execute: {error}")));
            }
        };
        let stdin = child.stdin();
        let stdout = child.stdout();
        let stderr = child.stderr();
        let pgid = child.pgid();

        let notification_timeout = (!request.is_daemon)
            .then_some(request.notification_timeout)
            .flatten()
            .filter(|d| !d.is_zero());

        let task = Arc::new(ProcessTask {
            id: task_id.clone(),
            origin: request.origin,
            tool_call_id: request.tool_call_id,
            command: request.command_text,
            description: request.description.and_then(|description| {
                let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
                (!description.is_empty()).then_some(description)
            }),
            cwd: request.cwd,
            output_path,
            started_at: Instant::now(),
            started_at_ms: now_epoch_ms(),
            pgid,
            is_daemon: request.is_daemon,
            notification_timeout,
            watchdog_started: AtomicBool::new(false),
            stdin: tokio::sync::Mutex::new(stdin),
            output: Arc::new(Mutex::new(ProcessOutput::new(file, request.tail_bytes))),
            state: Mutex::new(ProcessState {
                status: request.background_reason.map_or(
                    ProcessStatus::RunningForeground,
                    ProcessStatus::RunningBackground,
                ),
                exit_code: None,
                requested_status: None,
                notify_on_completion: request.background_reason.is_some()
                    && request.origin == TaskOrigin::Agent,
                notification_claimed: false,
                stopped_by_user: false,
                finished_at: None,
                stall_wakes: 0,
                waiting_for_input: None,
                global_permit: Some(global_permit),
            }),
            cancel: CancellationToken::new(),
        });
        self.inner
            .tasks
            .write()
            .insert(task_id.clone(), Arc::clone(&task));

        if request.background_reason.is_some() {
            ensure_task_watchdog(&self.inner, &task);
        }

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

        let weak_inner = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let timeout = tokio::time::sleep(request.timeout);
            tokio::pin!(timeout);
            let mut timed_out = false;
            let (wait_result, forced_status) = loop {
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
                        if !request.background_on_timeout {
                            let _ = child.kill().await;
                            break (child.wait().await, Some(ProcessStatus::TimedOut));
                        }
                        let transitioned = {
                            let mut state = task.state.lock();
                            if matches!(state.status, ProcessStatus::RunningForeground) {
                                state.status = ProcessStatus::RunningBackground(
                                    BackgroundReason::TimeoutElapsed,
                                );
                                state.notify_on_completion = task.origin == TaskOrigin::Agent;
                                true
                            } else {
                                false
                            }
                        };
                        if transitioned {
                            if let Some(inner) = weak_inner.upgrade() {
                                ensure_task_watchdog(&inner, &task);
                                inner.wake_notify.notify_waiters();
                            }
                        }
                    }
                }
            };

            // Release stdin pipe as soon as the process exits.
            *task.stdin.lock().await = None;

            if tokio::time::timeout(IO_DRAIN_TIMEOUT, async {
                if let Some(handle) = stdout_task.as_mut() {
                    let _ = handle.await;
                }
                if let Some(handle) = stderr_task.as_mut() {
                    let _ = handle.await;
                }
            })
            .await
            .is_err()
            {
                if let Some(handle) = stdout_task {
                    handle.abort();
                }
                if let Some(handle) = stderr_task {
                    handle.abort();
                }
            }
            task.output.lock().finish();

            let exit_code = match wait_result {
                Ok(status) => status.code().map_or(-1, |code| code),
                Err(error) => {
                    tracing::warn!(%error, task_id = %task.id, "background process wait failed");
                    -1
                }
            };
            {
                let mut state = task.state.lock();
                state.exit_code = Some(exit_code);
                state.status = forced_status
                    .or_else(|| state.requested_status.clone())
                    .unwrap_or(if exit_code == 0 {
                        ProcessStatus::Completed
                    } else {
                        ProcessStatus::Failed
                    });
                state.finished_at = Some(Instant::now());
                state.waiting_for_input = None;
                state.global_permit.take();
            }

            if let Some(inner) = weak_inner.upgrade() {
                let snapshot = task.snapshot();
                let mut should_cancel_timers = false;
                let mut mid_turn_wake = false;
                {
                    let mut notifications = inner.notifications.lock();
                    let state = task.state.lock();
                    if state.notify_on_completion && !state.notification_claimed {
                        let wakes_agent = !state.stopped_by_user;
                        let priority = if matches!(
                            snapshot.status,
                            ProcessStatus::Failed | ProcessStatus::TimedOut
                        ) {
                            NotificationPriority::Failure
                        } else {
                            NotificationPriority::Normal
                        };
                        notifications.push(ProcessNotification {
                            seq: next_seq(&inner),
                            task_id: task.id.clone(),
                            text: format_notification(&snapshot),
                            wakes_agent,
                            delivery: DeliveryPolicy::NextInvocation,
                            priority,
                            leased: false,
                            marks_task_claimed: true,
                        });
                        should_cancel_timers = true;
                        mid_turn_wake = wakes_agent;
                    }
                }
                if should_cancel_timers {
                    cancel_matching_timers(&inner, &task.id);
                }
                signal_wake(&inner, mid_turn_wake);
            }
        });

        Ok(task_id)
    }

    /// Launch a user-initiated `!command` directly in the background without
    /// notifying/waking the LLM on completion.
    pub async fn start_user_command(
        &self,
        command_text: String,
        cwd: PathBuf,
        output_dir: PathBuf,
    ) -> Result<ProcessSummary, ToolError> {
        let mut command = tokio::process::Command::new("bash");
        command.arg("-c").arg(&command_text);
        command.current_dir(&cwd);
        let task_id = self
            .start(StartProcess {
                command,
                command_text,
                description: None,
                origin: TaskOrigin::User,
                tool_call_id: String::new(),
                cwd,
                timeout: Duration::from_secs(24 * 60 * 60),
                output_dir,
                tail_bytes: 256 * 1024,
                background_reason: Some(BackgroundReason::Explicit),
                background_on_timeout: true,
                is_daemon: false,
                notification_timeout: None,
            })
            .await?;
        self.summary(&task_id)
            .ok_or_else(|| ToolError::Failed("started user task disappeared".into()))
    }

    /// Write `input` bytes to a running shell task's stdin and optionally close
    /// stdin (EOF). Clears any pending `waiting_for_input` flag on the task.
    pub async fn send_input(
        &self,
        task_id: &str,
        input: &str,
        close_stdin: bool,
    ) -> Result<ProcessSummary, ToolError> {
        if self.inner.timers.read().contains_key(task_id) {
            return Err(ToolError::Failed(format!(
                "Task {task_id} is a scheduled timer and does not accept stdin input."
            )));
        }
        let task = self.resolve_shell_task(task_id)?;
        {
            let state = task.state.lock();
            if state.status.is_terminal() {
                return Err(ToolError::Failed(format!(
                    "Task {} has already finished ({}).",
                    task.id,
                    state.status.as_str()
                )));
            }
        }
        {
            let mut stdin_guard = task.stdin.lock().await;
            let stdin = stdin_guard.as_mut().ok_or_else(|| {
                ToolError::Failed(format!("Stdin for task {} is already closed.", task.id))
            })?;
            if !input.is_empty() {
                stdin.write_all(input.as_bytes()).await.map_err(|error| {
                    ToolError::Failed(format!(
                        "Failed to write stdin for task {}: {error}",
                        task.id
                    ))
                })?;
                stdin.flush().await.map_err(|error| {
                    ToolError::Failed(format!(
                        "Failed to flush stdin for task {}: {error}",
                        task.id
                    ))
                })?;
            }
            if close_stdin {
                *stdin_guard = None;
            }
        }
        {
            let mut state = task.state.lock();
            state.waiting_for_input = None;
        }
        // Drop any unleased waiting-for-input alerts for this task now that
        // input was delivered.
        self.inner.notifications.lock().retain(|n| {
            n.task_id != task.id
                || n.leased
                || n.marks_task_claimed
                || !n.text.contains("<status>waiting_for_input</status>")
        });
        self.inner.wake_notify.notify_waiters();
        Ok(task.summary())
    }

    fn resolve_shell_task(&self, task_id: &str) -> Result<Arc<ProcessTask>, ToolError> {
        let tasks = self.inner.tasks.read();
        if let Some(exact) = tasks.get(task_id) {
            return Ok(Arc::clone(exact));
        }
        let matches = tasks
            .values()
            .filter(|task| task.id.starts_with(task_id))
            .cloned()
            .collect::<Vec<_>>();
        drop(tasks);
        match matches.as_slice() {
            [single] => Ok(Arc::clone(single)),
            [] => Err(ToolError::Failed(self.missing_task_message(task_id))),
            _ => Err(ToolError::Failed(format!(
                "Task ID prefix is ambiguous: {task_id}"
            ))),
        }
    }

    /// Override the passive idle-nudge timeout (tests or host config).
    /// Passing `None` or zero disables the idle nudger.
    pub fn set_idle_nudge_duration(&self, duration: Option<Duration>) {
        *self.inner.idle_nudge_duration.lock() = duration.filter(|d| !d.is_zero());
    }

    /// Override the quiet duration before interactive prompt detection fires
    /// (zero disables prompt detection; primarily used by tests).
    pub fn set_input_prompt_quiet_duration(&self, duration: Duration) {
        *self.inner.input_prompt_quiet.lock() = duration;
    }

    /// Cancel any armed passive idle-nudge timer.
    pub fn stop_idle_nudge(&self) {
        if let Some(cancel) = self.inner.idle_nudge_cancel.lock().take() {
            cancel.cancel();
        }
    }

    /// Arm the passive idle nudger when a turn completes cleanly and enters idle
    /// while non-daemon background shells are still running.
    pub fn maybe_start_idle_nudge(&self) {
        spawn_idle_nudge(&self.inner);
    }

    /// Schedule a non-blocking one-shot wakeup timer.
    pub fn start_timer(&self, request: StartTimer) -> Result<String, ToolError> {
        let _lifecycle = self.inner.lifecycle.lock();
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(ToolError::Failed(
                "Background process manager is closed for this session".into(),
            ));
        }
        self.prune_claimed_terminal_timers();

        let prompt = request.prompt.trim().to_string();
        if prompt.is_empty() {
            return Err(ToolError::InvalidArgs(
                "timer prompt must not be empty".into(),
            ));
        }
        if request.duration.is_zero() {
            return Err(ToolError::InvalidArgs(
                "timer duration must be at least 1 second".into(),
            ));
        }

        let condition = match request.condition {
            TimerCondition::Never => TimerCondition::Never,
            TimerCondition::Any => TimerCondition::Any,
            TimerCondition::TaskId(raw_id) => {
                let tasks = self.inner.tasks.read();
                let matches = tasks
                    .values()
                    .filter(|task| task.id == raw_id || task.id.starts_with(&raw_id))
                    .collect::<Vec<_>>();
                match matches.as_slice() {
                    [] => {
                        return Err(ToolError::Failed(format!(
                            "Cannot bind timer to unknown task ID: {raw_id}"
                        )));
                    }
                    [task] => {
                        if task.state.lock().status.is_terminal() {
                            return Err(ToolError::Failed(format!(
                                "Task {} has already finished; no timer is needed.",
                                task.id
                            )));
                        }
                        TimerCondition::TaskId(task.id.clone())
                    }
                    _ => {
                        return Err(ToolError::Failed(format!(
                            "Task ID prefix is ambiguous for timer cancel_on: {raw_id}"
                        )));
                    }
                }
            }
        };

        let timers = self.inner.timers.read();
        let active_timers = timers
            .values()
            .filter(|timer| !timer.state.lock().status.is_terminal())
            .collect::<Vec<_>>();
        if active_timers.len() >= MAX_RUNNING_TIMERS {
            return Err(ToolError::Failed(format!(
                "Too many active timers (limit: {MAX_RUNNING_TIMERS}). Cancel an existing timer with task_stop first."
            )));
        }
        if !matches!(condition, TimerCondition::Never) {
            for existing in &active_timers {
                let conflict = match (&existing.condition, &condition) {
                    (TimerCondition::Any, TimerCondition::Any | TimerCondition::TaskId(_)) => true,
                    (TimerCondition::TaskId(_), TimerCondition::Any) => true,
                    (TimerCondition::TaskId(a), TimerCondition::TaskId(b)) if a == b => true,
                    _ => false,
                };
                if conflict {
                    return Err(ToolError::Failed(format!(
                        "An active timer ({}, cancel_on={}) already covers cancel_on={}. Rely on the existing timer or cancel it with task_stop before creating a replacement.",
                        existing.id, existing.condition, condition
                    )));
                }
            }
        }
        drop(timers);

        let task_id = Uuid::new_v4().to_string();
        let label = format_timer_label(request.duration);
        let timer = Arc::new(TimerTask {
            id: task_id.clone(),
            label,
            duration: request.duration,
            prompt,
            condition,
            started_at: Instant::now(),
            started_at_ms: now_epoch_ms(),
            state: Mutex::new(TimerState {
                status: ProcessStatus::RunningBackground(BackgroundReason::Explicit),
                notification_claimed: false,
                stopped_by_user: false,
                cancelled_early: false,
                finished_at: None,
            }),
            cancel: CancellationToken::new(),
        });
        self.inner
            .timers
            .write()
            .insert(task_id.clone(), Arc::clone(&timer));

        let weak_inner = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let fired = tokio::select! {
                _ = tokio::time::sleep(timer.duration) => true,
                _ = timer.cancel.cancelled() => false,
            };

            let emit = {
                let mut state = timer.state.lock();
                if state.status.is_terminal() {
                    None
                } else {
                    state.finished_at = Some(Instant::now());
                    if fired {
                        state.status = ProcessStatus::Completed;
                        Some((true, false))
                    } else {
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
            };

            if let (Some((wakes_agent, user_cancelled)), Some(inner)) = (emit, weak_inner.upgrade())
            {
                let text = if user_cancelled {
                    format_timer_user_cancelled(&timer.id, &timer.label)
                } else {
                    format_timer_fired(&timer.id, &timer.label, &timer.prompt)
                };
                let mut pushed = false;
                {
                    let mut notifications = inner.notifications.lock();
                    if !timer.state.lock().notification_claimed {
                        notifications.push(ProcessNotification {
                            seq: next_seq(&inner),
                            task_id: timer.id.clone(),
                            text,
                            wakes_agent,
                            delivery: DeliveryPolicy::NextInvocation,
                            priority: NotificationPriority::Normal,
                            leased: false,
                            marks_task_claimed: true,
                        });
                        pushed = true;
                    }
                }
                if pushed {
                    signal_wake(&inner, wakes_agent);
                }
            }
        });

        Ok(task_id)
    }

    pub fn background(&self, task_id: &str, reason: BackgroundReason) -> bool {
        let Some(task) = self.inner.tasks.read().get(task_id).cloned() else {
            return false;
        };
        let mut state = task.state.lock();
        if !matches!(state.status, ProcessStatus::RunningForeground) {
            return false;
        }
        state.status = ProcessStatus::RunningBackground(reason);
        state.notify_on_completion = task.origin == TaskOrigin::Agent;
        drop(state);
        ensure_task_watchdog(&self.inner, &task);
        self.inner.wake_notify.notify_waiters();
        true
    }

    pub fn background_all_foreground(&self, reason: BackgroundReason) -> Vec<String> {
        let tasks = self
            .inner
            .tasks
            .read()
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut moved = Vec::new();
        for task in tasks {
            let transitioned = {
                let mut state = task.state.lock();
                if !matches!(state.status, ProcessStatus::RunningForeground) {
                    false
                } else {
                    state.status = ProcessStatus::RunningBackground(reason);
                    state.notify_on_completion = task.origin == TaskOrigin::Agent;
                    true
                }
            };
            if transitioned {
                ensure_task_watchdog(&self.inner, &task);
                moved.push(task.id.clone());
            }
        }
        if !moved.is_empty() {
            self.inner.wake_notify.notify_waiters();
        }
        moved
    }

    pub fn blocking_waiters(&self) -> usize {
        self.inner.blocking_waiters.load(Ordering::Acquire)
    }

    pub fn release_blocking_waiters(&self) -> usize {
        let waiting = self.blocking_waiters();
        if waiting > 0 {
            self.inner
                .wait_release_generation
                .fetch_add(1, Ordering::AcqRel);
            self.inner.wake_notify.notify_waiters();
        }
        waiting
    }

    pub(crate) fn wake_notify(&self) -> Arc<Notify> {
        Arc::clone(&self.inner.wake_notify)
    }

    pub(crate) fn mid_turn_wake_seq(&self) -> u64 {
        self.inner.mid_turn_wake_seq.load(Ordering::Acquire)
    }

    pub(crate) fn has_other_mid_turn_wake_notification(&self, excluded_task_id: &str) -> bool {
        self.inner.notifications.lock().iter().any(|notification| {
            !notification.leased
                && notification.wakes_agent
                && notification.delivery == DeliveryPolicy::NextInvocation
                && notification.task_id != excluded_task_id
        })
    }

    /// True when at least one finite (non-daemon) agent-tracked background shell
    /// or scheduled timer is still non-terminal. User-origin `!` shells and
    /// long-lived `is_daemon` servers are excluded so they never hold turns open
    /// or suppress end-of-turn checklist guards.
    pub fn has_running_agent_tasks(&self) -> bool {
        let has_shell = self.inner.tasks.read().values().any(|task| {
            task.origin == TaskOrigin::Agent
                && !task.is_daemon
                && matches!(
                    task.state.lock().status,
                    ProcessStatus::RunningBackground(_)
                )
        });
        has_shell
            || self
                .inner
                .timers
                .read()
                .values()
                .any(|timer| !timer.state.lock().status.is_terminal())
    }

    /// Wait until at least one agent-waking notification is queued, coalescing
    /// burst completions that arrive within `coalesce` (capped at 3x `coalesce`).
    pub async fn wait_for_wake_notification(&self, coalesce: Duration, timeout: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.inner.wake_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.inner.closed.load(Ordering::Acquire) {
                return false;
            }
            if self.pending_wake_notifications() > 0 {
                if !coalesce.is_zero() {
                    let max_deadline =
                        (tokio::time::Instant::now() + coalesce.saturating_mul(3)).min(deadline);
                    loop {
                        let more = self.inner.wake_notify.notified();
                        tokio::pin!(more);
                        more.as_mut().enable();
                        if self.inner.closed.load(Ordering::Acquire)
                            || self.pending_wake_notifications() == 0
                            || tokio::time::Instant::now() >= max_deadline
                        {
                            break;
                        }
                        let window = (tokio::time::Instant::now() + coalesce).min(max_deadline);
                        if tokio::time::timeout_at(window, more).await.is_err() {
                            break;
                        }
                    }
                }
                return !self.inner.closed.load(Ordering::Acquire)
                    && self.pending_wake_notifications() > 0;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return false;
            }
        }
    }

    pub(super) fn wait_release_generation(&self) -> u64 {
        self.inner.wait_release_generation.load(Ordering::Acquire)
    }

    pub(super) fn enter_blocking_wait(&self) -> BlockingWaitGuard {
        self.inner.blocking_waiters.fetch_add(1, Ordering::AcqRel);
        BlockingWaitGuard {
            inner: Arc::clone(&self.inner),
        }
    }

    pub fn snapshot(&self, task_id: &str) -> Option<ProcessSnapshot> {
        if let Some(task) = self.inner.tasks.read().get(task_id) {
            return Some(task.snapshot());
        }
        self.inner
            .timers
            .read()
            .get(task_id)
            .map(|timer| timer.snapshot())
    }

    pub(super) fn record_stall_wake(&self, task_id: &str) -> u32 {
        let Some(task) = self.inner.tasks.read().get(task_id).cloned() else {
            return 0;
        };
        let mut state = task.state.lock();
        state.stall_wakes = state.stall_wakes.saturating_add(1);
        state.stall_wakes
    }

    pub fn summary(&self, task_id: &str) -> Option<ProcessSummary> {
        if let Some(task) = self.inner.tasks.read().get(task_id) {
            return Some(task.summary());
        }
        self.inner
            .timers
            .read()
            .get(task_id)
            .map(|timer| timer.summary())
    }

    pub fn snapshots(&self) -> Vec<ProcessSnapshot> {
        let mut snapshots = self
            .inner
            .tasks
            .read()
            .values()
            .map(|task| task.snapshot())
            .collect::<Vec<_>>();
        snapshots.extend(
            self.inner
                .timers
                .read()
                .values()
                .map(|timer| timer.snapshot()),
        );
        snapshots.sort_by_key(|snapshot| snapshot.elapsed);
        snapshots
    }

    pub fn summaries(&self) -> Vec<ProcessSummary> {
        let mut summaries = self
            .inner
            .tasks
            .read()
            .values()
            .map(|task| task.summary())
            .collect::<Vec<_>>();
        summaries.extend(
            self.inner
                .timers
                .read()
                .values()
                .map(|timer| timer.summary()),
        );
        summaries.sort_by_key(|summary| summary.elapsed);
        summaries
    }

    pub async fn wait(&self, task_id: &str, timeout: Duration) -> Option<ProcessSnapshot> {
        let started = Instant::now();
        loop {
            let snapshot = self.snapshot(task_id)?;
            if snapshot.status.is_terminal() || started.elapsed() >= timeout {
                return Some(snapshot);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub async fn stop(&self, task_id: &str) -> Option<ProcessSnapshot> {
        self.stop_with_origin(task_id, StopOrigin::Model).await
    }

    pub async fn stop_by_user(&self, task_id: &str) -> Option<ProcessSnapshot> {
        self.stop_with_origin(task_id, StopOrigin::User).await
    }

    async fn stop_with_origin(&self, task_id: &str, origin: StopOrigin) -> Option<ProcessSnapshot> {
        let timer = self.inner.timers.read().get(task_id).cloned();
        if let Some(timer) = timer {
            let terminal = {
                let mut state = timer.state.lock();
                if state.status.is_terminal() {
                    true
                } else {
                    state.stopped_by_user = origin == StopOrigin::User;
                    if origin == StopOrigin::Model {
                        state.notification_claimed = true;
                    }
                    false
                }
            };
            if terminal {
                return Some(timer.snapshot());
            }
            timer.cancel.cancel();
            return self.wait(task_id, Duration::from_secs(2)).await;
        }
        let task = self.inner.tasks.read().get(task_id).cloned()?;
        let terminal = {
            let mut state = task.state.lock();
            if state.status.is_terminal() {
                true
            } else {
                state.requested_status = Some(ProcessStatus::Killed);
                state.stopped_by_user = origin == StopOrigin::User;
                false
            }
        };
        if terminal {
            return Some(task.snapshot());
        }
        task.cancel.cancel();
        self.wait(task_id, Duration::from_secs(5)).await
    }

    pub async fn stop_all_background(&self, timeout: Duration) -> Vec<ProcessSummary> {
        self.stop_idle_nudge();
        let tasks = self
            .inner
            .tasks
            .read()
            .values()
            .filter(|task| {
                matches!(
                    task.state.lock().status,
                    ProcessStatus::RunningBackground(_)
                )
            })
            .cloned()
            .collect::<Vec<_>>();
        let timers = self
            .inner
            .timers
            .read()
            .values()
            .filter(|timer| {
                matches!(
                    timer.state.lock().status,
                    ProcessStatus::RunningBackground(_)
                )
            })
            .cloned()
            .collect::<Vec<_>>();
        for task in &tasks {
            let mut state = task.state.lock();
            if state.status.is_terminal() {
                continue;
            }
            state.requested_status = Some(ProcessStatus::Killed);
            state.stopped_by_user = true;
            task.cancel.cancel();
        }
        for timer in &timers {
            let mut state = timer.state.lock();
            if state.status.is_terminal() {
                continue;
            }
            state.stopped_by_user = true;
            timer.cancel.cancel();
        }

        let started = Instant::now();
        while started.elapsed() < timeout {
            let tasks_done = tasks
                .iter()
                .all(|task| task.state.lock().status.is_terminal());
            let timers_done = timers
                .iter()
                .all(|timer| timer.state.lock().status.is_terminal());
            if tasks_done && timers_done {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let mut results = tasks.iter().map(|task| task.summary()).collect::<Vec<_>>();
        results.extend(timers.iter().map(|timer| timer.summary()));
        results
    }

    pub fn kill_all_now(&self) -> usize {
        self.inner.closed.store(true, Ordering::Release);
        self.inner.wake_notify.notify_waiters();
        self.stop_idle_nudge();
        for timer in self.inner.timers.read().values() {
            let mut state = timer.state.lock();
            if !state.status.is_terminal() {
                state.cancelled_early = true;
                timer.cancel.cancel();
            }
        }
        let targets = self
            .inner
            .tasks
            .read()
            .values()
            .filter_map(|task| {
                let mut state = task.state.lock();
                if state.status.is_terminal() {
                    return None;
                }
                state.requested_status = Some(ProcessStatus::Killed);
                task.cancel.cancel();
                task.pgid
            })
            .collect::<Vec<_>>();
        let mut killed = 0;
        for pgid in targets {
            if kill_process_group(pgid) {
                killed += 1;
            }
        }
        killed
    }

    pub fn is_idle(&self) -> bool {
        self.inner.tasks.read().is_empty() && self.inner.timers.read().is_empty()
    }

    pub fn is_reclaimable(&self) -> bool {
        let tasks_reclaimable = self.inner.tasks.read().values().all(|task| {
            let state = task.state.lock();
            state.status.is_terminal() && state.notification_claimed
        });
        let timers_reclaimable = self.inner.timers.read().values().all(|timer| {
            let state = timer.state.lock();
            state.status.is_terminal() && state.notification_claimed
        });
        tasks_reclaimable && timers_reclaimable
    }

    pub fn cleanup_reclaimable_outputs(&self) {
        let paths = self
            .inner
            .tasks
            .read()
            .values()
            .filter_map(|task| {
                let state = task.state.lock();
                (state.status.is_terminal() && state.notification_claimed)
                    .then(|| task.output_path.clone())
            })
            .collect::<Vec<_>>();
        for path in paths {
            remove_output_file(&path);
        }
    }

    fn entomb(&self, task: &ProcessTask, output_retained: bool) {
        let (status, exit_code) = {
            let state = task.state.lock();
            (state.status.clone(), state.exit_code)
        };
        let mut tombstones = self.inner.tombstones.lock();
        tombstones.retain(|existing| existing.task_id != task.id);
        tombstones.push_back(ProcessTombstone {
            task_id: task.id.clone(),
            command: task.command.clone(),
            status,
            exit_code,
            output_path: task.output_path.clone(),
            output_retained,
        });
        while tombstones.len() > MAX_TOMBSTONES {
            tombstones.pop_front();
        }
    }

    pub fn reaped_summary(&self, task_id: &str) -> Option<String> {
        let tombstone = self
            .inner
            .tombstones
            .lock()
            .iter()
            .find(|entry| entry.task_id == task_id)
            .cloned()?;
        let command = tombstone.command.replace(['<', '>'], "");
        let outcome = match tombstone.exit_code {
            Some(code) => format!("{} (exit {code})", tombstone.status.as_str()),
            None => tombstone.status.as_str().to_string(),
        };
        let mut text = format!(
            "Task {task_id} already finished and its record was released.\nCommand: {command}\nOutcome: {outcome}"
        );
        if tombstone.output_retained {
            text.push_str(&format!(
                "\nOutput file: {}",
                tombstone.output_path.display()
            ));
        } else {
            text.push_str("\nIts output file has been cleaned up.");
        }
        text.push_str("\nDo not re-run the command solely to recover this result.");
        Some(text)
    }

    pub fn missing_task_message(&self, task_id: &str) -> String {
        self.reaped_summary(task_id)
            .unwrap_or_else(|| format!("No background task found with ID: {task_id}"))
    }

    pub fn forget(&self, task_id: &str) {
        let removed = self.inner.tasks.write().remove(task_id);
        if let Some(task) = removed {
            self.entomb(&task, true);
        }
        self.inner.timers.write().remove(task_id);
        self.inner
            .notifications
            .lock()
            .retain(|notification| notification.task_id != task_id);
    }

    fn prune_claimed_terminal_timers(&self) {
        let mut timers = self.inner.timers.write();
        let terminal_count = timers
            .values()
            .filter(|timer| timer.state.lock().status.is_terminal())
            .count();
        let remove_count = terminal_count.saturating_sub(MAX_RETAINED_TERMINAL_TIMERS);
        if remove_count == 0 {
            return;
        }
        let mut candidates = timers
            .values()
            .filter_map(|timer| {
                let state = timer.state.lock();
                (state.status.is_terminal() && state.notification_claimed)
                    .then_some((timer.started_at, timer.id.clone()))
            })
            .collect::<Vec<_>>();
        candidates.sort_by_key(|(started_at, _)| *started_at);
        for (_, id) in candidates.into_iter().take(remove_count) {
            timers.remove(&id);
        }
    }

    fn prune_claimed_terminal_tasks(&self) {
        let mut tasks = self.inner.tasks.write();
        let terminal_count = tasks
            .values()
            .filter(|task| task.state.lock().status.is_terminal())
            .count();
        let remove_count = terminal_count.saturating_sub(MAX_RETAINED_TERMINAL_TASKS);
        if remove_count == 0 {
            return;
        }

        let mut candidates = tasks
            .values()
            .filter_map(|task| {
                let state = task.state.lock();
                (state.status.is_terminal() && state.notification_claimed)
                    .then_some((task.started_at, task.id.clone()))
            })
            .collect::<Vec<_>>();
        candidates.sort_by_key(|(started_at, _)| *started_at);
        let removed = candidates
            .into_iter()
            .take(remove_count)
            .filter_map(|(_, task_id)| tasks.remove(&task_id))
            .collect::<Vec<_>>();
        drop(tasks);
        for task in &removed {
            self.entomb(task, false);
            remove_output_file(&task.output_path);
        }
    }

    pub fn claim_notification(&self, task_id: &str) {
        if let Some(task) = self.inner.tasks.read().get(task_id).cloned() {
            task.state.lock().notification_claimed = true;
        }
        if let Some(timer) = self.inner.timers.read().get(task_id).cloned() {
            timer.state.lock().notification_claimed = true;
        }
        self.inner
            .notifications
            .lock()
            .retain(|notification| notification.task_id != task_id);
    }

    fn running_agent_summaries(&self) -> Vec<ProcessSummary> {
        let mut running = self
            .inner
            .tasks
            .read()
            .values()
            .filter_map(|task| {
                let summary = task.summary();
                (summary.origin == TaskOrigin::Agent
                    && matches!(summary.status, ProcessStatus::RunningBackground(_)))
                .then_some(summary)
            })
            .collect::<Vec<_>>();
        running.extend(self.inner.timers.read().values().filter_map(|timer| {
            let summary = timer.summary();
            (!summary.status.is_terminal()).then_some(summary)
        }));
        running.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });
        running
    }

    pub fn format_running_tasks_snapshot(&self) -> Option<String> {
        let running = self.running_agent_summaries();
        if running.is_empty() {
            return None;
        }
        let mut out = String::from(
            "# Running Background Tasks\n\n\
             These background tasks/timers are still running in this session. \
             Do not treat them as finished until a completion `<task-notification>` \
             arrives (or inspect them with `task_list` / `task_output`).\n\n",
        );
        for summary in &running {
            let entry = if summary.kind == TaskKind::Timer {
                let remaining_ms = summary
                    .timer_duration
                    .map(|d| d.saturating_sub(summary.elapsed).as_millis() as u64)
                    .unwrap_or(0);
                serde_json::json!({
                    "task_id": summary.task_id,
                    "kind": "timer",
                    "status": summary.status.as_str(),
                    "label": notification_command(&summary.command),
                    "remaining_ms": remaining_ms,
                    "cancel_on": summary.timer_condition.as_deref().unwrap_or("never"),
                    "prompt": summary.timer_prompt.as_deref().map(notification_command).unwrap_or_default(),
                })
            } else {
                serde_json::json!({
                    "task_id": summary.task_id,
                    "kind": "shell",
                    "status": summary.status.as_str(),
                    "is_daemon": summary.is_daemon,
                    "waiting_for_input": summary.waiting_for_input,
                    "command": notification_command(&summary.command),
                    "description": summary.description.as_deref().map(notification_text),
                    "elapsed_ms": summary.elapsed.as_millis() as u64,
                    "output_path": summary.output_path.display().to_string(),
                })
            };
            out.push_str("- ");
            out.push_str(&entry.to_string());
            out.push('\n');
        }
        out.pop();
        Some(out)
    }

    pub fn lease_notifications(&self) -> (Vec<String>, NotificationLease) {
        self.lease_filtered(false)
    }

    pub fn lease_mid_turn_notifications(&self) -> (Vec<String>, NotificationLease) {
        self.lease_filtered(true)
    }

    pub fn take_notifications(&self) -> Vec<String> {
        let (texts, lease) = self.lease_notifications();
        lease.ack();
        texts
    }

    pub fn take_mid_turn_notifications(&self) -> Vec<String> {
        let (texts, lease) = self.lease_mid_turn_notifications();
        lease.ack();
        texts
    }

    fn lease_filtered(&self, mid_turn_only: bool) -> (Vec<String>, NotificationLease) {
        let mut leased_items: Vec<(NotificationPriority, u64, String)> = {
            let mut guard = self.inner.notifications.lock();
            let mut picked = Vec::new();
            for notification in guard.iter_mut() {
                if notification.leased {
                    continue;
                }
                if mid_turn_only && notification.delivery != DeliveryPolicy::NextInvocation {
                    continue;
                }
                notification.leased = true;
                picked.push((
                    notification.priority,
                    notification.seq,
                    notification.text.clone(),
                ));
            }
            picked
        };
        leased_items.sort_by_key(|(priority, _, _)| *priority);
        let mut seqs = Vec::with_capacity(leased_items.len());
        let mut texts = Vec::with_capacity(leased_items.len());
        for (_, seq, text) in leased_items {
            seqs.push(seq);
            texts.push(text);
        }
        if let Some(last) = texts.last_mut() {
            let running = self.running_agent_summaries();
            if let Some(block) = format_remaining_tasks_block(&running) {
                append_before_closing_notification_tag(last, &block);
            }
        }
        (texts, NotificationLease {
            inner: Arc::clone(&self.inner),
            seqs,
        })
    }

    pub fn pending_notifications(&self) -> usize {
        self.inner
            .notifications
            .lock()
            .iter()
            .filter(|notification| !notification.leased)
            .count()
    }

    pub fn pending_wake_notifications(&self) -> usize {
        self.inner
            .notifications
            .lock()
            .iter()
            .filter(|notification| !notification.leased && notification.wakes_agent)
            .count()
    }

    pub async fn terminate_all_and_wait(&self, timeout: Duration) {
        self.terminate_all();
        let started = Instant::now();
        loop {
            let tasks_done = self
                .inner
                .tasks
                .read()
                .values()
                .all(|task| task.state.lock().status.is_terminal());
            let timers_done = self
                .inner
                .timers
                .read()
                .values()
                .all(|timer| timer.state.lock().status.is_terminal());
            if tasks_done && timers_done {
                return;
            }
            if started.elapsed() >= timeout {
                tracing::warn!("timed out waiting for background processes to terminate");
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub fn terminate_all(&self) {
        let _lifecycle = self.inner.lifecycle.lock();
        self.inner.closed.store(true, Ordering::Release);
        self.inner.wake_notify.notify_waiters();
        self.stop_idle_nudge();
        for task in self.inner.tasks.read().values() {
            let mut state = task.state.lock();
            if state.status.is_terminal() {
                continue;
            }
            state.requested_status = Some(ProcessStatus::Killed);
            task.cancel.cancel();
        }
        for timer in self.inner.timers.read().values() {
            let mut state = timer.state.lock();
            if state.status.is_terminal() {
                continue;
            }
            state.cancelled_early = true;
            timer.cancel.cancel();
        }
    }
}

impl Drop for ProcessManager {
    fn drop(&mut self) {
        if Arc::strong_count(&self.inner) == 1 {
            self.terminate_all();
        }
    }
}

impl ProcessTask {
    fn elapsed(&self, state: &ProcessState) -> Duration {
        match state.finished_at {
            Some(finished_at) => finished_at.saturating_duration_since(self.started_at),
            None => self.started_at.elapsed(),
        }
    }

    pub(super) fn summary(&self) -> ProcessSummary {
        let state = self.state.lock();
        let output = self.output.lock();
        let output_file_truncated = output.file_truncated;
        ProcessSummary {
            task_id: self.id.clone(),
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
            cancelled_early: false,
            output_file_truncated,
            stopped_by_user: state.stopped_by_user,
            is_daemon: self.is_daemon,
            notification_timeout: self.notification_timeout,
            waiting_for_input: state.waiting_for_input.clone(),
        }
    }

    fn quiet_for(&self, state: &ProcessState, output: &ProcessOutput) -> Duration {
        match state.finished_at {
            Some(finished_at) => finished_at.saturating_duration_since(output.last_activity),
            None => output.last_activity.elapsed(),
        }
    }

    pub(super) fn snapshot(&self) -> ProcessSnapshot {
        let state = self.state.lock();
        let output = self.output.lock();
        let quiet_for = self.quiet_for(&state, &output);
        ProcessSnapshot {
            task_id: self.id.clone(),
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

impl TimerTask {
    fn elapsed(&self, state: &TimerState) -> Duration {
        match state.finished_at {
            Some(finished_at) => finished_at.saturating_duration_since(self.started_at),
            None => self.started_at.elapsed().min(self.duration),
        }
    }

    fn summary(&self) -> ProcessSummary {
        let state = self.state.lock();
        let elapsed = self.elapsed(&state);
        ProcessSummary {
            task_id: self.id.clone(),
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
            timer_duration: Some(self.duration),
            timer_condition: Some(self.condition.as_str().to_string()),
            timer_prompt: Some(self.prompt.clone()),
            cancelled_early: state.cancelled_early,
            output_file_truncated: false,
            stopped_by_user: state.stopped_by_user,
            is_daemon: false,
            notification_timeout: None,
            waiting_for_input: None,
        }
    }

    fn snapshot(&self) -> ProcessSnapshot {
        let state = self.state.lock();
        let elapsed = self.elapsed(&state);
        let remaining = self.duration.saturating_sub(elapsed);
        let output = format!(
            "Prompt: {}\nCancel on: {}\nRemaining: {}s",
            self.prompt,
            self.condition,
            remaining.as_secs()
        );
        let total_lines = output.lines().count();
        ProcessSnapshot {
            task_id: self.id.clone(),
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
            timer_duration: Some(self.duration),
            timer_condition: Some(self.condition.as_str().to_string()),
            timer_prompt: Some(self.prompt.clone()),
            cancelled_early: state.cancelled_early,
            quiet_for: Duration::ZERO,
            stall_wakes: 0,
            stopped_by_user: state.stopped_by_user,
            is_daemon: false,
            notification_timeout: None,
            waiting_for_input: None,
        }
    }
}

fn cancel_matching_timers(inner: &ProcessManagerInner, finished_task_id: &str) {
    let timers = inner.timers.read();
    for timer in timers.values() {
        let matches = match &timer.condition {
            TimerCondition::Never => false,
            TimerCondition::Any => true,
            TimerCondition::TaskId(id) => id == finished_task_id,
        };
        if !matches {
            continue;
        }
        let mut state = timer.state.lock();
        if state.status.is_terminal() {
            continue;
        }
        state.status = ProcessStatus::Killed;
        state.finished_at = Some(Instant::now());
        state.cancelled_early = true;
        state.notification_claimed = true;
        timer.cancel.cancel();
    }
}
