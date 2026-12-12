//! Step-linked short task IDs (`task-<step>`) matching agy's trajectory-bound
//! task addressing (`<session_id>/task-<step>` internally, `task-<step>` on
//! tool calls, notifications, and UI).

/// Format a session-local short task ID bound to its initiating step sequence.
pub fn format_local_task_id(step: u64) -> String {
    format!("task-{step}")
}

/// Format a session-qualified task ID (`<session_id>/task-<step>`).
pub fn format_scoped_task_id(session_id: &str, step: u64) -> String {
    format!("{session_id}/task-{step}")
}

/// Parse a local short task ID (`task-<step>`) into its 1-based initiating step.
pub fn parse_local_task_id(raw: &str) -> Option<u64> {
    let digits = raw.trim().strip_prefix("task-")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let step = digits.parse::<u64>().ok()?;
    (step > 0).then_some(step)
}

/// Split an optional `<session_id>/` scope prefix from a task ID.
pub fn parse_task_id(raw: &str) -> (Option<&str>, &str) {
    let trimmed = raw.trim();
    match trimmed.rsplit_once('/') {
        Some((scope, local)) if !scope.is_empty() && !local.is_empty() => (Some(scope), local),
        _ => (None, trimmed),
    }
}

/// Short human-readable label for a task ID: preserves `task-<step>` verbatim
/// (after stripping any `<session_id>/` scope), and abbreviates legacy UUIDs
/// to their leading 8 characters.
pub fn short_task_id(raw: &str) -> String {
    let (_, local) = parse_task_id(raw);
    if parse_local_task_id(local).is_some() {
        return local.to_string();
    }
    local.chars().take(8).collect()
}

/// Validate that a qualified `<session_id>/task-<step>` ID belongs to
/// `owner_session` (when both are known) and return the local ID portion.
pub fn validate_session_scope<'a>(
    raw: &'a str,
    owner_session: Option<&str>,
) -> Result<&'a str, String> {
    let (scope, local) = parse_task_id(raw);
    if let (Some(scope), Some(owner)) = (scope, owner_session) {
        if scope != owner {
            return Err(format!("Task \"{raw}\" belongs to a different session."));
        }
    }
    Ok(local)
}
