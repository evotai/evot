//! Progress checklist domain types and title normalization.

use serde::Deserialize;
use serde::Serialize;

pub const MAX_STEPS: usize = 12;
pub const ACTIVE_STEPS_HEADING: &str = "# Active Steps";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Pending,
    InProgress,
    Done,
    Skipped,
    Failed,
}

impl StepStatus {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "pending" => Some(Self::Pending),
            "in_progress" => Some(Self::InProgress),
            "done" => Some(Self::Done),
            "skipped" => Some(Self::Skipped),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::InProgress => "in_progress",
            Self::Done => "done",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
        }
    }

    /// True when work is still pending or actively executing (used by
    /// end-of-turn completion guards so an honestly reported `failed` item does
    /// not trigger a spurious nudge loop).
    pub fn is_unfinished(&self) -> bool {
        matches!(self, Self::Pending | Self::InProgress)
    }

    /// True when this step keeps the checklist open in the live tray and
    /// compaction snapshots (`failed` remains visible while the run is active).
    pub fn keeps_tray_open(&self) -> bool {
        matches!(self, Self::Pending | Self::InProgress | Self::Failed)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepItem {
    pub title: String,
    pub status: StepStatus,
}

/// Collapse whitespace and strip accidental leading step numbers / plan labels
/// (e.g. "1. ", "Step 2: ", "0.1 ", "P0: "), matching agy's `normalizeStepTitles`.
/// Falls back to the whitespace-collapsed original if stripping leaves nothing.
pub fn normalize_step_title(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return collapsed;
    }
    let stripped = strip_leading_label(&collapsed).trim();
    if stripped.is_empty() {
        collapsed
    } else {
        stripped.to_string()
    }
}

fn strip_leading_label(s: &str) -> &str {
    let lower = s.to_ascii_lowercase();
    for word in ["step ", "phase ", "task "] {
        if lower.starts_with(word) {
            let rest = &s[word.len()..];
            if let Some(after) = strip_numeric_prefix(rest) {
                return after;
            }
        }
    }
    if (s.starts_with('P') || s.starts_with('p'))
        && s.as_bytes().get(1).is_some_and(u8::is_ascii_digit)
    {
        if let Some(after) = strip_numeric_prefix(&s[1..]) {
            return after;
        }
    }
    if s.as_bytes().first().is_some_and(u8::is_ascii_digit) {
        if let Some(after) = strip_numeric_prefix(s) {
            return after;
        }
    }
    s
}

fn strip_numeric_prefix(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    let after_digits = &s[i..];
    let rest = if let Some(r) = after_digits
        .strip_prefix(':')
        .or_else(|| after_digits.strip_prefix(')'))
        .or_else(|| after_digits.strip_prefix(" - "))
        .or_else(|| after_digits.strip_prefix('-'))
    {
        r
    } else if s[..i].ends_with('.') || s[..i].contains('.') {
        after_digits
    } else {
        return None;
    };
    let trimmed = rest.trim_start();
    (!trimmed.is_empty()).then_some(trimmed)
}
