//! Unified `schedule` tool for one-shot timers and session-scoped recurring
//! crons (matching agy's `ScheduleTool`). Replaces both `schedule_timer` and
//! the legacy CLI `/loop` harness.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::cron::format_cron_label;
use super::task_id::short_task_id;
use super::types::format_timer_label;
use super::types::StartSchedule;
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

pub struct ScheduleTool {
    manager: Arc<ProcessManager>,
}

impl ScheduleTool {
    pub fn new(manager: Arc<ProcessManager>) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl AgentTool for ScheduleTool {
    fn name(&self) -> &str {
        "schedule"
    }

    fn name_aliases(&self) -> Vec<(String, String)> {
        vec![("claude".into(), "Schedule".into())]
    }

    fn label(&self) -> &str {
        "Schedule"
    }

    fn description(&self) -> &str {
        "Schedule either a one-shot timer (`duration_seconds`) or a session-scoped recurring cron (`cron`) that wakes you with `prompt`.\n\n\
         NOTE: This tool runs as a background task and returns immediately; stop calling tools to end your turn and wait for notifications.\n\n\
         One-shot Timer (`duration_seconds`):\n\
         - `cancel_on`: 'never' (default), 'any' (cancel early silently if ANY background task finishes first), or '<task_id>' (cancel early silently if that specific task finishes first).\n\
         - When cancelled early, no separate cancellation notice is sent — the matching task completion notice is itself your wakeup.\n\
         - Active timers cannot overlap on conflicting `cancel_on` conditions ('any' or the same task_id).\n\n\
         Session Cron (`cron`):\n\
         - Standard 5-field cron expression (`minute hour day-of-month month day-of-week`, e.g. '*/5 * * * *') or @hourly/@daily/@weekly.\n\
         - `max_iterations`: optional cap on the number of triggers.\n\
         - `is_daemon`: leave false (default) while the cron drives your current task (e.g. polling CI/deploys until done); set true only for standing checks that should keep firing after your current task finishes.\n\
         - `exact_timing`: false by default (adds deterministic jitter); set true when exact wall-clock timing is required.\n\n\
         Use {{manage_task}}(action=\"kill\", task_id=\"...\") to cancel an active timer or cron. Never use a shell sleep command as a timer."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Schedule a non-blocking one-shot timer or session-scoped recurring cron wakeup")
    }

    fn prompt_guidelines(&self) -> Vec<&str> {
        vec![
            "Use {{schedule}} for liveness check-ins (`duration_seconds` with `cancel_on: 'any' | '<task_id>'`) or periodic session polling (`cron`) instead of blocking sleep commands; cancel active schedules with {{manage_task}}(action=\"kill\").",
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
                    "description": "One-shot timer delay in seconds (1 to 86400). Mutually exclusive with 'cron'."
                },
                "cron": {
                    "type": "string",
                    "description": "Standard 5-field cron expression (e.g. '*/5 * * * *') or @hourly/@daily/@weekly. Mutually exclusive with 'duration_seconds'."
                },
                "prompt": {
                    "type": "string",
                    "description": "Reminder or check-in instructions delivered to you when the timer or cron fires."
                },
                "cancel_on": {
                    "type": "string",
                    "description": "Timer only: 'never' (default), 'any', or a running background task_id."
                },
                "max_iterations": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Cron only: optional maximum number of triggers before stopping automatically."
                },
                "is_daemon": {
                    "type": "boolean",
                    "description": "Cron only: false (default) keeps the current task active until the cron ends; true marks a standing cron that keeps running after the current task finishes."
                },
                "exact_timing": {
                    "type": "boolean",
                    "description": "Cron only: false (default) applies deterministic jitter; true fires on the exact wall-clock boundary."
                }
            },
            "required": ["prompt"]
        })
    }

    fn preview_command(&self, params: &serde_json::Value) -> Option<String> {
        if let Some(secs) = params["duration_seconds"].as_u64() {
            let label = format_timer_label(Duration::from_secs(secs.max(1)));
            return match TimerCondition::parse(params["cancel_on"].as_str()) {
                TimerCondition::Never => Some(label),
                TimerCondition::Any => Some(format!("{label} (cancel on any)")),
                TimerCondition::TaskId(id) => {
                    let short = short_task_id(&id);
                    Some(format!("{label} (cancel on {short})"))
                }
            };
        }
        if let Some(expr) = params["cron"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let label = format_cron_label(expr);
            return Some(if params["is_daemon"].as_bool().unwrap_or(false) {
                format!("{label} · daemon")
            } else {
                label
            });
        }
        None
    }

    async fn execute(
        &self,
        params: serde_json::Value,
        ctx: ToolContext,
    ) -> Result<ToolResult, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let prompt = params["prompt"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidArgs("'prompt' must be a non-empty string".into()))?
            .to_string();

        let has_duration = params.get("duration_seconds").is_some_and(|v| !v.is_null());
        let has_cron = params
            .get("cron")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty());

        if has_duration && has_cron {
            return Err(ToolError::InvalidArgs(
                "specify either 'duration_seconds' (timer) or 'cron' (recurring), not both".into(),
            ));
        }
        if !has_duration && !has_cron {
            return Err(ToolError::InvalidArgs(
                "specify either 'duration_seconds' (timer) or 'cron' (recurring)".into(),
            ));
        }

        if has_duration {
            let duration_seconds = params["duration_seconds"].as_u64().ok_or_else(|| {
                ToolError::InvalidArgs("'duration_seconds' must be a positive integer".into())
            })?;
            if !(MIN_TIMER_SECS..=MAX_TIMER_SECS).contains(&duration_seconds) {
                return Err(ToolError::InvalidArgs(format!(
                    "'duration_seconds' must be between {MIN_TIMER_SECS} and {MAX_TIMER_SECS}"
                )));
            }
            let condition = TimerCondition::parse(params["cancel_on"].as_str());
            let duration = Duration::from_secs(duration_seconds);
            let task_id = self.manager.start_schedule(StartSchedule::Timer {
                duration,
                prompt: prompt.clone(),
                condition: condition.clone(),
                step_index: ctx.step_index,
            })?;
            let summary = self.manager.summary(&task_id);
            let step_index = summary.as_ref().and_then(|s| s.step_index);
            let resolved_cond = summary
                .as_ref()
                .and_then(|s| s.timer_condition.clone())
                .unwrap_or_else(|| condition.as_str().to_string());
            let label = format_timer_label(duration);
            let cancel_clause = match resolved_cond.as_str() {
                "never" => String::new(),
                "any" => " (cancels early if any background task finishes)".into(),
                id => format!(" (cancels early if task {} finishes)", short_task_id(id)),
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
                    "step_index": step_index,
                    "kind": "timer",
                    "command": label,
                    "duration_seconds": duration_seconds,
                    "cancel_on": resolved_cond,
                    "prompt": prompt,
                    "status": "running",
                }),
                retention: Retention::Normal,
            })
        } else {
            let expression = params["cron"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_string();
            let max_iterations = match params.get("max_iterations") {
                None | Some(serde_json::Value::Null) => None,
                Some(v) => {
                    let n = v.as_u64().ok_or_else(|| {
                        ToolError::InvalidArgs("'max_iterations' must be a positive integer".into())
                    })?;
                    if n == 0 || n > u32::MAX as u64 {
                        return Err(ToolError::InvalidArgs(
                            "'max_iterations' must be a positive integer".into(),
                        ));
                    }
                    Some(n as u32)
                }
            };
            let is_daemon = params["is_daemon"].as_bool().unwrap_or(false);
            let exact_timing = params["exact_timing"].as_bool().unwrap_or(false);

            let task_id = self.manager.start_schedule(StartSchedule::Cron {
                expression: expression.clone(),
                prompt: prompt.clone(),
                max_iterations,
                is_daemon,
                exact_timing,
                step_index: ctx.step_index,
            })?;
            let summary = self.manager.summary(&task_id);
            let step_index = summary.as_ref().and_then(|s| s.step_index);
            let next_fire_at_ms = summary.as_ref().and_then(|s| s.next_fire_at_ms);
            let label = format_cron_label(&expression);
            let mode = if is_daemon { "daemon" } else { "active" };
            let limit_clause = max_iterations
                .map(|m| format!(", max {m} iterations"))
                .unwrap_or_default();

            Ok(ToolResult {
                content: vec![Content::Text {
                    text: format!(
                        "Scheduled {label} (task_id: {task_id}, mode: {mode}{limit_clause}). \
                         This call returns immediately; stop calling tools to end your turn and wait for notifications."
                    ),
                }],
                details: serde_json::json!({
                    "task_id": task_id,
                    "step_index": step_index,
                    "kind": "cron",
                    "command": label,
                    "cron": expression,
                    "is_daemon": is_daemon,
                    "exact_timing": exact_timing,
                    "max_iterations": max_iterations,
                    "next_fire_at_ms": next_fire_at_ms,
                    "prompt": prompt,
                    "status": "running",
                }),
                retention: Retention::Normal,
            })
        }
    }
}
