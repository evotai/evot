//! Pure structured `<task-notification>` and `<remaining-tasks>` XML formatters.
//! Queueing, leasing, and pub/sub live in [`super::message_bus`].

use std::time::Duration;

use super::cron::format_remaining_duration;
use super::types::now_epoch_ms;
use super::types::ProcessSnapshot;
use super::types::ProcessStatus;
use super::types::ProcessSummary;
use super::types::TaskKind;

pub(super) const IDLE_NUDGE_TASK_ID: &str = "idle-nudge";

const NOTIFICATION_OUTPUT_MAX_BYTES: usize = 4096;
const NOTIFICATION_OUTPUT_HEAD_BYTES: usize = 1600;
const NOTIFICATION_OUTPUT_TAIL_BYTES: usize = 2400;
const NOTIFICATION_COMMAND_CHARS: usize = 160;

pub(super) fn format_timer_fired(task_id: &str, label: &str, prompt: &str) -> String {
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>completed</status>\n<summary>Timer \"{}\" fired</summary>\n<prompt>{}</prompt>\n</task-notification>",
        task_id,
        notification_text(label),
        notification_text(prompt),
    )
}

pub(super) fn format_timer_triggered_now(task_id: &str, label: &str, prompt: &str) -> String {
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>completed</status>\n<summary>Timer \"{}\" triggered now by the user</summary>\n<prompt>{}</prompt>\n</task-notification>",
        task_id,
        notification_text(label),
        notification_text(prompt),
    )
}

pub(super) fn format_timer_user_cancelled(task_id: &str, label: &str) -> String {
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>killed</status>\n<summary>Timer \"{}\" was cancelled by the user and won't fire. Only reschedule it if the user explicitly asks</summary>\n</task-notification>",
        task_id,
        notification_text(label),
    )
}

pub(super) fn format_cron_fired(
    task_id: &str,
    label: &str,
    iteration: u32,
    max_iterations: Option<u32>,
    prompt: &str,
) -> String {
    let is_final = max_iterations.is_some_and(|max| iteration >= max);
    let iter_label = match max_iterations {
        Some(max) if is_final => format!("iteration {iteration}/{max}; final iteration"),
        Some(max) => format!("iteration {iteration}/{max}"),
        None => format!("iteration {iteration}"),
    };
    let status = if is_final { "completed" } else { "running" };
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>{status}</status>\n<summary>Cron \"{}\" triggered ({iter_label})</summary>\n<prompt>{}</prompt>\n</task-notification>",
        task_id,
        notification_text(label),
        notification_text(prompt),
    )
}

pub(super) fn format_cron_user_cancelled(task_id: &str, label: &str) -> String {
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>killed</status>\n<summary>Cron \"{}\" was cancelled by the user and won't fire again. Only reschedule it if the user explicitly asks</summary>\n</task-notification>",
        task_id,
        notification_text(label),
    )
}

pub(super) fn format_cron_triggered_now(task_id: &str, label: &str, prompt: &str) -> String {
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>running</status>\n<summary>Cron \"{}\" triggered now by the user</summary>\n<prompt>{}</prompt>\n</task-notification>",
        task_id,
        notification_text(label),
        notification_text(prompt),
    )
}

pub(super) fn format_idle_nudge_duration(duration: Duration) -> String {
    let total = duration.as_secs().max(1);
    let hours = total / 3600;
    let minutes = (total % 3600) / 60;
    let seconds = total % 60;
    if hours > 0 && minutes > 0 {
        format!("{hours}h {minutes}m")
    } else if hours > 0 {
        format!("{hours}h")
    } else if minutes > 0 && seconds > 0 {
        format!("{minutes}m {seconds}s")
    } else if minutes > 0 {
        format!("{minutes}m")
    } else {
        format!("{seconds}s")
    }
}

pub(super) fn format_idle_nudge(duration: Duration) -> String {
    let span = format_idle_nudge_duration(duration);
    format!(
        "<task-notification>\n<task-id>{IDLE_NUDGE_TASK_ID}</task-id>\n<status>running</status>\n<summary>[Notice] The conversation has been idle for {span} with background tasks still running. You can check their status or stop anything that is stuck or no longer needed.</summary>\n</task-notification>"
    )
}

