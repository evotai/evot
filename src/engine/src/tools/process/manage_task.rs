//! Unified `manage_task` tool replacing the fragmented `task_list`,
//! `task_output`, `task_send_input`, and `task_stop` tools (matching agy's
//! `ManageTaskTool` while preserving evot's `StallPolicy` blocking wait).

use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use async_trait::async_trait;

use super::cron::format_remaining_duration;
use super::task_id::short_task_id;
use super::types::now_epoch_ms;
use super::types::task_label;
use super::types::ProcessSnapshot;
use super::types::StallPolicy;
use super::types::TaskKind;
use super::types::PROGRESS_INTERVAL;
use super::types::UPDATE_INTERVAL;
use super::ProcessManager;
use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Retention;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

const NO_BLOCKING_WAIT_LIMIT: Option<Duration> = None;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StallKind {
    Quiet,
    HardCap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WaitEnd {
    Finished,
    Timeout,
    Released,
    OtherTaskReady,
    Snapshot,
    Stalled {
        kind: StallKind,
        next_quiet: Duration,
    },
}

pub struct ManageTaskTool {
    manager: Arc<ProcessManager>,
    blocking_wait_limit: Option<Duration>,
    stall_policy: Option<StallPolicy>,
}

impl ManageTaskTool {
    pub fn new(manager: Arc<ProcessManager>) -> Self {
        Self {
            manager,
            blocking_wait_limit: NO_BLOCKING_WAIT_LIMIT,
            stall_policy: Some(StallPolicy::DEFAULT),
        }
    }

    pub fn with_stall_policy(mut self, policy: StallPolicy) -> Self {
        self.stall_policy = Some(policy);
        self
    }

    pub fn with_blocking_wait_limit(mut self, limit: Duration) -> Self {
        self.blocking_wait_limit = Some(limit);
        self
    }

    fn detect_stall(&self, snapshot: &ProcessSnapshot) -> Option<StallKind> {
        let policy = self.stall_policy?;
        if snapshot.quiet_for >= policy.quiet_after(snapshot.stall_wakes) {
            return Some(StallKind::Quiet);
        }
        if snapshot.elapsed >= policy.hard_cap_after(snapshot.stall_wakes) {
            return Some(StallKind::HardCap);
        }
        None
    }

    async fn watch(
        &self,
        task_id: &str,
        timeout: Option<Duration>,
        ctx: &ToolContext,
    ) -> Result<Option<(ProcessSnapshot, WaitEnd)>, ToolError> {
        let started = Instant::now();
        let mut last_progress = Instant::now();
        let mut last_update = Instant::now();
        let mut reported_lines = 0usize;
        let _wait_guard = self.manager.enter_blocking_wait();
        let release_generation = self.manager.wait_release_generation();
        let initial_wake_seq = self.manager.mid_turn_wake_seq();
        let wake_notify = self.manager.wake_notify();
        loop {
            let waiter = wake_notify.notified();
            tokio::pin!(waiter);
            waiter.as_mut().enable();
            if ctx.cancel.is_cancelled() {
                return Err(ToolError::Cancelled);
            }
            let Some(snapshot) = self.manager.snapshot(task_id) else {
                return Ok(None);
            };
            let elapsed = started.elapsed();
            if snapshot.status.is_terminal() {
                return Ok(Some((snapshot, WaitEnd::Finished)));
            }
            if timeout.is_some_and(|limit| elapsed >= limit) {
                return Ok(Some((snapshot, WaitEnd::Timeout)));
            }
            if self.manager.wait_release_generation() != release_generation {
                return Ok(Some((snapshot, WaitEnd::Released)));
            }
            if self.manager.mid_turn_wake_seq() != initial_wake_seq
                && self.manager.has_other_mid_turn_wake_notification(task_id)
            {
                return Ok(Some((snapshot, WaitEnd::OtherTaskReady)));
            }
            if let Some(kind) = self.detect_stall(&snapshot) {
                let wakes = self.manager.record_stall_wake(task_id);
                let next_quiet = self
                    .stall_policy
                    .map_or(Duration::ZERO, |policy| policy.quiet_after(wakes));
                let snapshot = self.manager.snapshot(task_id).unwrap_or(snapshot);
                return Ok(Some((snapshot, WaitEnd::Stalled { kind, next_quiet })));
            }

            if elapsed >= PROGRESS_INTERVAL && last_progress.elapsed() >= PROGRESS_INTERVAL {
                if let Some(on_progress) = &ctx.on_progress {
                    on_progress(format!(
                        "Still running ({}s, {} lines)...",
                        snapshot.elapsed.as_secs(),
                        snapshot.total_lines
                    ));
                }
                last_progress = Instant::now();
            }

            if elapsed >= UPDATE_INTERVAL
                && last_update.elapsed() >= UPDATE_INTERVAL
                && snapshot.total_lines > reported_lines
                && !snapshot.output.is_empty()
            {
                if let Some(on_update) = &ctx.on_update {
                    on_update(ToolResult {
                        content: vec![Content::Text {
                            text: snapshot.output.clone(),
                        }],
                        details: serde_json::json!({
                            "action": "wait",
                            "task_id": snapshot.task_id,
                            "step_index": snapshot.step_index,
                            "command": snapshot.command,
                            "description": snapshot.description,
                            "elapsed_ms": snapshot.elapsed.as_millis(),
                            "total_lines": snapshot.total_lines,
                            "status": snapshot.status.as_str(),
                            "partial": true,
                        }),
                        retention: Retention::Normal,
                    });
                    reported_lines = snapshot.total_lines;
                }
                last_update = Instant::now();
            }

            tokio::select! {
                _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
                _ = &mut waiter => {}
                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
            }
        }
    }

    fn execute_list(&self, params: &serde_json::Value) -> Result<ToolResult, ToolError> {
        if params.get("task_id").is_some_and(|v| !v.is_null())
            || params.get("input").is_some_and(|v| !v.is_null())
        {
            return Err(ToolError::InvalidArgs(
                "manage_task list action does not accept task_id or input".into(),
            ));
        }
        let include_recent = params["include_recent"].as_bool().unwrap_or(false);
        let mut summaries = self.manager.summaries();
        if !include_recent {
            summaries.retain(|s| !s.status.is_terminal());
        }
        summaries.sort_by(|a, b| {
            b.started_at_ms
                .cmp(&a.started_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });

        let now = now_epoch_ms();
        let text = if summaries.is_empty() {
            if include_recent {
                "No background tasks or schedules in this session.".to_string()
            } else {
                "No background tasks or schedules are currently running.".to_string()
            }
        } else {
            let mut lines = Vec::with_capacity(summaries.len());
            for summary in &summaries {
                let status = summary.status.as_str();
                match summary.kind {
                    TaskKind::Timer => {
                        let rem = summary
                            .next_fire_at_ms
                            .map(|at| Duration::from_millis(at.saturating_sub(now)))
                            .unwrap_or_else(|| {
                                summary
                                    .timer_duration
                                    .map(|d| d.saturating_sub(summary.elapsed))
                                    .unwrap_or(Duration::ZERO)
                            });
                        let cond = summary.timer_condition.as_deref().unwrap_or("never");
                        let prompt = summary.timer_prompt.as_deref().unwrap_or("");
                        lines.push(format!(
                            "- [timer] {} | status={} | {} ({} remaining) | cancel_on={} | prompt={}",
                            summary.task_id,
                            status,
                            summary.command,
                            format_remaining_duration(rem),
                            cond,
                            prompt
                        ));
                    }
                    TaskKind::Cron => {
                        let next = summary
                            .next_fire_at_ms
                            .map(|at| Duration::from_millis(at.saturating_sub(now)))
                            .unwrap_or(Duration::ZERO);
                        let expr = summary.cron_expression.as_deref().unwrap_or("");
                        let prompt = summary.timer_prompt.as_deref().unwrap_or("");
                        let role = if summary.is_daemon {
                            "cron/daemon"
                        } else {
                            "cron"
                        };
                        let iter_str = match summary.cron_max_iterations {
                            Some(max) => format!("{}/{max}", summary.cron_iterations.unwrap_or(0)),
                            None => summary.cron_iterations.unwrap_or(0).to_string(),
                        };
                        lines.push(format!(
                            "- [{role}] {} | status={} | expr=\"{expr}\" | next={} | iterations={iter_str} | prompt={prompt}",
                            summary.task_id,
                            status,
                            format_remaining_duration(next)
                        ));
                    }
                    TaskKind::Shell => {
                        let elapsed_s = summary.elapsed.as_secs();
                        let desc = summary
                            .description
                            .as_deref()
                            .map(|d| format!(" ({d})"))
                            .unwrap_or_default();
                        let exit = summary
                            .exit_code
                            .map(|c| format!(" exit={c}"))
                            .unwrap_or_default();
                        let cmd = summary
                            .command
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ");
                        let cmd_preview: String = if cmd.chars().count() > 120 {
                            format!("{}...", cmd.chars().take(117).collect::<String>())
                        } else {
                            cmd
                        };
                        let role = if summary.is_daemon { "daemon" } else { "shell" };
                        let prompt_note = summary
                            .waiting_for_input
                            .as_deref()
                            .map(|p| format!(" | waiting_for_input=\"{p}\""))
                            .unwrap_or_default();
                        lines.push(format!(
                            "- [{}/{}] {} | status={}{}{} | elapsed={}s | {}{} | output={}",
                            role,
                            summary.origin.as_str(),
                            summary.task_id,
                            status,
                            exit,
                            prompt_note,
                            elapsed_s,
                            cmd_preview,
                            desc,
                            summary.output_path.display()
                        ));
                    }
                }
            }
            lines.join("\n")
        };

        let items: Vec<serde_json::Value> = summaries
            .iter()
            .map(|s| {
                serde_json::json!({
                    "task_id": s.task_id,
                    "step_index": s.step_index,
                    "kind": s.kind.as_str(),
                    "origin": s.origin.as_str(),
                    "status": s.status.as_str(),
                    "is_daemon": s.is_daemon,
                    "waiting_for_input": s.waiting_for_input,
                    "notification_timeout_secs": s.notification_timeout.map(|d| d.as_secs()),
                    "command": s.command,
                    "description": s.description,
                    "elapsed_ms": s.elapsed.as_millis(),
                    "exit_code": s.exit_code,
                    "timer_condition": s.timer_condition,
                    "cron_expression": s.cron_expression,
                    "next_fire_at_ms": s.next_fire_at_ms,
                    "cron_iterations": s.cron_iterations,
                    "cron_max_iterations": s.cron_max_iterations,
                    "output_path": s.output_path,
                })
            })
            .collect();

        Ok(ToolResult {
            content: vec![Content::Text { text }],
            details: serde_json::json!({
                "action": "list",
                "count": items.len(),
                "tasks": items,
            }),
            retention: Retention::Normal,
        })
    }

    async fn execute_status_or_wait(
        &self,
        action: &str,
        task_id: &str,
        block: bool,
        ctx: &ToolContext,
    ) -> Result<ToolResult, ToolError> {
        let resolved_id = self.manager.resolve_known_id(task_id)?;
        let (snapshot, wait_end) = match if block {
            self.watch(&resolved_id, self.blocking_wait_limit, ctx)
                .await?
        } else {
            self.manager
                .snapshot(&resolved_id)
                .map(|snapshot| (snapshot, WaitEnd::Snapshot))
        } {
            Some(pair) => pair,
            None => {
                return Err(ToolError::Failed(
                    self.manager.missing_task_message(task_id),
                ))
            }
        };

        let released = wait_end == WaitEnd::Released;
        let other_task_ready = wait_end == WaitEnd::OtherTaskReady;
        let retrieval_status = if snapshot.status.is_terminal() {
            self.manager.claim_notification(&resolved_id);
            "success"
        } else if released {
            "released"
        } else if other_task_ready {
            "other_task_ready"
        } else if matches!(wait_end, WaitEnd::Stalled { .. }) {
            "stalled"
        } else if block {
            "timeout"
        } else {
            "not_ready"
        };

        let mut text = format!(
            "Task ID: {}\nStatus: {}",
            snapshot.task_id,
            snapshot.status.as_str(),
        );
        if let Some(step) = snapshot.step_index {
            text.push_str(&format!("\nInitiating step: {step}"));
        }
        if snapshot.kind == TaskKind::Shell {
            text.push_str(&format!(
                "\nOutput file: {}",
                snapshot.output_path.display()
            ));
            if !snapshot.status.is_terminal() {
                let ago = if snapshot.quiet_for < Duration::from_secs(1) {
                    "<1s".to_string()
                } else {
                    coarse_duration(snapshot.quiet_for)
                };
                text.push_str(&format!("\nLast progress: {ago} ago"));
            }
        }
        if let Some(exit_code) = snapshot.exit_code {
            text.push_str(&format!("\nExit code: {exit_code}"));
        }
        if released {
            text.push_str(
                "\nThe user ended this wait to get the turn back; the task was not interrupted and is still running. Do not wait on it again unless they ask — stop polling and respond to them now.",
            );
        }
        if other_task_ready {
            text.push_str(
                "\nPaused this wait because another background task finished and its <task-notification> is delivered immediately in this turn. This task was not interrupted and is still running — handle the finished task first (updating any active checklist with update_steps if needed), and only wait again if you still need to block on this task.",
            );
        }
        if let WaitEnd::Stalled { kind, next_quiet } = wait_end {
            let why = match kind {
                StallKind::Quiet => format!(
                    "it has produced no output for {} (running {} in total)",
                    coarse_duration(snapshot.quiet_for),
                    coarse_duration(snapshot.elapsed)
                ),
                StallKind::HardCap => format!(
                    "it has been running for {} and is still going",
                    coarse_duration(snapshot.elapsed)
                ),
            };
            text.push_str(&format!(
                "\nThis wait ended because the task looks stalled, not because it finished: {why}. \
                 The task is still running. Decide now instead of waiting blindly: inspect it \
                 (read the output file, check the process with ps), stop it with manage_task(action=\"kill\") \
                 if it is hung, or wait again only if you can state why it legitimately needs more time. \
                 A further wait on this task returns after {} of silence.",
                coarse_duration(next_quiet)
            ));
        }
        if snapshot.stopped_by_user {
            text.push_str(
                "\nCancelled by the user and won't be resumed. Treat its work as cancelled; only re-run it if the user explicitly asks.",
            );
        }
        if snapshot.output_file_truncated {
            text.push_str(
                "\nOutput file truncated at 10485760 bytes; recent output below is still current.",
            );
        }
        if !snapshot.output.is_empty() {
            text.push_str("\nOutput:\n");
            text.push_str(&snapshot.output);
        }

        Ok(ToolResult {
            content: vec![Content::Text { text }],
            details: serde_json::json!({
                "action": action,
                "retrieval_status": retrieval_status,
                "task_id": snapshot.task_id,
                "step_index": snapshot.step_index,
                "kind": snapshot.kind.as_str(),
                "command": snapshot.command,
                "description": snapshot.description,
                "elapsed_ms": snapshot.elapsed.as_millis(),
                "quiet_ms": snapshot.quiet_for.as_millis(),
                "stall_wakes": snapshot.stall_wakes,
                "total_lines": snapshot.total_lines,
                "status": snapshot.status.as_str(),
                "exit_code": snapshot.exit_code,
                "stopped_by_user": snapshot.stopped_by_user,
                "output_path": snapshot.output_path,
                "output_file_bytes": snapshot.output_file_bytes,
                "output_file_truncated": snapshot.output_file_truncated,
                "cron_expression": snapshot.cron_expression,
                "next_fire_at_ms": snapshot.next_fire_at_ms,
                "cron_iterations": snapshot.cron_iterations,
                "cron_max_iterations": snapshot.cron_max_iterations,
            }),
            retention: Retention::Normal,
        })
    }

    async fn execute_send_input(
        &self,
        task_id: &str,
        params: &serde_json::Value,
    ) -> Result<ToolResult, ToolError> {
        let input = params["input"].as_str().unwrap_or("");
        let close_stdin = params["close_stdin"].as_bool().unwrap_or(false);
        if input.is_empty() && !close_stdin {
            return Err(ToolError::InvalidArgs(
                "provide non-empty 'input' or set 'close_stdin: true'".into(),
            ));
        }

        let summary = self.manager.send_input(task_id, input, close_stdin).await?;
        let label = summary
            .description
            .clone()
            .unwrap_or_else(|| task_label(&summary.command));
        let mut lines = vec![format!(
            "Delivered {} byte(s) to task {} ({label}){}.",
            input.len(),
            summary.task_id,
            if close_stdin {
                " and closed stdin (EOF)"
            } else {
                ""
            },
        )];
        if !summary.recent_output.is_empty() {
            lines.push(format!(
                "Recent output:\n{}",
                summary.recent_output.join("\n")
            ));
        }
        Ok(ToolResult {
            content: vec![Content::Text {
                text: lines.join("\n"),
            }],
            details: serde_json::json!({
                "action": "send_input",
                "task_id": summary.task_id,
                "step_index": summary.step_index,
                "command": summary.command,
                "description": summary.description,
                "label": label,
                "bytes_written": input.len(),
                "close_stdin": close_stdin,
                "status": summary.status.as_str(),
                "is_daemon": summary.is_daemon,
            }),
            retention: Retention::Normal,
        })
    }

    async fn execute_kill(
        &self,
        task_id: &str,
        ctx: &ToolContext,
    ) -> Result<ToolResult, ToolError> {
        let resolved_id = self.manager.resolve_known_id(task_id)?;
        let snapshot = match tokio::select! {
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            snapshot = self.manager.stop(&resolved_id) => snapshot,
        } {
            Some(snapshot) => snapshot,
            None => {
                return Err(ToolError::Failed(
                    self.manager.missing_task_message(task_id),
                ))
            }
        };
        if snapshot.status.is_terminal() {
            self.manager.claim_notification(&resolved_id);
        }

        let text = match snapshot.kind {
            TaskKind::Timer => format!(
                "Timer {} ({}) is {}.",
                snapshot.task_id,
                snapshot.command,
                snapshot.status.as_str()
            ),
            TaskKind::Cron => format!(
                "Cron {} ({}) is {}.",
                snapshot.task_id,
                snapshot.command,
                snapshot.status.as_str()
            ),
            TaskKind::Shell => format!(
                "Task {} is {}. Output: {}",
                snapshot.task_id,
                snapshot.status.as_str(),
                snapshot.output_path.display()
            ),
        };

        Ok(ToolResult {
            content: vec![Content::Text { text }],
            details: serde_json::json!({
                "action": "kill",
                "task_id": snapshot.task_id,
                "step_index": snapshot.step_index,
                "kind": snapshot.kind.as_str(),
                "command": snapshot.command,
                "description": snapshot.description,
                "elapsed_ms": snapshot.elapsed.as_millis(),
                "status": snapshot.status.as_str(),
                "exit_code": snapshot.exit_code,
                "stopped_by_user": snapshot.stopped_by_user,
                "output_path": snapshot.output_path,
            }),
            retention: Retention::Normal,
        })
    }
}

fn coarse_duration(duration: Duration) -> String {
    let secs = duration.as_secs();
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m", secs / 60)
    } else {
        format!("{}h{}m", secs / 3600, (secs % 3600) / 60)
    }
}

#[async_trait]
impl AgentTool for ManageTaskTool {
    fn name(&self) -> &str {
        "manage_task"
    }

    fn name_aliases(&self) -> Vec<(String, String)> {
        vec![("claude".into(), "ManageTask".into())]
    }

    fn label(&self) -> &str {
        "Manage Task"
    }

    fn description(&self) -> &str {
        "Manage background shell tasks and active schedules (timers/crons) in this session.\n\
         - 'list': list running tasks/schedules (pass include_recent: true to include recently settled ones).\n\
         - 'status': non-blocking snapshot of one task (status, initiating step, Last progress, recent output).\n\
         - 'wait': block until a task finishes, the user reclaims the turn, a sibling task wakes, or the task looks stalled.\n\
         - 'send_input': deliver stdin text (e.g. 'y\\n') and optional EOF to a running shell task started with interactive=true.\n\
         - 'kill': stop a running shell task or cancel an active timer/cron."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("List, inspect status, wait on, send stdin to, or kill background tasks and schedules")
    }

    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "status", "wait", "send_input", "kill"],
                    "description": "'list' reports running tasks/schedules; the other actions operate on task_id."
                },
                "task_id": {
                    "type": "string",
                    "description": "Task ID (e.g. 'task-14'). Required for 'status', 'wait', 'send_input', and 'kill'."
                },
                "include_recent": {
                    "type": "boolean",
                    "description": "For 'list': include recently completed, failed, or cancelled tasks (default false)."
                },
                "input": {
                    "type": "string",
                    "description": "For 'send_input': text to write to the task's stdin. Include a trailing newline (\\n) when submitting a line."
                },
                "close_stdin": {
                    "type": "boolean",
                    "description": "For 'send_input': close stdin (send EOF) after writing input (default false)."
                }
            },
            "required": ["action"]
        })
    }

    fn preview_command(&self, params: &serde_json::Value) -> Option<String> {
        let action = params["action"].as_str()?;
        if action == "list" {
            return Some(if params["include_recent"].as_bool().unwrap_or(false) {
                "list (recent)".into()
            } else {
                "list".into()
            });
        }
        let task_id = params["task_id"].as_str()?;
        let short = short_task_id(task_id);
        match self.manager.summary(task_id) {
            Some(summary) => {
                let subject = summary
                    .description
                    .as_deref()
                    .filter(|d| !d.trim().is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| task_label(&summary.command));
                Some(format!("{action} {short} · {subject}"))
            }
            None => Some(format!("{action} {short}")),
        }
    }

    async fn execute(
        &self,
        params: serde_json::Value,
        ctx: ToolContext,
    ) -> Result<ToolResult, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let action = params["action"]
            .as_str()
            .ok_or_else(|| ToolError::InvalidArgs("missing 'action' parameter".into()))?;
        match action {
            "list" => self.execute_list(&params),
            "status" | "wait" | "send_input" | "kill" => {
                let task_id = params["task_id"].as_str().ok_or_else(|| {
                    ToolError::InvalidArgs(format!(
                        "missing 'task_id' parameter for manage_task action {action:?}; run action=\"list\" to get active task IDs"
                    ))
                })?;
                if action != "send_input" && params.get("input").is_some_and(|v| !v.is_null()) {
                    return Err(ToolError::InvalidArgs(format!(
                        "manage_task {action} action does not accept input"
                    )));
                }
                match action {
                    "status" => self.execute_status_or_wait("status", task_id, false, &ctx).await,
                    "wait" => self.execute_status_or_wait("wait", task_id, true, &ctx).await,
                    "send_input" => self.execute_send_input(task_id, &params).await,
                    "kill" => self.execute_kill(task_id, &ctx).await,
                    _ => unreachable!(),
                }
            }
            other => Err(ToolError::InvalidArgs(format!(
                "unknown manage_task action {other:?}: expected one of list, status, wait, send_input, kill"
            ))),
        }
    }
}
