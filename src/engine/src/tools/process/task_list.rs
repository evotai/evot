use std::sync::Arc;

use async_trait::async_trait;

use super::ProcessManager;
use super::TaskKind;
use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Retention;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

pub struct TaskListTool {
    manager: Arc<ProcessManager>,
}

impl TaskListTool {
    pub fn new(manager: Arc<ProcessManager>) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl AgentTool for TaskListTool {
    fn name(&self) -> &str {
        "task_list"
    }

    fn name_aliases(&self) -> Vec<(String, String)> {
        vec![("claude".into(), "TaskList".into())]
    }

    fn label(&self) -> &str {
        "List Tasks"
    }

    fn description(&self) -> &str {
        "List running background commands and scheduled timers in this session (with task IDs, status, elapsed/remaining time, and output paths). Useful to check active work or recover task IDs after context compaction."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("List running background commands and scheduled timers")
    }

    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "include_recent": {
                    "type": "boolean",
                    "description": "Include recently completed, failed, or stopped tasks in addition to currently running tasks (default false)."
                }
            }
        })
    }

    async fn execute(
        &self,
        params: serde_json::Value,
        ctx: ToolContext,
    ) -> Result<ToolResult, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let include_recent = params["include_recent"].as_bool().unwrap_or(false);
        let mut summaries = self.manager.summaries();
        if !include_recent {
            summaries.retain(|s| !s.status.is_terminal());
        }
        // Newest-started first.
        summaries.sort_by(|a, b| {
            b.started_at_ms
                .cmp(&a.started_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });

        let text = if summaries.is_empty() {
            if include_recent {
                "No background tasks or scheduled timers in this session.".to_string()
            } else {
                "No background tasks or scheduled timers are currently running.".to_string()
            }
        } else {
            let mut lines = Vec::with_capacity(summaries.len());
            for summary in &summaries {
                let status = summary.status.as_str();
                let elapsed_s = summary.elapsed.as_secs();
                if summary.kind == TaskKind::Timer {
                    let rem = summary
                        .timer_duration
                        .map(|d| d.saturating_sub(summary.elapsed).as_secs())
                        .unwrap_or(0);
                    let cond = summary.timer_condition.as_deref().unwrap_or("never");
                    let prompt = summary.timer_prompt.as_deref().unwrap_or("");
                    lines.push(format!(
                        "- [timer] {} | status={} | {} ({}s remaining) | cancel_on={} | prompt={}",
                        summary.task_id, status, summary.command, rem, cond, prompt
                    ));
                } else {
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
            lines.join("\n")
        };

        let items = summaries
            .iter()
            .map(|s| {
                serde_json::json!({
                    "task_id": s.task_id,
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
                    "output_path": s.output_path,
                })
            })
            .collect::<Vec<_>>();

        Ok(ToolResult {
            content: vec![Content::Text { text }],
            details: serde_json::json!({
                "count": items.len(),
                "tasks": items,
            }),
            retention: Retention::Normal,
        })
    }
}
