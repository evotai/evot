//! Pure heuristic detector for background shell commands that appear to be
//! blocked waiting for interactive stdin input (matching agy's
//! "The command appears to be waiting for input: ..." watchdog).
//!
//! Deliberately conservative: only fires on quiet trailing lines that look like
//! genuine interactive prompts, avoiding false positives on compiler errors,
//! structured logs, timestamps, or URLs.

const MAX_PROMPT_CHARS: usize = 160;

/// Inspect the trailing output of a quiet running process and return the
/// sanitized prompt line if it looks like the command is waiting for input.
pub fn detect_waiting_for_input(tail: &str, open_line: bool) -> Option<String> {
    let cleaned = strip_ansi(tail);
    let candidate = last_non_empty_line(&cleaned)?;
    let trimmed = candidate.trim();
    if trimmed.is_empty() || trimmed.len() > 240 {
        return None;
    }

    let lower = trimmed.to_ascii_lowercase();

    // Always reject lines that look like compiler/log diagnostics, URLs, or JSON.
    if looks_like_log_or_diagnostic(&lower, trimmed) {
        return None;
    }

    // High-confidence interactive prompt patterns work even if the tool printed
    // a trailing newline after the question (e.g. inquirer / CLI menus).
    if has_explicit_confirmation_pattern(&lower) {
        return Some(clip_prompt(trimmed));
    }

    // Trailing `:` or `?` prompts are only reliable when the line is still open
    // (no trailing newline) so finished log lines never trigger false alarms.
    if open_line && looks_like_open_prompt(&lower, trimmed) {
        return Some(clip_prompt(trimmed));
    }

    None
}

fn last_non_empty_line(text: &str) -> Option<&str> {
    text.rsplit(['\n', '\r'])
        .map(str::trim)
        .find(|line| !line.is_empty())
}

fn has_explicit_confirmation_pattern(lower: &str) -> bool {
    const EXACT_MARKERS: &[&str] = &[
        "[y/n]",
        "[y/n]:",
        "[y/n]?",
        "(y/n)",
        "(y/n):",
        "(y/n)?",
        "(yes/no)",
        "(yes/no)?",
        "(yes/no/[fingerprint])",
        "press enter to continue",
        "press any key to continue",
        "hit enter to continue",
        "enter passphrase",
        "enter password",
        "password:",
        "passphrase:",
        "do you want to continue",
        "would you like to continue",
        "are you sure you want to continue",
        "proceed? (",
        "proceed? [",
        "continue? (",
        "continue? [",
        "overwrite? (",
        "overwrite? [",
    ];
    EXACT_MARKERS.iter().any(|marker| lower.contains(marker))
}

fn looks_like_open_prompt(lower: &str, trimmed: &str) -> bool {
    // Question prompt on an open line (e.g., "Delete file foo.txt?")
    if trimmed.ends_with('?') && trimmed.len() >= 4 {
        return true;
    }

    // Colon prompt on an open line with a recognizable interactive cue.
    if trimmed.ends_with(':') {
        const PROMPT_CUES: &[&str] = &[
            "enter ",
            "input ",
            "select ",
            "choose ",
            "confirm",
            "password",
            "passphrase",
            "username",
            "user name",
            "token",
            "api key",
            "email",
            "name",
            "path",
            "overwrite",
            "proceed",
            "continue",
            "choice",
            "option",
            "otp",
            "code",
            "pin",
        ];
        if PROMPT_CUES.iter().any(|cue| lower.contains(cue)) {
            return true;
        }
    }

    false
}

fn looks_like_log_or_diagnostic(lower: &str, trimmed: &str) -> bool {
    // URLs, JSON/TOML/YAML fragments, compiler diagnostics, timestamps
    if trimmed.ends_with("://")
        || lower.contains("http://")
        || lower.contains("https://")
        || trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed.starts_with("error:")
        || trimmed.starts_with("warning:")
        || trimmed.starts_with("note:")
        || trimmed.starts_with("info:")
        || trimmed.starts_with("debug:")
        || trimmed.starts_with("trace:")
        || lower.contains("error[e")
    {
        return true;
    }
    // File:line:col: compiler locations (e.g. `src/main.rs:42:5:`)
    let colon_count = trimmed.bytes().filter(|b| *b == b':').count();
    if colon_count >= 2 && trimmed.ends_with(':') && !lower.contains("password") {
        let parts: Vec<&str> = trimmed.trim_end_matches(':').split(':').collect();
        if parts.len() >= 2
            && parts
                .last()
                .is_some_and(|p| p.chars().all(|c| c.is_ascii_digit()))
        {
            return true;
        }
    }
    false
}

fn clip_prompt(trimmed: &str) -> String {
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    match collapsed.char_indices().nth(MAX_PROMPT_CHARS) {
        Some((idx, _)) => format!("{}…", &collapsed[..idx]),
        None => collapsed,
    }
}

/// Strip CSI / OSC ANSI escape sequences so colored prompts match cleanly.
fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}
