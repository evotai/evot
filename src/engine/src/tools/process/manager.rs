//! Session-scoped coordinator for background shell commands, one-shot timers,
//! and session-scoped recurring crons.
//!
//! Delegates shell execution (`shell_runner`), timer/cron scheduling
//! (`schedule_runner` + `cron`), pub/sub & RAII leasing (`message_bus`),
//! interactive prompt detection (`input_prompt`), output buffering
//! (`output_buffer`), and idle monitoring (`idle_nudger`) to focused modules.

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
use tokio::sync::Notify;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use super::cron::format_cron_jitter_key;
use super::cron::CronSchedule;
use super::idle_nudger::default_idle_nudge_duration;
use super::idle_nudger::spawn_idle_nudge;
use super::idle_nudger::DEFAULT_INPUT_PROMPT_QUIET;
use super::message_bus::DeliveryPolicy;
use super::message_bus::MessagePersister;
use super::message_bus::NotificationLease;
use super::message_bus::NotificationPriority;
use super::message_bus::PersistedMessage;
use super::message_bus::PublishMessage;
use super::message_bus::SessionMessageBus;
use super::notifications::format_cron_triggered_now;
use super::notifications::format_remaining_tasks_block;
use super::notifications::format_timer_triggered_now;
use super::notifications::notification_command;
use super::notifications::notification_text;
use super::output_buffer::remove_output_file;
use super::output_buffer::ProcessOutput;
use super::schedule_runner::build_cron_label;
use super::schedule_runner::build_timer_label;
use super::schedule_runner::spawn_schedule_runner;
use super::schedule_runner::ScheduleConfig;
use super::schedule_runner::ScheduleState;
use super::schedule_runner::ScheduleTask;
use super::shell_runner::spawn_shell_runner;
use super::shell_runner::ProcessState;
use super::shell_runner::ProcessTask;
use super::shell_runner::ShellRunConfig;
use super::spawn::kill_process_group;
use super::spawn::SpawnedChild;
use super::task_id::format_local_task_id;
use super::task_id::parse_local_task_id;
use super::task_id::validate_session_scope;
use super::types::now_epoch_ms;
use super::types::BackgroundReason;
use super::types::EarlyCancelReason;
use super::types::PersistedSchedule;
use super::types::ProcessSnapshot;
use super::types::ProcessStatus;
use super::types::ProcessSummary;
use super::types::StartProcess;
use super::types::StartSchedule;
use super::types::StartScheduleOutcome;
use super::types::TaskKind;
use super::types::TaskOrigin;
use super::types::TimerCondition;
use crate::types::ToolError;

const MAX_RUNNING_TASKS: usize = 32;
const MAX_RUNNING_SCHEDULES: usize = 16;
const MAX_GLOBAL_RUNNING_TASKS: usize = 128;
const MAX_TRACKED_TASKS: usize = 96;
const MAX_RETAINED_TERMINAL_TASKS: usize = 64;
const MAX_RETAINED_TERMINAL_SCHEDULES: usize = 32;
const MAX_TOMBSTONES: usize = 256;

static GLOBAL_PROCESS_PERMITS: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_GLOBAL_RUNNING_TASKS)));

/// Callback invoked whenever active session schedules change so the app layer
/// can persist them durably to session storage.
pub type SchedulePersister = Arc<dyn Fn(Vec<PersistedSchedule>) + Send + Sync>;

#[derive(Clone)]
pub struct ProcessManager {
    inner: Arc<ProcessManagerInner>,
}

pub(super) struct ProcessManagerInner {
    session_id: Option<String>,
    step_floor: AtomicU64,
    blocking_waiters: AtomicUsize,
    wait_release_generation: AtomicU64,
    pub(super) bus: Arc<SessionMessageBus>,
    pub(super) tasks: RwLock<HashMap<String, Arc<ProcessTask>>>,
    pub(super) schedules: RwLock<HashMap<String, Arc<ScheduleTask>>>,
    pub(super) external_senders: RwLock<HashMap<String, String>>,
    finished_external_senders: Mutex<VecDeque<String>>,
    tombstones: Mutex<VecDeque<ProcessTombstone>>,
    schedule_persister: RwLock<Option<SchedulePersister>>,
    pub(super) idle_nudge_duration: Mutex<Option<Duration>>,
    pub(super) idle_nudge_cancel: Mutex<Option<CancellationToken>>,
    pub(super) input_prompt_quiet: Mutex<Duration>,
    lifecycle: Mutex<()>,
    pub(super) closed: Arc<AtomicBool>,
}

#[derive(Clone)]
struct ProcessTombstone {
    task_id: String,
    step_index: Option<u64>,
    command: String,
    status: ProcessStatus,
    exit_code: Option<i32>,
    output_path: PathBuf,
    output_retained: bool,
}

#[derive(Debug, Clone)]
enum ResolvedTimerCondition {
    Active(TimerCondition),
    AlreadyFinished(String),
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

impl Default for ProcessManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessManager {
    pub fn new() -> Self {
        Self::with_session(None)
    }

    pub fn for_session(session_id: impl Into<String>) -> Self {
        Self::with_session(Some(session_id.into()))
    }

    fn with_session(session_id: Option<String>) -> Self {
        Self {
            inner: Arc::new(ProcessManagerInner {
                session_id,
                step_floor: AtomicU64::new(0),
                blocking_waiters: AtomicUsize::new(0),
                wait_release_generation: AtomicU64::new(0),
                bus: SessionMessageBus::new(),
                tasks: RwLock::new(HashMap::new()),
                schedules: RwLock::new(HashMap::new()),
                external_senders: RwLock::new(HashMap::new()),
                finished_external_senders: Mutex::new(VecDeque::new()),
                tombstones: Mutex::new(VecDeque::new()),
                schedule_persister: RwLock::new(None),
                idle_nudge_duration: Mutex::new(default_idle_nudge_duration()),
                idle_nudge_cancel: Mutex::new(None),
                input_prompt_quiet: Mutex::new(DEFAULT_INPUT_PROMPT_QUIET),
                lifecycle: Mutex::new(()),
                closed: Arc::new(AtomicBool::new(false)),
            }),
        }
    }

    pub fn set_schedule_persister(&self, persister: SchedulePersister) {
        *self.inner.schedule_persister.write() = Some(persister);
    }

    pub fn set_message_persister(&self, persister: MessagePersister) {
        self.inner.bus.set_persister(persister);
    }

    pub fn pending_persisted_messages(&self) -> Vec<PersistedMessage> {
        self.inner.bus.snapshot_persisted()
    }

    pub fn restore_pending_messages(&self, items: Vec<PersistedMessage>) -> usize {
        self.inner.bus.restore(items)
    }