pub(super) fn format_still_running_notification(
    snapshot: &ProcessSnapshot,
    after: Duration,
) -> String {
    let secs = after.as_secs().max(1);
    let subject = task_subject(snapshot);
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>running</status>\n<summary>Background command is still running after {secs}s: {subject}</summary>\n<output-file>{}</output-file>\n{}</task-notification>",
        snapshot.task_id,
        snapshot.output_path.display(),
        format_notification_output(snapshot),
    )
}

pub(super) fn format_waiting_for_input_notification(
    snapshot: &ProcessSnapshot,
    prompt: &str,
) -> String {
    let subject = task_subject(snapshot);
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>waiting_for_input</status>\n<summary>The command appears to be waiting for input ({subject}): {}</summary>\n<hint>Respond with manage_task(action=\"send_input\", task_id=\"{}\", input=\"...\\n\") or stop it with manage_task(action=\"kill\", task_id=\"{}\").</hint>\n<output-file>{}</output-file>\n{}</task-notification>",
        snapshot.task_id,
        notification_text(prompt),
        snapshot.task_id,
        snapshot.task_id,
        snapshot.output_path.display(),
        format_notification_output(snapshot),
    )
}

pub(super) fn format_notification(snapshot: &ProcessSnapshot) -> String {
    format!(
        "<task-notification>\n<task-id>{}</task-id>\n<status>{}</status>\n{}{}<summary>{}</summary>\n<output-file>{}</output-file>\n{}</task-notification>",
        snapshot.task_id,
        snapshot.status.as_str(),
        snapshot
            .exit_code
            .map(|code| format!("<exit-code>{code}</exit-code>\n"))
            .unwrap_or_default(),
        if snapshot.output_file_truncated {
            "<output-truncated>true</output-truncated>\n"
        } else {
            ""
        },
        notification_summary(snapshot),
        snapshot.output_path.display(),
        format_notification_output(snapshot),
    )
}

pub(super) fn format_remaining_tasks_block(running: &[ProcessSummary]) -> Option<String> {
    if running.is_empty() {
        return None;
    }
    let now = now_epoch_ms();
    let mut out = format!("<remaining-tasks count=\"{}\">\n", running.len());
    for summary in running {
        if summary.kind == TaskKind::Timer {
            let rem = summary
                .next_fire_at_ms
                .map(|at| Duration::from_millis(at.saturating_sub(now)))
                .unwrap_or_else(|| {
                    summary
                        .timer_duration
                        .map(|d| d.saturating_sub(summary.elapsed))
                        .unwrap_or(Duration::ZERO)
                });
            let cond = notification_text(summary.timer_condition.as_deref().unwrap_or("never"));
            let prompt = summary
                .timer_prompt
                .as_deref()
                .map(notification_command)
                .unwrap_or_default();
            out.push_str(&format!(
                "- {} | timer | running | remaining={} | cancel_on={} | prompt={}\n",
                notification_text(&summary.task_id),
                format_remaining_duration(rem),
                cond,
                prompt,
            ));
        } else if summary.kind == TaskKind::Cron {
            let next = summary
                .next_fire_at_ms
                .map(|at| Duration::from_millis(at.saturating_sub(now)))
                .unwrap_or(Duration::ZERO);
            let expr = notification_text(summary.cron_expression.as_deref().unwrap_or(""));
            let prompt = summary
                .timer_prompt
                .as_deref()
                .map(notification_command)
                .unwrap_or_default();
            let role = if summary.is_daemon {
                "cron/daemon"
            } else {
                "cron"
            };
            out.push_str(&format!(
                "- {} | {} | running | expr=\"{}\" | next={} | iterations={} | prompt={}\n",
                notification_text(&summary.task_id),
                role,
                expr,
                format_remaining_duration(next),
                summary.cron_iterations.unwrap_or(0),
                prompt,
            ));
        } else {
            let cmd = notification_command(&summary.command);
            let subject = match summary.description.as_deref() {
                Some(desc) => format!("{}: {cmd}", notification_text(desc)),
                None => cmd,
            };
            let output_path = notification_text(&summary.output_path.display().to_string());
            let role = if summary.is_daemon { "daemon" } else { "shell" };
            let state = if summary.waiting_for_input.is_some() {
                "waiting_for_input"
            } else {
                "running"
            };
            out.push_str(&format!(
                "- {} | {} | {} | elapsed={}s | {} | output={}\n",
                notification_text(&summary.task_id),
                role,
                state,
                summary.elapsed.as_secs(),
                subject,
                output_path,
            ));
        }
    }
    out.push_str("</remaining-tasks>\n");
    Some(out)
}

