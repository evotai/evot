use std::fmt;
use std::path::PathBuf;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use tokio::process::Command;

/// Wall-clock timestamp in Unix epoch milliseconds.
pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskKind {
    #[default]
    Shell,
    Timer,
}

impl TaskKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Shell => "shell",
            Self::Timer => "timer",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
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
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum TimerCondition {
    /// Always fires after `duration` unless explicitly cancelled.
    #[default]
    Never,
    /// Cancelled silently if any background task finishes before expiry.
    Any,
    /// Cancelled silently if the specified background task finishes before expiry.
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

pub struct StartTimer {
    pub duration: Duration,
    pub prompt: String,
    pub condition: TimerCondition,
}

/// Interval between user-facing progress updates while a task is watched.
///
/// Shared by `bash`'s foreground wait and `task_output`'s blocking wait so a
/// watched task ticks at the same rate however it is being watched.
pub const PROGRESS_INTERVAL: Duration = Duration::from_secs(3);
/// Interval between partial output updates while a task is watched.
pub const UPDATE_INTERVAL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundReason {
    Explicit,
    YieldElapsed,
    /// The `timeout` deadline elapsed. Matches Claude Code, where a timeout
    /// auto-backgrounds rather than killing.
    TimeoutElapsed,
    UserRequested,
    MessageDelivery,
    /// Another waking background task finished while this command held the foreground turn.
    TaskNotification,
}

/// In-memory task state. Never persisted: the manager lives in
/// `Agent::process_managers`, so every task dies with the process that started
/// it. That is why there are no `Deserialize` impls here and no schema version —
/// there is no old data to read back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "state", content = "reason")]
pub enum ProcessStatus {
    RunningForeground,
    RunningBackground(BackgroundReason),
    Completed,
    Failed,
    /// The deadline killed the command.
    ///
    /// Only reachable without background support: with a process manager the
    /// deadline backgrounds instead, so this is the headless/readonly outcome
    /// where the timeout is the only bound there is.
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
    /// True when a conditional timer was silently cancelled early because a
    /// matching background task completed first.
    pub cancelled_early: bool,
    /// How long the task has produced no output (since start when it never
    /// has). Frozen at the terminal instant like `elapsed`.
    ///
    /// A blocking wait uses this to tell a live build apart from a deadlocked
    /// test: both look identical from `status` alone.
    pub quiet_for: Duration,
    /// How many blocking waits on this task ended because it looked stalled.
    /// Each one lengthens the next stall threshold, so re-waiting cannot
    /// degrade into a poll loop.
    pub stall_wakes: u32,
    /// True when the stop came from the user (`/stop`, background panel) rather
    /// than from the model's own `task_stop` call.
    ///
    /// `Killed` alone does not say who killed it, which left the model guessing
    /// — and guessing wrong, e.g. blaming turn teardown for a task the user had
    /// stopped by hand.
    pub stopped_by_user: bool,
    /// True when the command was launched as a long-lived daemon (e.g. a dev
    /// server or file watcher). Daemons stay alive in the background without
    /// holding turns open or triggering idle nudges.
    pub is_daemon: bool,
    /// Optional per-task "still running" watchdog duration configured at launch.
    pub notification_timeout: Option<Duration>,
    /// Prompt line detected when the process appears to be waiting for stdin.
    pub waiting_for_input: Option<String>,
}

/// Last lines of captured output kept on a listing. Small enough that pollers
/// pay a fixed cost per task, large enough to say which step a script is on.
pub const SUMMARY_OUTPUT_LINES: usize = 8;
pub const SUMMARY_OUTPUT_BYTES: usize = 800;

/// Listing-only view of a task. Deliberately excludes the full captured output
/// so polling callers (the TUI footer) never copy megabytes of rolling tail
/// just to count what is running; only a bounded `recent_output` is kept.
#[derive(Debug, Clone)]
pub struct ProcessSummary {
    pub task_id: String,
    pub kind: TaskKind,
    pub origin: TaskOrigin,
    pub command: String,
    /// Launch purpose, without needing to read captured output.
    pub description: Option<String>,
    /// Up to `SUMMARY_OUTPUT_LINES` trailing lines, each already trimmed and
    /// never longer than `SUMMARY_OUTPUT_BYTES` in total. Empty when the task
    /// has printed nothing yet (a compile, a sleep loop): absence of lines is
    /// not a stall, see `quiet_for`.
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
    /// True when a conditional timer was silently cancelled early because a
    /// matching background task completed first.
    pub cancelled_early: bool,
    pub output_file_truncated: bool,
    /// See `ProcessSnapshot::stopped_by_user`.
    pub stopped_by_user: bool,
    /// See `ProcessSnapshot::is_daemon`.
    pub is_daemon: bool,
    /// See `ProcessSnapshot::notification_timeout`.
    pub notification_timeout: Option<Duration>,
    /// See `ProcessSnapshot::waiting_for_input`.
    pub waiting_for_input: Option<String>,
}

/// Compact width for the task label on a `task_output` / `task_stop` card.
const TASK_LABEL_MAX_CHARS: usize = 40;

/// Short label naming the task a card acts on.
///
/// The full command already appears on the `bash` card that started the task,
/// so echoing it verbatim on every poll printed the same long pipeline twice and
/// wrapped it across the terminal. A short head is all this label is for:
/// telling concurrent tasks apart.
pub fn task_label(command: &str) -> String {
    // Collapse whitespace runs first: a multi-line command would otherwise put
    // a newline into a single-line card headline.
    let collapsed = command.split_whitespace().collect::<Vec<_>>().join(" ");
    match collapsed.char_indices().nth(TASK_LABEL_MAX_CHARS) {
        // `char_indices` yields boundaries, so this cannot split a code point.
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
    pub cwd: PathBuf,
    pub timeout: Duration,
    pub output_dir: PathBuf,
    pub tail_bytes: usize,
    pub background_reason: Option<BackgroundReason>,
    /// Whether the deadline may hand the command to the background.
    ///
    /// False when this runtime has no background support: with no yield, no
    /// `task_output` and no notification path, backgrounding would orphan the
    /// command and leave the caller nothing to collect. There the deadline is
    /// the only bound that exists, so it must still kill.
    pub background_on_timeout: bool,
    /// Long-running daemon flag (dev servers, watchers, tunnels). Daemons stay
    /// running without blocking turn completion, triggering idle nudges, or
    /// arming `notification_timeout`.
    pub is_daemon: bool,
    /// Optional duration after moving to background before sending a
    /// "still running" notification with recent output (ignored when
    /// `is_daemon` is true).
    pub notification_timeout: Option<Duration>,
}
