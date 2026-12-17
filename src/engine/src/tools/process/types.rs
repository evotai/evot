use std::fmt;
use std::path::PathBuf;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde::Serialize;
use tokio::process::Command;

/// Wall-clock timestamp in Unix epoch milliseconds.
pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskKind {
    #[default]
    Shell,
    Timer,
    Cron,
}

impl TaskKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Shell => "shell",
            Self::Timer => "timer",
            Self::Cron => "cron",
        }
    }

    pub fn is_schedule(&self) -> bool {
        matches!(self, Self::Timer | Self::Cron)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskOrigin {
    #[default]
    Agent,
    User,
}

impl TaskOrigin {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::User => "user",
        }
    }
}

/// Early-cancellation policy for a one-shot scheduled timer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimerCondition {
    /// Always fires after `duration` unless explicitly cancelled.
    #[default]
    Never,
    /// Cancelled silently if any background task message arrives before expiry.
    Any,
    /// Cancelled silently if a message from the specified sender/task arrives first.
    TaskId(String),
}

impl TimerCondition {
    pub fn parse(raw: Option<&str>) -> Self {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::Never;
        };
        if trimmed.eq_ignore_ascii_case("never") {
            Self::Never
        } else if trimmed.eq_ignore_ascii_case("any") {
            Self::Any
        } else {
            Self::TaskId(trimmed.to_string())
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::Never => "never",
            Self::Any => "any",
            Self::TaskId(id) => id.as_str(),
        }
    }

    pub fn matches_sender(&self, sender_id: &str) -> bool {
        match self {
            Self::Never => false,
            Self::Any => true,
            Self::TaskId(target) => target == sender_id,
        }
    }
}

impl fmt::Display for TimerCondition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Human-readable short timer label matching agy (`10m timer`, `30s timer`, `1h 30m timer`).
pub fn format_timer_label(duration: Duration) -> String {
    let total = duration.as_secs().max(1);
    let hours = total / 3600;
    let minutes = (total % 3600) / 60;
    let seconds = total % 60;
    let span = if hours > 0 && minutes > 0 {
        format!("{hours}h {minutes}m")
    } else if hours > 0 {
        format!("{hours}h")
    } else if minutes > 0 && seconds > 0 {
        format!("{minutes}m {seconds}s")
    } else if minutes > 0 {
        format!("{minutes}m")
    } else {
        format!("{seconds}s")
    };
    format!("{span} timer")
}

/// Request to schedule either a one-shot timer or a session-scoped recurring cron.
#[derive(Debug, Clone)]
pub enum StartSchedule {
    Timer {
        duration: Duration,
        prompt: String,
        condition: TimerCondition,
        step_index: Option<u64>,
    },
    Cron {
        expression: String,
        prompt: String,
        max_iterations: Option<u32>,
        is_daemon: bool,
        exact_timing: bool,
        step_index: Option<u64>,
    },
}

/// Outcome of arming a timer or cron via [`super::ProcessManager::start_schedule_with_outcome`].
///
/// Mirrors `agy`'s `ScheduleTool.startTimer`, where pre-satisfied early-cancel
/// conditions (`isFinishedTask` and `pendingCancellation`) short-circuit cleanly
/// with a non-error `cancelled_early` receipt rather than failing the tool call
/// or parking a doomed timer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EarlyCancelReason {
    /// Target task or subagent had already reached a terminal state.
    TaskAlreadyFinished { task_id: String },
    /// An undelivered message satisfying `cancel_on` was already queued on the bus.
    UndeliveredMessage { sender_id: String },
}