pub(super) fn append_before_closing_notification_tag(text: &mut String, block: &str) {
    const CLOSING_TAG: &str = "</task-notification>";
    if let Some(pos) = text.rfind(CLOSING_TAG) {
        text.insert_str(pos, block);
    } else {
        if !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(block.trim_end_matches('\n'));
    }
}

fn task_subject(snapshot: &ProcessSnapshot) -> String {
    let command = notification_command(&snapshot.command);
    match snapshot.description.as_deref() {
        Some(desc) => format!("{} ({command})", notification_text(desc)),
        None => command,
    }
}

fn floor_char_boundary(s: &str, mut index: usize) -> usize {
    index = index.min(s.len());
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn ceil_char_boundary(s: &str, mut index: usize) -> usize {
    index = index.min(s.len());
    while index < s.len() && !s.is_char_boundary(index) {
        index += 1;
    }
    index
}

fn format_notification_output(snapshot: &ProcessSnapshot) -> String {
    if snapshot.stopped_by_user {
        return String::new();
    }
    let trimmed = snapshot.output.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let safe = trimmed.replace('<', "&lt;").replace('>', "&gt;");
    let total_bytes = snapshot.output_file_bytes.max(safe.len());
    let body = if safe.len() <= NOTIFICATION_OUTPUT_MAX_BYTES && total_bytes <= safe.len() {
        safe
    } else if safe.len() <= NOTIFICATION_OUTPUT_MAX_BYTES {
        let omitted = total_bytes.saturating_sub(safe.len());
        format!(
            "[truncated {omitted} of {total_bytes} earlier bytes; full output at {}]\n{safe}",
            snapshot.output_path.display()
        )
    } else {
        let head_end = floor_char_boundary(&safe, NOTIFICATION_OUTPUT_HEAD_BYTES);
        let tail_start = ceil_char_boundary(
            &safe,
            safe.len().saturating_sub(NOTIFICATION_OUTPUT_TAIL_BYTES),
        );
        let omitted = total_bytes.saturating_sub(head_end + (safe.len() - tail_start));
        format!(
            "{}\n... [truncated {} of {} bytes from the middle of the output] ...\n{}",
            &safe[..head_end],
            omitted,
            total_bytes,
            &safe[tail_start..]
        )
    };
    format!("<output>\n{body}\n</output>\n")
}

fn notification_summary(snapshot: &ProcessSnapshot) -> String {
    let command = notification_command(&snapshot.command);
    let outcome = match snapshot.status {
        ProcessStatus::Completed => format!("Command \"{}\" completed", command),
        ProcessStatus::Failed => format!("Command \"{}\" failed", command),
        ProcessStatus::TimedOut => format!("Command \"{}\" timed out", command),
        ProcessStatus::Killed if snapshot.stopped_by_user => format!(
            "Command \"{}\" was cancelled by the user and won't be resumed. \
             Treat its work as cancelled; only re-run it if the user explicitly asks",
            command
        ),
        ProcessStatus::Killed => format!("Command \"{}\" was stopped", command),
        _ => format!("Command \"{}\" changed state", command),
    };
    match snapshot.description.as_deref() {
        Some(description) => format!("Task \"{}\": {outcome}", notification_text(description)),
        None => outcome,
    }
}

pub(super) fn notification_text(text: &str) -> String {
    text.replace(['<', '>'], "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) fn notification_command(command: &str) -> String {
    let clean = notification_text(command);
    match clean.char_indices().nth(NOTIFICATION_COMMAND_CHARS) {
        Some((boundary, _)) => format!("{}…", &clean[..boundary]),
        None => clean,
    }
}
