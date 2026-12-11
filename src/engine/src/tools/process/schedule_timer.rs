use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::types::format_timer_label;
use super::types::StartTimer;
use super::types::TimerCondition;
use super::ProcessManager;
use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Retention;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

const MIN_TIMER_SECS: u64 = 1;
const MAX_TIMER_SECS: u64 = 24 * 60 * 60;

pub struct ScheduleTimerTool {
    manager: Arc<ProcessManager>,
}

impl ScheduleTimerTool {
    pub fn new(manager: Arc<ProcessManager>) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl AgentTool for ScheduleTimerTool {
    fn name(&self) -> &str {
        "schedule_timer"
    }

    fn name_aliases(&self) -> Vec<(String, String)> {
        vec![("claude".into(), "ScheduleTimer".into())]
    }

    fn label(&self) -> &str {
        "Schedule Timer"
    }

    fn description(&self) -> &str {
        "Schedule a one-shot timer that sends a wakeup notification in the background.\n\n\
         NOTE: This tool call returns immediately and does not pause execution. To wait for the timer to fire, stop calling tools to end your turn.\n\n\
         You can control early termination behavior using cancel_on:\n\
         - 'never' (default): The timer will always fire after duration_seconds, unless explicitly cancelled.\n\
         - 'any': The timer will be cancelled early if ANY background task finishes before the duration. Useful when multiple background tasks are running and you want to wait for any update, with a guarantee that you won't be idle forever if they stall.\n\
         - <task_id>: The timer will be cancelled early if that specific background task finishes before the duration.\n\n\
         When a timer is cancelled early, no separate cancellation notification is sent — the task completion notification is itself your wakeup.\n\
         You cannot have multiple concurrently active timers that would early-terminate on the same task_id or 'any'. Rely on the existing timer or cancel it with task_stop first."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Schedule a non-blocking one-shot wakeup timer (with optional early cancel on background task completion)")
    }

    fn prompt_guidelines(&self) -> Vec<&str> {
        vec![
            "Use {{schedule_timer}} for liveness check-ins on long-running background commands (e.g. cancel_on: 'any' or '<task_id>') instead of running a blocking sleep command; cancel it with {{task_stop}} if no longer needed.",
        ]
    }

    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "duration_seconds": {
                    "type": "integer",
                    "minimum": MIN_TIMER_SECS,
                    "maximum": MAX_TIMER_SECS,
                    "description": "Delay in seconds before the timer fires (1 to 86400)."
                },
                "prompt": {
                    "type": "string",
                    "description": "Reminder or check-in instructions delivered to you when the timer expires."
                },
                "cancel_on": {
                    "type": "string",
                    "description": "Early cancellation condition: 'never' (default), 'any' (cancel if any background task finishes first), or a running background task_id."
                }
            },
            "required": ["duration_seconds", "prompt"]
        })
    }

    fn preview_command(&self, params: &serde_json::Value) -> Option<String> {
        let secs = params["duration_seconds"].as_u64()?;
        let label = format_timer_label(Duration::from_secs(secs.max(1)));
        match TimerCondition::parse(params["cancel_on"].as_str()) {
            TimerCondition::Never => Some(label),
            TimerCondition::Any => Some(format!("{label} (cancel on any)")),
            TimerCondition::TaskId(id) => {
                let short = &id[..id.len().min(8)];
                Some(format!("{label} (cancel on {short})"))
            }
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
        let duration_seconds = params["duration_seconds"].as_u64().ok_or_else(|| {
            ToolError::InvalidArgs("'duration_seconds' must be a positive integer".into())
        })?;
        if !(MIN_TIMER_SECS..=MAX_TIMER_SECS).contains(&duration_seconds) {
            return Err(ToolError::InvalidArgs(format!(
                "'duration_seconds' must be between {MIN_TIMER_SECS} and {MAX_TIMER_SECS}"
            )));
        }
        let prompt = params["prompt"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidArgs("'prompt' must be a non-empty string".into()))?
            .to_string();
        let condition = TimerCondition::parse(params["cancel_on"].as_str());
        let duration = Duration::from_secs(duration_seconds);

        let task_id = self.manager.start_timer(StartTimer {
            duration,
            prompt: prompt.clone(),
            condition: condition.clone(),
        })?;
        let label = format_timer_label(duration);
        let cancel_clause = match &condition {
            TimerCondition::Never => String::new(),
            TimerCondition::Any => " (cancels early if any background task finishes)".into(),
            TimerCondition::TaskId(id) => format!(" (cancels early if task {id} finishes)"),
        };

        Ok(ToolResult {
            content: vec![Content::Text {
                text: format!(
                    "Scheduled {label} (task_id: {task_id}){cancel_clause}. \
                     This call returns immediately; stop calling tools to end your turn and wait for it."
                ),
            }],
            details: serde_json::json!({
                "task_id": task_id,
                "kind": "timer",
                "command": label,
                "duration_seconds": duration_seconds,
                "cancel_on": condition.as_str(),
                "prompt": prompt,
                "status": "running",
            }),
            retention: Retention::Normal,
        })
    }
}