    /// Register an external active async sender (e.g. a spawned subagent) so
    /// `has_running_agent_tasks`, `schedule(cancel_on=...)`, and compaction
    /// snapshots stay aware of it.
    pub fn register_external_sender(
        &self,
        sender_id: impl Into<String>,
        description: impl Into<String>,
    ) {
        let sender_id = sender_id.into();
        self.inner
            .finished_external_senders
            .lock()
            .retain(|id| id != &sender_id);
        self.inner
            .external_senders
            .write()
            .insert(sender_id, description.into());
    }

    pub fn unregister_external_sender(&self, sender_id: &str) {
        if self
            .inner
            .external_senders
            .write()
            .remove(sender_id)
            .is_some()
        {
            const MAX_EXTERNAL_TOMBSTONES: usize = 128;
            let mut finished = self.inner.finished_external_senders.lock();
            finished.retain(|id| id != sender_id);
            if finished.len() >= MAX_EXTERNAL_TOMBSTONES {
                finished.pop_front();
            }
            finished.push_back(sender_id.to_string());
        }
    }

    /// Publish an external async completion/report (e.g. from a spawned
    /// subagent) onto the unified session message bus, waking the parent
    /// session and triggering any matching `schedule(cancel_on=...)` timers.
    pub fn publish_external_notification(
        &self,
        sender_id: impl Into<String>,
        text: String,
        wakes_agent: bool,
        triggers_early_cancel: bool,
    ) {
        self.inner.bus.publish(PublishMessage {
            sender_id: sender_id.into(),
            text,
            wakes_agent,
            delivery: DeliveryPolicy::NextInvocation,
            priority: NotificationPriority::Normal,
            marks_sender_claimed: false,
            triggers_early_cancel,
        });
    }

    pub fn session_id(&self) -> Option<&str> {
        self.inner.session_id.as_deref()
    }

    pub fn step_floor(&self) -> u64 {
        self.inner.step_floor.load(Ordering::Acquire)
    }

    pub fn sync_step_floor(&self, step: u64) {
        self.inner.step_floor.fetch_max(step, Ordering::AcqRel);
    }