impl EarlyCancelReason {
    pub fn format_message(&self) -> String {
        match self {
            Self::TaskAlreadyFinished { task_id } => {
                format!("Wait cancelled (task {task_id} has already finished).")
            }
            Self::UndeliveredMessage { sender_id } => {
                format!("Wait cancelled (agent already has undelivered messages from {sender_id}).")
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartScheduleOutcome {
    Scheduled { task_id: String },
    CancelledEarly { reason: EarlyCancelReason },
}

/// Durable representation of an active session Timer or Cron so the engine can
/// restore pending schedules across restarts and `/resume` (matching agy's
/// `ScheduleTool.Continue`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistedSchedule {
    pub task_id: String,
    pub step_index: Option<u64>,
    pub kind: TaskKind,
    pub prompt: String,
    pub started_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_scheduled_slot_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_on: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron_expression: Option<String>,
    #[serde(default)]
    pub exact_timing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    #[serde(default)]
    pub iterations_completed: u32,
    #[serde(default)]
    pub is_daemon: bool,
}

/// Interval between user-facing progress updates while a task is watched.
pub const PROGRESS_INTERVAL: Duration = Duration::from_secs(3);
/// Interval between partial output updates while a task is watched.
pub const UPDATE_INTERVAL: Duration = Duration::from_secs(2);

/// When a blocking `manage_task(action="wait")` stops trusting a silent task
/// and hands the turn back to the model to inspect or kill it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StallPolicy {
    /// Silence that ends a wait: no output at all for this long.
    pub quiet: Duration,
    /// Total runtime that ends a wait even while output keeps flowing.
    pub hard_cap: Duration,
}

impl StallPolicy {
    pub const DEFAULT: Self = Self {
        quiet: Duration::from_secs(10 * 60),
        hard_cap: Duration::from_secs(30 * 60),
    };

    const MAX_BACKOFF_SHIFT: u32 = 6;

    fn backoff(base: Duration, wakes: u32) -> Duration {
        base.saturating_mul(1u32 << wakes.min(Self::MAX_BACKOFF_SHIFT))
    }

    pub fn quiet_after(self, wakes: u32) -> Duration {
        Self::backoff(self.quiet, wakes)
    }

    pub fn hard_cap_after(self, wakes: u32) -> Duration {
        Self::backoff(self.hard_cap, wakes)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundReason {
    Explicit,
    YieldElapsed,
    /// The `timeout` deadline elapsed. Auto-backgrounds rather than killing.
    TimeoutElapsed,
    UserRequested,
    MessageDelivery,
    /// Another waking background task finished while this command held the foreground turn.
    TaskNotification,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "state", content = "reason")]
pub enum ProcessStatus {
    RunningForeground,
    RunningBackground(BackgroundReason),
    Completed,
    Failed,
    TimedOut,
    Killed,
}

impl ProcessStatus {
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::TimedOut | Self::Killed
        )
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::RunningForeground => "running_foreground",
            Self::RunningBackground(_) => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::TimedOut => "timed_out",
            Self::Killed => "killed",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProcessSnapshot {
    pub task_id: String,
    /// 1-based initiating session step bound to this task (`task-<step>`).
    pub step_index: Option<u64>,
    pub kind: TaskKind,
    pub origin: TaskOrigin,
    pub tool_call_id: String,
    pub command: String,
    /// Purpose captured at launch, retained when a foreground command detaches.
    pub description: Option<String>,
    pub cwd: PathBuf,
    pub output_path: PathBuf,
    pub output: String,
    pub output_file_bytes: usize,
    pub output_file_truncated: bool,
    pub total_lines: usize,
    pub status: ProcessStatus,
    pub exit_code: Option<i32>,
    pub started_at_ms: u64,
    pub elapsed: Duration,
    pub timer_duration: Option<Duration>,
    pub timer_condition: Option<String>,
    pub timer_prompt: Option<String>,
    pub cron_expression: Option<String>,
    pub next_fire_at_ms: Option<u64>,
    pub cron_iterations: Option<u32>,
    pub cron_max_iterations: Option<u32>,
    /// True when a conditional timer was silently cancelled early because a
    /// matching message arrived first.
    pub cancelled_early: bool,
    /// How long the task has produced no output (since start when it never has).
    pub quiet_for: Duration,
    pub stall_wakes: u32,
    pub stopped_by_user: bool,
    pub is_daemon: bool,
    pub notification_timeout: Option<Duration>,
    pub waiting_for_input: Option<String>,
}

pub const SUMMARY_OUTPUT_LINES: usize = 8;
pub const SUMMARY_OUTPUT_BYTES: usize = 800;

/// Listing-only view of a task/timer/cron (omits full captured output).
#[derive(Debug, Clone)]
pub struct ProcessSummary {
    pub task_id: String,
    /// 1-based initiating session step bound to this task (`task-<step>`).
    pub step_index: Option<u64>,
    pub kind: TaskKind,
    pub origin: TaskOrigin,
    pub command: String,
    pub description: Option<String>,
    pub recent_output: Vec<String>,
    pub quiet_for: Duration,
    pub cwd: PathBuf,
    pub output_path: PathBuf,
    pub status: ProcessStatus,
    pub exit_code: Option<i32>,
    pub started_at_ms: u64,
    pub elapsed: Duration,
    pub timer_duration: Option<Duration>,
    pub timer_condition: Option<String>,
    pub timer_prompt: Option<String>,
    pub cron_expression: Option<String>,
    pub next_fire_at_ms: Option<u64>,
    pub cron_iterations: Option<u32>,
    pub cron_max_iterations: Option<u32>,
    pub cancelled_early: bool,
    pub output_file_truncated: bool,
    pub stopped_by_user: bool,
    pub is_daemon: bool,
    pub notification_timeout: Option<Duration>,
    pub waiting_for_input: Option<String>,
}

const TASK_LABEL_MAX_CHARS: usize = 40;

pub fn task_label(command: &str) -> String {
    let collapsed = command.split_whitespace().collect::<Vec<_>>().join(" ");
    match collapsed.char_indices().nth(TASK_LABEL_MAX_CHARS) {
        Some((boundary, _)) => format!("{}…", &collapsed[..boundary]),
        None => collapsed,
    }
}

pub struct StartProcess {
    pub command: Command,
    pub command_text: String,
    pub description: Option<String>,
    pub origin: TaskOrigin,
    pub tool_call_id: String,
    pub step_index: Option<u64>,
    pub cwd: PathBuf,
    pub timeout: Duration,
    pub output_dir: PathBuf,
    pub tail_bytes: usize,
    pub background_reason: Option<BackgroundReason>,
    pub background_on_timeout: bool,
    pub is_daemon: bool,
    pub notification_timeout: Option<Duration>,
}
