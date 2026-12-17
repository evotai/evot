//! Unified `schedule` tool for one-shot timers and session-scoped recurring
//! crons (matching agy's `ScheduleTool`). Replaces both `schedule_timer` and
//! the legacy CLI `/loop` harness.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::cron::format_cron_label;
use super::cron::format_fire_time_ms;
use super::cron::format_remaining_duration;
use super::cron::CronSchedule;
use super::task_id::short_task_id;
use super::types::format_timer_label;
use super::types::now_epoch_ms;
use super::types::StartSchedule;
use super::types::StartScheduleOutcome;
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
        "Schedule a one-shot timer (`duration_seconds`) or a recurring cron job (`cron`) that notifies you via `prompt`. This tool call runs as a background task and returns immediately; end your turn (call no more tools) to wait for notifications. A timer with a `cancel_on` condition is cancelled early by a matching message, which is itself your wakeup. Set `is_daemon` only for a cron that should keep firing after the current task is done. Set `exact_timing` only when a cron must fire at the exact wall-clock time without jitter. Use the `{{manage_task}}` tool to cancel active schedules, and never use a shell sleep command as a timer."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Schedule a non-blocking one-shot timer or session-scoped recurring cron wakeup")
    }

    fn prompt_guidelines(&self) -> Vec<&str> {
        vec![
            "Use {{schedule}} for liveness check-ins (`duration_seconds` with `cancel_on: 'any' | '<sender_id>'`) or periodic session polling/automation (`cron`) instead of blocking sleep commands; cancel active schedules with {{manage_task}}(action=\"kill\").",
            "Recommend `/schedule` when the user wants to run an instruction on a recurring schedule or set a one-time timer.",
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
                    "description": "Seconds to wait for a one-shot timer. Mutually exclusive with 'cron'."
                },
                "cron": {
                    "type": "string",
                    "description": "Standard 5-field cron expression for a recurring schedule (e.g. '*/5 * * * *' for every 5 minutes, optionally prefixed with 'CRON_TZ=<IANA zone> ') or @hourly/@daily/@weekly/@monthly. Mutually exclusive with 'duration_seconds'."
                },
                "prompt": {
                    "type": "string",
                    "description": "Message sent to you as a high-priority notification when the timer or cron fires."
                },
                "cancel_on": {
                    "type": "string",
                    "description": "Timer only. Cancels the timer early when a matching message arrives: 'never' (default), 'any' (any message), or a sender ID (a message from that subagent or background task)."
                },
                "max_iterations": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Cron only. Maximum number of triggers before the schedule stops; defaults to unlimited."
                },
                "is_daemon": {
                    "type": "boolean",
                    "description": "Cron only. Set true only for an independent standing job that should keep firing after the current task is done."
                },
                "exact_timing": {
                    "type": "boolean",
                    "description": "Cron only. Set true only when the user explicitly requires the schedule to fire at the exact wall-clock time without jitter. Leave false (the default) for polling, monitoring, or periodic tasks so triggers are jittered to avoid load spikes."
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
            let label = format_timer_label(duration);
            let task_id = match self
                .manager
                .start_schedule_with_outcome(StartSchedule::Timer {
                    duration,
                    prompt: prompt.clone(),
                    condition: condition.clone(),
                    step_index: ctx.step_index,
                })? {
                StartScheduleOutcome::Scheduled { task_id } => task_id,
                StartScheduleOutcome::CancelledEarly { reason } => {
                    let message = reason.format_message();
                    return Ok(ToolResult {
                        content: vec![Content::Text { text: message }],
                        details: serde_json::json!({
                            "step_index": ctx.step_index,
                            "kind": "timer",
                            "command": label,
                            "duration_seconds": duration_seconds,
                            "cancel_on": condition.as_str(),
                            "prompt": prompt,
                            "started_at_ms": now_epoch_ms(),
                            "cancelled_early": true,
                            "status": "cancelled_early",
                        }),
                        retention: Retention::Normal,
                    });
                }
            };
            let summary = self.manager.summary(&task_id);
            let step_index = summary.as_ref().and_then(|s| s.step_index);
            let next_fire_at_ms = summary.as_ref().and_then(|s| s.next_fire_at_ms);
            let resolved_cond = summary
                .as_ref()
                .and_then(|s| s.timer_condition.clone())
                .unwrap_or_else(|| condition.as_str().to_string());
            let fire_line = next_fire_at_ms
                .map(|ms| {
                    format!(
                        "{} (in {})",
                        format_fire_time_ms(ms, None),
                        format_remaining_duration(duration)
                    )
                })
                .unwrap_or_else(|| format!("in {}", format_remaining_duration(duration)));
            let early_term = match resolved_cond.as_str() {
                "never" => "never".to_string(),
                "any" => "any (cancels early if any background task finishes)".to_string(),
                id => format!(
                    "{} (cancels early if task {} finishes)",
                    id,
                    short_task_id(id)
                ),
            };

            Ok(ToolResult {
                content: vec![Content::Text {
                    text: format!(
                        "Successfully scheduled one-shot timer.\n\
                         Task ID: {task_id}\n\
                         Expected to fire at: {fire_line}\n\
                         Prompt: {prompt}\n\
                         Early Termination: {early_term}\n\n\
                         YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work (if any) or, B) simply update the user with a short message (confirming the schedule) and end the turn. DO NOTHING ELSE."
                    ),
                }],
                details: serde_json::json!({
                    "task_id": task_id,
                    "step_index": step_index,
                    "kind": "timer",
                    "command": label,
                    "duration_seconds": duration_seconds,
                    "started_at_ms": summary.as_ref().map(|s| s.started_at_ms).unwrap_or_else(now_epoch_ms),
                    "next_fire_at_ms": next_fire_at_ms,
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
            let tz_name = CronSchedule::parse(&expression)
                .ok()
                .and_then(|c| c.timezone_name().map(str::to_string));
            let label = format_cron_label(&expression);
            let mode = if is_daemon { "daemon" } else { "active" };
            let limit_clause = max_iterations
                .map(|m| format!(", max {m} iterations"))
                .unwrap_or_default();
            let now = now_epoch_ms();
            let next_line = next_fire_at_ms
                .map(|ms| {
                    let rem = Duration::from_millis(ms.saturating_sub(now));
                    format!(
                        "{} (in {})",
                        format_fire_time_ms(ms, tz_name.as_deref()),
                        format_remaining_duration(rem)
                    )
                })
                .unwrap_or_else(|| "scheduled".to_string());

            Ok(ToolResult {
                content: vec![Content::Text {
                    text: format!(
                        "Successfully scheduled cron job.\n\
                         Task ID: {task_id}\n\
                         Cron Expression: {expression} ({mode}{limit_clause})\n\
                         Next fire time: {next_line}\n\
                         Prompt: {prompt}\n\n\
                         YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work (if any) or, B) simply update the user with a short message (confirming the schedule) and end the turn. DO NOTHING ELSE."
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
                    "started_at_ms": summary.as_ref().map(|s| s.started_at_ms).unwrap_or(now),
                    "next_fire_at_ms": next_fire_at_ms,
                    "prompt": prompt,
                    "status": "running",
                }),
                retention: Retention::Normal,
            })
        }
    }
}