    fn sync_persisted_schedules(inner: &ProcessManagerInner) {
        if inner.closed.load(Ordering::Acquire) {
            return;
        }
        let Some(persister) = inner.schedule_persister.read().clone() else {
            return;
        };
        let mut active: Vec<PersistedSchedule> = inner
            .schedules
            .read()
            .values()
            .filter_map(|schedule| schedule.to_persisted())
            .collect();
        active.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });
        persister(active);
    }

    pub fn active_persisted_schedules(&self) -> Vec<PersistedSchedule> {
        let mut active: Vec<PersistedSchedule> = self
            .inner
            .schedules
            .read()
            .values()
            .filter_map(|schedule| schedule.to_persisted())
            .collect();
        active.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });
        active
    }

    fn is_id_taken(&self, id: &str) -> bool {
        self.inner.tasks.read().contains_key(id)
            || self.inner.schedules.read().contains_key(id)
            || self
                .inner
                .tombstones
                .lock()
                .iter()
                .any(|entry| entry.task_id == id)
    }

    /// Allocate a step-linked short task ID (`task-<step>`). Caller must hold
    /// `self.inner.lifecycle`.
    fn allocate_task_id(&self, requested_step: Option<u64>) -> (String, u64) {
        if let Some(step) = requested_step.filter(|step| *step > 0) {
            let candidate = format_local_task_id(step);
            if !self.is_id_taken(&candidate) {
                self.inner.step_floor.fetch_max(step, Ordering::AcqRel);
                return (candidate, step);
            }
        }
        let mut step = self
            .inner
            .step_floor
            .load(Ordering::Acquire)
            .max(requested_step.unwrap_or(0))
            .saturating_add(1);
        loop {
            let candidate = format_local_task_id(step);
            if !self.is_id_taken(&candidate) {
                self.inner.step_floor.fetch_max(step, Ordering::AcqRel);
                return (candidate, step);
            }
            step = step.saturating_add(1);
        }
    }

    /// Resolve a task ID (short `task-<step>`, qualified `<session>/task-<step>`,
    /// or unique legacy UUID prefix) to a live or retained task/schedule ID.
    /// Rejects foreign sessions and never prefix-matches `task-<step>`.
    pub fn resolve_existing_id(&self, raw: &str) -> Result<Option<String>, ToolError> {
        let local = validate_session_scope(raw, self.inner.session_id.as_deref())
            .map_err(ToolError::Failed)?;
        if self.inner.tasks.read().contains_key(local)
            || self.inner.schedules.read().contains_key(local)
        {
            return Ok(Some(local.to_string()));
        }
        if parse_local_task_id(local).is_some() {
            return Ok(None);
        }
        let mut matches: Vec<String> = self
            .inner
            .tasks
            .read()
            .keys()
            .filter(|id| id.starts_with(local))
            .cloned()
            .collect();
        matches.extend(
            self.inner
                .schedules
                .read()
                .keys()
                .filter(|id| id.starts_with(local))
                .cloned(),
        );
        match matches.as_slice() {
            [] => Ok(None),
            [single] => Ok(Some(single.clone())),
            _ => Err(ToolError::Failed(format!(
                "Task ID prefix is ambiguous: {raw}"
            ))),
        }
    }

    pub fn resolve_known_id(&self, raw: &str) -> Result<String, ToolError> {
        match self.resolve_existing_id(raw)? {
            Some(id) => Ok(id),
            None => Err(ToolError::Failed(self.missing_task_message(raw))),
        }
    }

    pub async fn start(&self, request: StartProcess) -> Result<String, ToolError> {
        // User-launched !commands can receive input through the terminal panel.
        let interactive = request.origin == TaskOrigin::User;
        self.start_with_input(request, interactive).await
    }

    pub(crate) async fn start_with_input(
        &self,
        mut request: StartProcess,
        interactive: bool,
    ) -> Result<String, ToolError> {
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
                 Use manage_task(action=\"kill\") on tasks you no longer need before starting more."
            )));
        }
        if tasks.len() >= MAX_TRACKED_TASKS {
            return Err(ToolError::Failed(format!(
                "Too many retained background tasks (limit: {MAX_TRACKED_TASKS}). Inspect completed task output before starting more commands."
            )));
        }
        drop(tasks);

        let global_permit = GLOBAL_PROCESS_PERMITS
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                ToolError::Failed(format!(
                    "Too many running processes across sessions (limit: {MAX_GLOBAL_RUNNING_TASKS}). \
                     Other sessions hold some of these; stop tasks this session no longer needs."
                ))
            })?;
        let (task_id, allocated_step) = self.allocate_task_id(request.step_index);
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

        // An open pipe makes pathless `rg` read stdin instead of searching cwd.
        // Even a pipe closed immediately can change that choice; use /dev/null.
        request.command.stdin(if interactive {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        });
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
        let pgid = child.pgid();
        let notification_timeout = (!request.is_daemon)
            .then_some(request.notification_timeout)
            .flatten()
            .filter(|d| !d.is_zero());

        let task = Arc::new(ProcessTask {
            id: task_id.clone(),
            step_index: Some(allocated_step),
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
            backgrounded_notify: Arc::new(tokio::sync::Notify::new()),
        });
        self.inner
            .tasks
            .write()
            .insert(task_id.clone(), Arc::clone(&task));

        let prompt_quiet = if interactive {
            *self.inner.input_prompt_quiet.lock()
        } else {
            Duration::ZERO
        };
        spawn_shell_runner(
            task,
            child,
            Arc::clone(&self.inner.bus),
            Arc::clone(&self.inner.closed),
            ShellRunConfig {
                timeout: request.timeout,
                background_on_timeout: request.background_on_timeout,
                prompt_quiet,
            },
        );
        Ok(task_id)
    }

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
                step_index: None,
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

    pub async fn send_input(
        &self,
        task_id: &str,
        input: &str,
        close_stdin: bool,
    ) -> Result<ProcessSummary, ToolError> {
        let resolved = self.resolve_known_id(task_id)?;
        if let Some(schedule) = self.inner.schedules.read().get(&resolved) {
            return Err(ToolError::Failed(format!(
                "Task {resolved} is a scheduled {} and does not accept stdin input.",
                schedule.kind().as_str()
            )));
        }
        let task = self
            .inner
            .tasks
            .read()
            .get(&resolved)
            .cloned()
            .ok_or_else(|| ToolError::Failed(self.missing_task_message(task_id)))?;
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
        task.state.lock().waiting_for_input = None;
        self.inner.bus.retain(|msg| {
            msg.sender_id != task.id
                || msg.leased
                || msg.marks_sender_claimed
                || !msg.text.contains("<status>waiting_for_input</status>")
        });
        self.inner.bus.notify_waiters();
        Ok(task.summary())
    }

    /// Start a one-shot Timer or session-scoped recurring Cron, returning
    /// `task_id` or failing if cancelled early. Tool callers should prefer
    /// [`Self::start_schedule_with_outcome`] so pre-satisfied `cancel_on`
    /// timers short-circuit cleanly without failing the tool step.
    pub fn start_schedule(&self, request: StartSchedule) -> Result<String, ToolError> {
        match self.start_schedule_with_outcome(request)? {
            StartScheduleOutcome::Scheduled { task_id } => Ok(task_id),
            StartScheduleOutcome::CancelledEarly { reason } => {
                Err(ToolError::Failed(reason.format_message()))
            }
        }
    }

    /// Start a one-shot Timer or session-scoped recurring Cron with full agy
    /// 4-guard early-cancellation semantics (`isFinishedTask`,
    /// `checkTimerCondition`, `checkOverlappingTimers`, `pendingCancellation`).
    pub fn start_schedule_with_outcome(
        &self,
        request: StartSchedule,
    ) -> Result<StartScheduleOutcome, ToolError> {
        let _lifecycle = self.inner.lifecycle.lock();
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(ToolError::Failed(
                "Background process manager is closed for this session".into(),
            ));
        }
        self.prune_claimed_terminal_schedules();

        let active_schedules: Vec<Arc<ScheduleTask>> = self
            .inner
            .schedules
            .read()
            .values()
            .filter(|s| !s.state.lock().status.is_terminal())
            .cloned()
            .collect();
        if active_schedules.len() >= MAX_RUNNING_SCHEDULES {
            return Err(ToolError::Failed(format!(
                "Too many active schedules (limit: {MAX_RUNNING_SCHEDULES}). Cancel an existing schedule with manage_task(action=\"kill\") first."
            )));
        }

        let (task_id, task) = match request {
            StartSchedule::Timer {
                duration,
                prompt,
                condition,
                step_index,
            } => {
                let prompt = prompt.trim().to_string();
                if prompt.is_empty() {
                    return Err(ToolError::InvalidArgs(
                        "schedule prompt must not be empty".into(),
                    ));
                }
                if duration.is_zero() {
                    return Err(ToolError::InvalidArgs(
                        "duration_seconds must be at least 1 second".into(),
                    ));
                }
                let condition = match self.resolve_timer_condition(condition)? {
                    ResolvedTimerCondition::Active(cond) => cond,
                    ResolvedTimerCondition::AlreadyFinished(task_id) => {
                        return Ok(StartScheduleOutcome::CancelledEarly {
                            reason: EarlyCancelReason::TaskAlreadyFinished { task_id },
                        });
                    }
                };
                self.check_overlapping_timers(&active_schedules, &condition)?;
                if let Some(sender_id) = self.inner.bus.pending_cancellation_sender(&condition) {
                    return Ok(StartScheduleOutcome::CancelledEarly {
                        reason: EarlyCancelReason::UndeliveredMessage { sender_id },
                    });
                }

                let (task_id, allocated_step) = self.allocate_task_id(step_index);
                let started_at_ms = now_epoch_ms();
                let fires_at_ms = started_at_ms.saturating_add(duration.as_millis() as u64);
                let task = Arc::new(ScheduleTask {
                    id: task_id.clone(),
                    step_index: Some(allocated_step),
                    label: build_timer_label(duration),
                    prompt,
                    config: ScheduleConfig::Timer {
                        duration,
                        condition,
                    },
                    is_daemon: false,
                    started_at: Instant::now(),
                    started_at_ms,
                    state: Mutex::new(ScheduleState {
                        status: ProcessStatus::RunningBackground(BackgroundReason::Explicit),
                        notification_claimed: false,
                        stopped_by_user: false,
                        cancelled_early: false,
                        finished_at: None,
                        next_fire_at_ms: Some(fires_at_ms),
                        last_scheduled_slot_ms: None,
                        iterations_completed: 0,
                    }),
                    cancel: CancellationToken::new(),
                });
                (task_id, task)
            }
            StartSchedule::Cron {
                expression,
                prompt,
                max_iterations,
                is_daemon,
                exact_timing,
                step_index,
            } => {
                let prompt = prompt.trim().to_string();
                if prompt.is_empty() {
                    return Err(ToolError::InvalidArgs(
                        "schedule prompt must not be empty".into(),
                    ));
                }
                if max_iterations == Some(0) {
                    return Err(ToolError::InvalidArgs(
                        "max_iterations must be at least 1".into(),
                    ));
                }
                let cron = CronSchedule::parse(&expression).map_err(ToolError::InvalidArgs)?;
                let (task_id, allocated_step) = self.allocate_task_id(step_index);
                let started_at_ms = now_epoch_ms();
                let jitter_key = format_cron_jitter_key(
                    self.inner.session_id.as_deref(),
                    Some(allocated_step),
                    cron.expression(),
                    &prompt,
                );
                let (slot_ms, next_fire_at_ms) = cron
                    .next_slot_and_fire_epoch_ms(started_at_ms, None, &jitter_key, exact_timing)
                    .ok_or_else(|| {
                        ToolError::InvalidArgs(format!(
                            "cron expression {expression:?} has no upcoming fire time"
                        ))
                    })?;
                let task = Arc::new(ScheduleTask {
                    id: task_id.clone(),
                    step_index: Some(allocated_step),
                    label: build_cron_label(cron.expression()),
                    prompt,
                    config: ScheduleConfig::Cron {
                        schedule: cron,
                        jitter_key,
                        max_iterations,
                        exact_timing,
                    },
                    is_daemon,
                    started_at: Instant::now(),
                    started_at_ms,
                    state: Mutex::new(ScheduleState {
                        status: ProcessStatus::RunningBackground(BackgroundReason::Explicit),
                        notification_claimed: false,
                        stopped_by_user: false,
                        cancelled_early: false,
                        finished_at: None,
                        next_fire_at_ms: Some(next_fire_at_ms),
                        last_scheduled_slot_ms: Some(slot_ms),
                        iterations_completed: 0,
                    }),
                    cancel: CancellationToken::new(),
                });
                (task_id, task)
            }
        };

        self.inner
            .schedules
            .write()
            .insert(task_id.clone(), Arc::clone(&task));
        Self::sync_persisted_schedules(&self.inner);

        let weak_inner = Arc::downgrade(&self.inner);
        let sync_cb: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(inner) = weak_inner.upgrade() {
                Self::sync_persisted_schedules(&inner);
            }
        });
        spawn_schedule_runner(
            task,
            Arc::clone(&self.inner.bus),
            Arc::clone(&self.inner.closed),
            sync_cb,
        );
        Ok(StartScheduleOutcome::Scheduled { task_id })
    }

    /// Restore previously persisted active schedules when a session is resumed
    /// after restart (matching agy's `ScheduleTool.Continue`).
    pub fn restore_schedules(&self, persisted: Vec<PersistedSchedule>) -> usize {
        let _lifecycle = self.inner.lifecycle.lock();
        if self.inner.closed.load(Ordering::Acquire) || persisted.is_empty() {
            return 0;
        }
        let mut restored = 0usize;
        let now = now_epoch_ms();
        for item in persisted {
            if self.is_id_taken(&item.task_id) {
                continue;
            }
            if let Some(step) = item
                .step_index
                .or_else(|| parse_local_task_id(&item.task_id))
            {
                self.inner.step_floor.fetch_max(step, Ordering::AcqRel);
            }
            let task = match item.kind {
                TaskKind::Timer => {
                    let condition = TimerCondition::parse(item.cancel_on.as_deref());
                    // A timer bound to a specific task that died with the old
                    // process cannot be satisfied; drop it cleanly on restore.
                    if let TimerCondition::TaskId(ref target) = condition {
                        if !self.inner.tasks.read().contains_key(target) {
                            continue;
                        }
                    }
                    let duration =
                        Duration::from_millis(item.duration_ms.unwrap_or(1000).max(1000));
                    let fires_at_ms = item.fires_at_ms.unwrap_or_else(|| {
                        item.started_at_ms
                            .saturating_add(duration.as_millis() as u64)
                    });
                    Arc::new(ScheduleTask {
                        id: item.task_id.clone(),
                        step_index: item.step_index,
                        label: build_timer_label(duration),
                        prompt: item.prompt,
                        config: ScheduleConfig::Timer {
                            duration,
                            condition,
                        },
                        is_daemon: false,
                        started_at: Instant::now(),
                        started_at_ms: item.started_at_ms,
                        state: Mutex::new(ScheduleState {
                            status: ProcessStatus::RunningBackground(BackgroundReason::Explicit),
                            notification_claimed: false,
                            stopped_by_user: false,
                            cancelled_early: false,
                            finished_at: None,
                            next_fire_at_ms: Some(fires_at_ms),
                            last_scheduled_slot_ms: None,
                            iterations_completed: 0,
                        }),
                        cancel: CancellationToken::new(),
                    })
                }
                TaskKind::Cron => {
                    let Some(expr) = item.cron_expression.as_deref() else {
                        continue;
                    };
                    let Ok(cron) = CronSchedule::parse(expr) else {
                        continue;
                    };
                    if item
                        .max_iterations
                        .is_some_and(|max| item.iterations_completed >= max)
                    {
                        continue;
                    }
                    let resolved_step = item
                        .step_index
                        .or_else(|| parse_local_task_id(&item.task_id));
                    let jitter_key = format_cron_jitter_key(
                        self.inner.session_id.as_deref(),
                        resolved_step,
                        cron.expression(),
                        &item.prompt,
                    );
                    let (last_slot_ms, next_fire_at_ms) = match item.fires_at_ms {
                        Some(at) if at > now => (item.last_scheduled_slot_ms, Some(at)),
                        _ => cron
                            .next_slot_and_fire_epoch_ms(
                                now,
                                item.last_scheduled_slot_ms,
                                &jitter_key,
                                item.exact_timing,
                            )
                            .map_or((None, None), |(slot, fire)| (Some(slot), Some(fire))),
                    };
                    let Some(next_fire_at_ms) = next_fire_at_ms else {
                        continue;
                    };
                    Arc::new(ScheduleTask {
                        id: item.task_id.clone(),
                        step_index: resolved_step,
                        label: build_cron_label(cron.expression()),
                        prompt: item.prompt,
                        config: ScheduleConfig::Cron {
                            schedule: cron,
                            jitter_key,
                            max_iterations: item.max_iterations,
                            exact_timing: item.exact_timing,
                        },
                        is_daemon: item.is_daemon,
                        started_at: Instant::now(),
                        started_at_ms: item.started_at_ms,
                        state: Mutex::new(ScheduleState {
                            status: ProcessStatus::RunningBackground(BackgroundReason::Explicit),
                            notification_claimed: false,
                            stopped_by_user: false,
                            cancelled_early: false,
                            finished_at: None,
                            next_fire_at_ms: Some(next_fire_at_ms),
                            last_scheduled_slot_ms: last_slot_ms,
                            iterations_completed: item.iterations_completed,
                        }),
                        cancel: CancellationToken::new(),
                    })
                }
                TaskKind::Shell => continue,
            };

            self.inner
                .schedules
                .write()
                .insert(task.id.clone(), Arc::clone(&task));
            let weak_inner = Arc::downgrade(&self.inner);
            let sync_cb: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                if let Some(inner) = weak_inner.upgrade() {
                    Self::sync_persisted_schedules(&inner);
                }
            });
            spawn_schedule_runner(
                task,
                Arc::clone(&self.inner.bus),
                Arc::clone(&self.inner.closed),
                sync_cb,
            );
            restored += 1;
        }
        Self::sync_persisted_schedules(&self.inner);
        restored
    }

    fn resolve_timer_condition(
        &self,
        condition: TimerCondition,
    ) -> Result<ResolvedTimerCondition, ToolError> {
        match condition {
            TimerCondition::Never => Ok(ResolvedTimerCondition::Active(TimerCondition::Never)),
            TimerCondition::Any => Ok(ResolvedTimerCondition::Active(TimerCondition::Any)),
            TimerCondition::TaskId(raw_id) => {
                let local = validate_session_scope(&raw_id, self.inner.session_id.as_deref())
                    .map_err(ToolError::Failed)?;
                if self.inner.external_senders.read().contains_key(local) {
                    return Ok(ResolvedTimerCondition::Active(TimerCondition::TaskId(
                        local.to_string(),
                    )));
                }
                if self
                    .inner
                    .finished_external_senders
                    .lock()
                    .iter()
                    .any(|id| id == local)
                {
                    return Ok(ResolvedTimerCondition::AlreadyFinished(local.to_string()));
                }
                let tasks = self.inner.tasks.read();
                let resolved_task = if let Some(exact) = tasks.get(local) {
                    Some(Arc::clone(exact))
                } else if parse_local_task_id(local).is_some() {
                    None
                } else {
                    let matches = tasks
                        .values()
                        .filter(|task| task.id.starts_with(local))
                        .cloned()
                        .collect::<Vec<_>>();
                    match matches.as_slice() {
                        [] => None,
                        [single] => Some(Arc::clone(single)),
                        _ => {
                            return Err(ToolError::Failed(format!(
                                "Task ID prefix is ambiguous for cancel_on: {raw_id}"
                            )));
                        }
                    }
                };
                let Some(task) = resolved_task else {
                    // Check tombstone so an already-finished task short-circuits
                    // with agy's clean `cancelled_early` outcome instead of erroring.
                    if self.reaped_summary(local).is_some() {
                        return Ok(ResolvedTimerCondition::AlreadyFinished(local.to_string()));
                    }
                    return Err(ToolError::Failed(format!(
                        "invalid cancel_on {raw_id:?}: must be \"never\", \"any\", or the sender ID of a running background task or a subagent of this conversation"
                    )));
                };
                if task.state.lock().status.is_terminal() {
                    return Ok(ResolvedTimerCondition::AlreadyFinished(task.id.clone()));
                }
                Ok(ResolvedTimerCondition::Active(TimerCondition::TaskId(
                    task.id.clone(),
                )))
            }
        }
    }

    fn check_overlapping_timers(
        &self,
        active: &[Arc<ScheduleTask>],
        condition: &TimerCondition,
    ) -> Result<(), ToolError> {
        if matches!(condition, TimerCondition::Never) {
            return Ok(());
        }
        for existing in active {
            let Some(existing_cond) = existing.condition() else {
                continue;
            };
            let conflict = match (existing_cond, condition) {
                (TimerCondition::Any, TimerCondition::Any | TimerCondition::TaskId(_)) => true,
                (TimerCondition::TaskId(_), TimerCondition::Any) => true,
                (TimerCondition::TaskId(a), TimerCondition::TaskId(b)) if a == b => true,
                _ => false,
            };
            if conflict {
                return Err(ToolError::Failed(format!(
                    "An active timer ({}, cancel_on={}) already covers cancel_on={}. Rely on the existing timer or cancel it with manage_task(action=\"kill\") first.",
                    existing.id, existing_cond, condition
                )));
            }
        }
        Ok(())
    }

    pub fn set_idle_nudge_duration(&self, duration: Option<Duration>) {
        *self.inner.idle_nudge_duration.lock() = duration.filter(|d| !d.is_zero());
    }

    pub fn set_input_prompt_quiet_duration(&self, duration: Duration) {
        *self.inner.input_prompt_quiet.lock() = duration;
    }

    pub fn stop_idle_nudge(&self) {
        if let Some(cancel) = self.inner.idle_nudge_cancel.lock().take() {
            cancel.cancel();
        }
    }

    pub fn maybe_start_idle_nudge(&self) {
        spawn_idle_nudge(&self.inner);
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
        task.backgrounded_notify.notify_one();
        self.inner.bus.notify_waiters();
        true
    }

    pub fn background_all_foreground(&self, reason: BackgroundReason) -> Vec<String> {
        let tasks: Vec<Arc<ProcessTask>> = self.inner.tasks.read().values().cloned().collect();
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
                task.backgrounded_notify.notify_one();
                moved.push(task.id.clone());
            }
        }
        if !moved.is_empty() {
            self.inner.bus.notify_waiters();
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
            self.inner.bus.notify_waiters();
        }
        waiting
    }

    pub(crate) fn wake_notify(&self) -> Arc<Notify> {
        self.inner.bus.wake_notify()
    }

    pub(crate) fn mid_turn_wake_seq(&self) -> u64 {
        self.inner.bus.mid_turn_wake_seq()
    }

    pub(crate) fn has_other_mid_turn_wake_notification(&self, excluded_task_id: &str) -> bool {
        self.inner.bus.has_other_mid_turn_wake(excluded_task_id)
    }

    /// True when at least one non-daemon agent background shell, timer, or
    /// non-daemon session cron is still running.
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
            || !self.inner.external_senders.read().is_empty()
            || self
                .inner
                .schedules
                .read()
                .values()
                .any(|schedule| !schedule.is_daemon && !schedule.state.lock().status.is_terminal())
    }

    /// Like [`Self::has_running_agent_tasks`], but ignores recurring crons:
    /// true only while work that ends on its own (a non-daemon agent shell, a
    /// subagent, or a one-shot timer) still owes the agent a report. A task
    /// turns terminal before its notice is queued, so ended work counts until
    /// that notice is delivered. A user stop never wakes the agent.
    pub fn has_running_finite_agent_tasks(&self) -> bool {
        self.inner.tasks.read().values().any(|task| {
            if task.origin != TaskOrigin::Agent || task.is_daemon {
                return false;
            }
            let state = task.state.lock();
            match state.status {
                ProcessStatus::RunningForeground => false,
                ProcessStatus::RunningBackground(_) => true,
                _ => {
                    state.notify_on_completion
                        && !state.notification_claimed
                        && !state.stopped_by_user
                }
            }
        }) || !self.inner.external_senders.read().is_empty()
            || self.inner.schedules.read().values().any(|schedule| {
                if schedule.is_daemon || !matches!(schedule.config, ScheduleConfig::Timer { .. }) {
                    return false;
                }
                let state = schedule.state.lock();
                !state.status.is_terminal()
                    || (!state.notification_claimed && !state.stopped_by_user)
            })
    }

    /// True if any background task, subagent, or active schedule — including
    /// `is_daemon == true` standing crons — can produce future wake
    /// notifications while the session is idle.
    pub fn has_active_wake_sources(&self) -> bool {
        self.has_running_agent_tasks()
            || self
                .inner
                .schedules
                .read()
                .values()
                .any(|schedule| !schedule.state.lock().status.is_terminal())
    }

    pub async fn wait_for_wake_notification(&self, coalesce: Duration, timeout: Duration) -> bool {
        self.inner.bus.wait_for_wake(coalesce, timeout).await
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
        let id = self.resolve_existing_id(task_id).ok().flatten()?;
        if let Some(task) = self.inner.tasks.read().get(&id) {
            return Some(task.snapshot());
        }
        self.inner
            .schedules
            .read()
            .get(&id)
            .map(|schedule| schedule.snapshot())
    }

    pub(super) fn record_stall_wake(&self, task_id: &str) -> u32 {
        let Some(id) = self.resolve_existing_id(task_id).ok().flatten() else {
            return 0;
        };
        let Some(task) = self.inner.tasks.read().get(&id).cloned() else {
            return 0;
        };
        let mut state = task.state.lock();
        state.stall_wakes = state.stall_wakes.saturating_add(1);
        state.stall_wakes
    }

    pub fn summary(&self, task_id: &str) -> Option<ProcessSummary> {
        let id = self.resolve_existing_id(task_id).ok().flatten()?;
        if let Some(task) = self.inner.tasks.read().get(&id) {
            return Some(task.summary());
        }
        self.inner
            .schedules
            .read()
            .get(&id)
            .map(|schedule| schedule.summary())
    }

    pub fn snapshots(&self) -> Vec<ProcessSnapshot> {
        let mut snapshots: Vec<ProcessSnapshot> = self
            .inner
            .tasks
            .read()
            .values()
            .map(|task| task.snapshot())
            .collect();
        snapshots.extend(
            self.inner
                .schedules
                .read()
                .values()
                .map(|schedule| schedule.snapshot()),
        );
        snapshots.sort_by_key(|snapshot| snapshot.elapsed);
        snapshots
    }

    pub fn summaries(&self) -> Vec<ProcessSummary> {
        let mut summaries: Vec<ProcessSummary> = self
            .inner
            .tasks
            .read()
            .values()
            .map(|task| task.summary())
            .collect();
        summaries.extend(
            self.inner
                .schedules
                .read()
                .values()
                .map(|schedule| schedule.summary()),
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
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub async fn stop(&self, task_id: &str) -> Option<ProcessSnapshot> {
        self.stop_with_origin(task_id, StopOrigin::Model).await
    }

    pub async fn stop_by_user(&self, task_id: &str) -> Option<ProcessSnapshot> {
        self.stop_with_origin(task_id, StopOrigin::User).await
    }

    async fn stop_with_origin(&self, task_id: &str, origin: StopOrigin) -> Option<ProcessSnapshot> {
        let resolved = self.resolve_existing_id(task_id).ok().flatten()?;
        let schedule = self.inner.schedules.read().get(&resolved).cloned();
        if let Some(schedule) = schedule {
            let terminal = {
                let mut state = schedule.state.lock();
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
                return Some(schedule.snapshot());
            }
            schedule.cancel.cancel();
            return self.wait(&resolved, Duration::from_secs(2)).await;
        }
        let task = self.inner.tasks.read().get(&resolved).cloned()?;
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
        self.wait(&resolved, Duration::from_secs(5)).await
    }

    /// Fire an active schedule (timer or cron) immediately on user demand.
    ///
    /// - For a one-shot timer: marks it completed, cancels the pending sleep so
    ///   it will not fire twice, persists state, and publishes a high-priority
    ///   wake notification.
    /// - For a recurring cron: publishes an ad-hoc high-priority wake
    ///   notification without disturbing its regular cron cadence or consuming
    ///   its `max_iterations` budget.
    pub fn trigger_schedule_now(&self, task_id: &str) -> Result<Option<ProcessSummary>, ToolError> {
        if self.inner.closed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let Some(resolved) = self.resolve_existing_id(task_id)? else {
            return Ok(None);
        };
        let Some(schedule) = self.inner.schedules.read().get(&resolved).cloned() else {
            return Ok(None);
        };

        let is_timer = schedule.kind() == TaskKind::Timer;
        {
            let mut state = schedule.state.lock();
            if state.status.is_terminal() {
                return Ok(None);
            }
            if is_timer {
                state.status = ProcessStatus::Completed;
                state.finished_at = Some(Instant::now());
                state.next_fire_at_ms = None;
            }
        }

        if is_timer {
            // Status is already terminal, so the sleeping runner exits quietly
            // without emitting a duplicate notification.
            schedule.cancel.cancel();
            Self::sync_persisted_schedules(&self.inner);
        }

        let text = if is_timer {
            format_timer_triggered_now(&schedule.id, &schedule.label, &schedule.prompt)
        } else {
            format_cron_triggered_now(&schedule.id, &schedule.label, &schedule.prompt)
        };
        self.inner.bus.publish(PublishMessage {
            sender_id: schedule.id.clone(),
            text,
            wakes_agent: true,
            delivery: DeliveryPolicy::NextInvocation,
            priority: NotificationPriority::High,
            marks_sender_claimed: is_timer,
            triggers_early_cancel: false,
        });

        Ok(Some(schedule.summary()))
    }

    pub async fn stop_all_background(&self, timeout: Duration) -> Vec<ProcessSummary> {
        self.stop_idle_nudge();
        let tasks: Vec<Arc<ProcessTask>> = self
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
            .collect();
        let schedules: Vec<Arc<ScheduleTask>> = self
            .inner
            .schedules
            .read()
            .values()
            .filter(|schedule| !schedule.state.lock().status.is_terminal())
            .cloned()
            .collect();
        for task in &tasks {
            let mut state = task.state.lock();
            if state.status.is_terminal() {
                continue;
            }
            state.requested_status = Some(ProcessStatus::Killed);
            state.stopped_by_user = true;
            task.cancel.cancel();
        }
        for schedule in &schedules {
            let mut state = schedule.state.lock();
            if state.status.is_terminal() {
                continue;
            }
            state.stopped_by_user = true;
            schedule.cancel.cancel();
        }

        let started = Instant::now();
        while started.elapsed() < timeout {
            let tasks_done = tasks
                .iter()
                .all(|task| task.state.lock().status.is_terminal());
            let schedules_done = schedules
                .iter()
                .all(|schedule| schedule.state.lock().status.is_terminal());
            if tasks_done && schedules_done {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let mut results: Vec<ProcessSummary> = tasks.iter().map(|t| t.summary()).collect();
        results.extend(schedules.iter().map(|s| s.summary()));
        results
    }

    pub fn kill_all_now(&self) -> usize {
        self.inner.closed.store(true, Ordering::Release);
        self.inner.bus.close();
        self.stop_idle_nudge();
        for schedule in self.inner.schedules.read().values() {
            let mut state = schedule.state.lock();
            if !state.status.is_terminal() {
                state.cancelled_early = true;
                schedule.cancel.cancel();
            }
        }
        let targets: Vec<u32> = self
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
            .collect();
        targets
            .into_iter()
            .filter(|&pgid| kill_process_group(pgid))
            .count()
    }

    pub fn is_idle(&self) -> bool {
        let no_tasks = self.inner.tasks.read().is_empty();
        let no_schedules = self.inner.schedules.read().is_empty();
        no_tasks && no_schedules && self.inner.bus.pending_count() == 0
    }

    pub fn is_reclaimable(&self) -> bool {
        let tasks_reclaimable = self.inner.tasks.read().values().all(|task| {
            let state = task.state.lock();
            state.status.is_terminal() && state.notification_claimed
        });
        let schedules_reclaimable = self.inner.schedules.read().values().all(|schedule| {
            let state = schedule.state.lock();
            state.status.is_terminal() && state.notification_claimed
        });
        tasks_reclaimable && schedules_reclaimable && self.inner.bus.pending_count() == 0
    }

    pub fn cleanup_reclaimable_outputs(&self) {
        let paths: Vec<PathBuf> = self
            .inner
            .tasks
            .read()
            .values()
            .filter_map(|task| {
                let state = task.state.lock();
                (state.status.is_terminal() && state.notification_claimed)
                    .then(|| task.output_path.clone())
            })
            .collect();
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
            step_index: task.step_index,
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
        let local = validate_session_scope(task_id, self.inner.session_id.as_deref()).ok()?;
        let tombstone = self
            .inner
            .tombstones
            .lock()
            .iter()
            .find(|entry| entry.task_id == local)
            .cloned()?;
        let command = tombstone.command.replace(['<', '>'], "");
        let outcome = match tombstone.exit_code {
            Some(code) => format!("{} (exit {code})", tombstone.status.as_str()),
            None => tombstone.status.as_str().to_string(),
        };
        let mut text = format!(
            "Task {} already finished and its record was released.\nCommand: {command}\nOutcome: {outcome}",
            tombstone.task_id,
        );
        if let Some(step) = tombstone.step_index {
            text.push_str(&format!("\nInitiating step: {step}"));
        }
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
        let local = match validate_session_scope(task_id, self.inner.session_id.as_deref()) {
            Ok(local) => local,
            Err(message) => return message,
        };
        if let Some(summary) = self.reaped_summary(local) {
            return summary;
        }
        if let Some(step) = parse_local_task_id(local) {
            let floor = self.inner.step_floor.load(Ordering::Acquire);
            if floor > 0 && step > floor {
                return format!(
                    "Task {local} refers to a non-existent step index {step} (current session step: {floor})."
                );
            }
        }
        format!("No background task found with ID: {local}")
    }

    pub fn forget(&self, task_id: &str) {
        let removed = self.inner.tasks.write().remove(task_id);
        if let Some(task) = removed {
            self.entomb(&task, true);
        }
        let removed_sched = self.inner.schedules.write().remove(task_id).is_some();
        if removed_sched {
            Self::sync_persisted_schedules(&self.inner);
        }
        self.inner.bus.remove_sender(task_id);
    }

    fn prune_claimed_terminal_schedules(&self) {
        let mut schedules = self.inner.schedules.write();
        let terminal_count = schedules
            .values()
            .filter(|s| s.state.lock().status.is_terminal())
            .count();
        let remove_count = terminal_count.saturating_sub(MAX_RETAINED_TERMINAL_SCHEDULES);
        if remove_count == 0 {
            return;
        }
        let mut candidates: Vec<(Instant, String)> = schedules
            .values()
            .filter_map(|s| {
                let state = s.state.lock();
                (state.status.is_terminal() && state.notification_claimed)
                    .then_some((s.started_at, s.id.clone()))
            })
            .collect();
        candidates.sort_by_key(|(started_at, _)| *started_at);
        for (_, id) in candidates.into_iter().take(remove_count) {
            schedules.remove(&id);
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
        let mut candidates: Vec<(Instant, String)> = tasks
            .values()
            .filter_map(|task| {
                let state = task.state.lock();
                (state.status.is_terminal() && state.notification_claimed)
                    .then_some((task.started_at, task.id.clone()))
            })
            .collect();
        candidates.sort_by_key(|(started_at, _)| *started_at);
        let removed: Vec<Arc<ProcessTask>> = candidates
            .into_iter()
            .take(remove_count)
            .filter_map(|(_, task_id)| tasks.remove(&task_id))
            .collect();
        drop(tasks);
        for task in &removed {
            self.entomb(task, false);
            remove_output_file(&task.output_path);
        }
    }

    pub fn claim_notification(&self, task_id: &str) {
        let local =
            validate_session_scope(task_id, self.inner.session_id.as_deref()).unwrap_or(task_id);
        let id = self
            .resolve_existing_id(local)
            .ok()
            .flatten()
            .unwrap_or_else(|| local.to_string());
        if let Some(task) = self.inner.tasks.read().get(&id).cloned() {
            task.state.lock().notification_claimed = true;
        }
        if let Some(schedule) = self.inner.schedules.read().get(&id).cloned() {
            schedule.state.lock().notification_claimed = true;
        }
        self.inner.bus.remove_sender(&id);
    }

    fn running_agent_summaries(&self) -> Vec<ProcessSummary> {
        let mut running: Vec<ProcessSummary> = self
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
            .collect();
        running.extend(self.inner.schedules.read().values().filter_map(|schedule| {
            let summary = schedule.summary();
            (!summary.status.is_terminal()).then_some(summary)
        }));
        running.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });
        running
    }

    fn recent_terminal_agent_summaries(&self, limit: usize) -> Vec<ProcessSummary> {
        let mut terminal: Vec<ProcessSummary> = self
            .inner
            .tasks
            .read()
            .values()
            .filter_map(|task| {
                let summary = task.summary();
                (summary.origin == TaskOrigin::Agent && summary.status.is_terminal())
                    .then_some(summary)
            })
            .collect();
        terminal.extend(self.inner.schedules.read().values().filter_map(|schedule| {
            let summary = schedule.summary();
            summary.status.is_terminal().then_some(summary)
        }));
        terminal.sort_by(|a, b| {
            b.started_at_ms
                .cmp(&a.started_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });
        terminal.truncate(limit);
        terminal
    }

    pub fn format_running_tasks_snapshot(&self) -> Option<String> {
        const MAX_RECENT_TERMINAL_TASKS: usize = 5;
        let running = self.running_agent_summaries();
        let recent_terminal = self.recent_terminal_agent_summaries(MAX_RECENT_TERMINAL_TASKS);
        let active_subagents: Vec<(String, String)> = self
            .inner
            .external_senders
            .read()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if running.is_empty() && recent_terminal.is_empty() && active_subagents.is_empty() {
            return None;
        }
        let now = now_epoch_ms();
        let mut sections = Vec::new();
        if !running.is_empty() {
            let mut out = String::from(
                "# Running Background Tasks\n\n\
                 These background tasks and schedules are still running in this session. \
                 Do not treat them as finished until a completion `<task-notification>` \
                 arrives (or inspect them with `manage_task`).\n\n",
            );
            for summary in &running {
                let entry = match summary.kind {
                    TaskKind::Timer => {
                        let remaining_ms = summary
                            .next_fire_at_ms
                            .map(|at| at.saturating_sub(now))
                            .unwrap_or_else(|| {
                                summary
                                    .timer_duration
                                    .map(|d| d.saturating_sub(summary.elapsed).as_millis() as u64)
                                    .unwrap_or(0)
                            });
                        serde_json::json!({
                            "task_id": summary.task_id,
                            "kind": "timer",
                            "status": summary.status.as_str(),
                            "label": notification_command(&summary.command),
                            "remaining_ms": remaining_ms,
                            "cancel_on": summary.timer_condition.as_deref().unwrap_or("never"),
                            "prompt": summary.timer_prompt.as_deref().map(notification_command).unwrap_or_default(),
                        })
                    }
                    TaskKind::Cron => {
                        let next_in_ms = summary
                            .next_fire_at_ms
                            .map(|at| at.saturating_sub(now))
                            .unwrap_or(0);
                        serde_json::json!({
                            "task_id": summary.task_id,
                            "kind": "cron",
                            "status": summary.status.as_str(),
                            "is_daemon": summary.is_daemon,
                            "cron": summary.cron_expression.as_deref().unwrap_or(""),
                            "next_in_ms": next_in_ms,
                            "iterations": summary.cron_iterations.unwrap_or(0),
                            "max_iterations": summary.cron_max_iterations,
                            "prompt": summary.timer_prompt.as_deref().map(notification_command).unwrap_or_default(),
                        })
                    }
                    TaskKind::Shell => serde_json::json!({
                        "task_id": summary.task_id,
                        "kind": "shell",
                        "status": summary.status.as_str(),
                        "is_daemon": summary.is_daemon,
                        "waiting_for_input": summary.waiting_for_input,
                        "command": notification_command(&summary.command),
                        "description": summary.description.as_deref().map(notification_text),
                        "elapsed_ms": summary.elapsed.as_millis() as u64,
                        "output_path": summary.output_path.display().to_string(),
                    }),
                };
                out.push_str("- ");
                out.push_str(&entry.to_string());
                out.push('\n');
            }
            out.pop();
            sections.push(out);
        }
        if !recent_terminal.is_empty() {
            let mut out = String::from(
                "# Recently Finished Background Tasks\n\n\
                 Recent background tasks that already ended before compaction (inspect their output_path with `read` if needed):\n\n",
            );
            for summary in &recent_terminal {
                let entry = serde_json::json!({
                    "task_id": summary.task_id,
                    "kind": summary.kind.as_str(),
                    "status": summary.status.as_str(),
                    "exit_code": summary.exit_code,
                    "command": notification_command(&summary.command),
                    "description": summary.description.as_deref().map(notification_text),
                    "output_path": (!summary.output_path.as_os_str().is_empty())
                        .then(|| summary.output_path.display().to_string()),
                });
                out.push_str("- ");
                out.push_str(&entry.to_string());
                out.push('\n');
            }
            out.pop();
            sections.push(out);
        }
        if !active_subagents.is_empty() {
            let mut out = String::from(
                "# Running Subagents\n\n\
                 These subagents are running asynchronously and will report back automatically via `<task-notification>`:\n\n",
            );
            for (id, desc) in &active_subagents {
                let entry = serde_json::json!({
                    "subagent_id": id,
                    "status": "running",
                    "description": notification_text(desc),
                });
                out.push_str("- ");
                out.push_str(&entry.to_string());
                out.push('\n');
            }
            out.pop();
            sections.push(out);
        }
        Some(sections.join("\n\n"))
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
        let remaining = format_remaining_tasks_block(&self.running_agent_summaries());
        let weak_inner = Arc::downgrade(&self.inner);
        let on_claimed = Arc::new(move |claimed: &[String]| {
            let Some(inner) = weak_inner.upgrade() else {
                return;
            };
            for id in claimed {
                if let Some(task) = inner.tasks.read().get(id).cloned() {
                    task.state.lock().notification_claimed = true;
                }
                if let Some(schedule) = inner.schedules.read().get(id).cloned() {
                    schedule.state.lock().notification_claimed = true;
                }
            }
        });
        self.inner.bus.lease(mid_turn_only, remaining, on_claimed)
    }

    pub fn pending_notifications(&self) -> usize {
        self.inner.bus.pending_count()
    }

    pub fn pending_wake_notifications(&self) -> usize {
        self.inner.bus.pending_wake_count()
    }

    pub async fn terminate_all_and_wait(&self, timeout: Duration) {
        self.terminate_all();
        let started = Instant::now();
        while started.elapsed() < timeout {
            let tasks_done = self
                .inner
                .tasks
                .read()
                .values()
                .all(|task| task.state.lock().status.is_terminal());
            let schedules_done = self
                .inner
                .schedules
                .read()
                .values()
                .all(|schedule| schedule.state.lock().status.is_terminal());
            if tasks_done && schedules_done {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    pub fn terminate_all(&self) {
        let _lifecycle = self.inner.lifecycle.lock();
        self.inner.closed.store(true, Ordering::Release);
        self.inner.bus.close();
        self.stop_idle_nudge();
        for task in self.inner.tasks.read().values() {
            task.cancel.cancel();
        }
        for schedule in self.inner.schedules.read().values() {
            schedule.cancel.cancel();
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
