//! Slash-command parsing for `/clear`, `/compact`, etc.
//!
//! Commands are core domain operations executed by the agent; channels and the
//! gateway only forward user text here.

// ---------------------------------------------------------------------------
// Command — parsed gateway commands
// ---------------------------------------------------------------------------

pub enum Command {
    Clear,
    Compact {
        custom_instructions: Option<String>,
    },
    /// `/clip all` — distill durable knowledge from the current conversation
    /// into the memory vault through a normal LLM turn. Bare `/clip` is a TUI
    /// command that saves the latest assistant reply locally.
    ClipSession,
    /// `/sessions <request>` — find past sessions by meaning. The model reads
    /// the time range and topic from the request itself and scans the archive
    /// through the run-scoped `session_search` tool. Bare `/sessions` is a TUI
    /// command (the resume selector).
    SessionSearch(crate::session::search::SessionSearch),
    /// `/schedule [request]` — create or manage an in-session recurring cron or
    /// one-shot timer via the `schedule` tool (matching agy's `/schedule`).
    Schedule {
        request: Option<String>,
    },
    UsageError(String),
}

/// Prompt instructions attached when `/schedule` expands into an agent turn.
/// Matches agy CLI's `/schedule` UX while explicitly guiding non-Gemini models
/// to collect missing task/timing details through `ask_user` instead of plain text.
pub const SCHEDULE_COMMAND_INSTRUCTIONS: &str = "\
Please use the schedule tool to create a schedule as specified by the user.

If what to do or when/how often to run it is missing or ambiguous (for example, bare `/schedule`), call `ask_user` (when available) in a single batched call instead of asking in plain text. Only ask about missing details:
- Task (only if missing): if prior conversation messages clearly suggest 2–3 concrete candidate tasks, offer them as clickable options (put the best match first with `(Recommended)`); otherwise (for example, a new session with no prior conversation), pass `\"options\": []` so `ask_user` opens a direct text input — never invent generic repository or build tasks from workspace files.
- Schedule (only if missing): offer 3–4 concrete clickable choices covering common recurring intervals and a concrete one-time delay (for example, every hour `(Recommended)`, every 30 minutes, daily at 09:00, and in 30 minutes one-time). Do not add an \"Other\" option (the UI provides custom input) and do not ask a separate timer-vs-cron mode question.

Match the user's or conversation's language. Once the task and timing are clear, call `schedule` (or `manage_task` if the user wants to inspect or cancel existing schedules) directly.";

/// Format `/schedule` command instructions with agy's local-time header so
/// relative times and local cron expressions resolve accurately.
pub fn schedule_command_instructions() -> String {
    let now = chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
    format!("The current local time is: {now}.\n\n{SCHEDULE_COMMAND_INSTRUCTIONS}")
}

/// Build the prompt `/clip all` expands into. The command injects the memory
/// workflow instead of asking the model to discover it from the skill index.
pub fn clip_session_prompt(memory_instructions: &str) -> String {
    format!(
        "The `memory` skill is already loaded for this command. Archive the durable knowledge \
         from this conversation into the memory vault now. Do not claim that the memory skill \
         is unavailable. Follow the skill instructions below.\n\n\
         ---\n{memory_instructions}"
    )
}

/// Queue guard shared by product adapters. This mirrors CLI command-shape
/// recognition, not execution parsing: paths and a lone slash remain prompts.
pub fn is_queued_command(text: &str) -> bool {
    let token = text.split_whitespace().next().unwrap_or("");
    match token.strip_prefix('/') {
        Some(name) => {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        }
        None => false,
    }
}

pub fn parse_command(text: &str) -> Option<Command> {
    let trimmed = text.trim();
    let lower = trimmed.to_lowercase();

    if lower == "/clear" {
        return Some(Command::Clear);
    }
    if lower == "/compact" || lower.starts_with("/compact ") {
        let arg = trimmed
            .strip_prefix("/compact")
            .or_else(|| trimmed.strip_prefix("/COMPACT"))
            .map(str::trim)
            .unwrap_or("");
        return Some(Command::Compact {
            custom_instructions: (!arg.is_empty()).then(|| arg.to_string()),
        });
    }
    if lower == "/clip all" {
        return Some(Command::ClipSession);
    }
    if let Some(args) = trimmed.strip_prefix("/sessions ") {
        return Some(match crate::session::search::SessionSearch::parse(args) {
            Some(search) => Command::SessionSearch(search),
            None => Command::UsageError(
                "Usage: /sessions <what you are looking for, optionally with a time range>"
                    .to_string(),
            ),
        });
    }
    if lower == "/schedule" || lower.starts_with("/schedule ") {
        let arg = trimmed
            .get("/schedule".len()..)
            .map(str::trim)
            .unwrap_or("");
        return Some(Command::Schedule {
            request: (!arg.is_empty()).then(|| arg.to_string()),
        });
    }
    if lower == "/clip" || lower.starts_with("/clip ") {
        return Some(Command::UsageError(
            "/clip saves the last reply locally in the TUI; use `/clip all` to distill this session into memory".to_string(),
        ));
    }
    None
}
