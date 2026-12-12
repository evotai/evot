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
        "Schedule either a one-shot timer (`duration_seconds`) or a session-scoped recurring cron (`cron`) that notifies you via `prompt`.\n\n\
         NOTE: This tool runs as a background task and returns immediately; end your turn (call no more tools) to wait for notifications.\n\n\
         Modes:\n\
         1. **One-shot timer** (`duration_seconds`): Set a timer for a specified delay (prefer this over cron for finite waits like checking a PR review or build, because you can adapt the delay per check and it stops automatically). Control early termination with `cancel_on`:\n\
         - `'never'` (default): unconditionally waits until expiry unless explicitly cancelled.\n\
         - `'any'`: cancelled early silently if ANY background task message arrives first.\n\
         - `'<task_id>'`: cancelled early silently if that specific background task finishes first.\n\
         When cancelled early, no separate cancellation notice is sent — the matching message is itself your wakeup. Active timers cannot overlap on conflicting `cancel_on` conditions ('any' or the same task_id).\n\n\
         2. **Recurring cron** (`cron`): Standard 5-field cron expression (`minute hour day-of-month month day-of-week`, e.g. `'*/5 * * * *'`) or `@hourly`/`@daily`/`@weekly`/`@monthly`. Prefix with `CRON_TZ=<IANA zone> ` (e.g. `'CRON_TZ=Asia/Shanghai 0 9 * * *'`) to schedule in a specific timezone; otherwise uses local time.\n\
         - `max_iterations`: optional cap on the number of triggers before stopping automatically.\n\
         - `is_daemon`: leave false (default) when the cron is how your current task makes progress (polling a deploy, heartbeat/liveness, reminders) so the task stays active until the cron ends; set true only for an independent standing job that should keep firing after your current task is done (e.g. a recurring summary report or standing maintenance check).\n\
         - `exact_timing`: false by default (adds deterministic jitter to avoid load spikes); set true only when the user explicitly requires firing on the exact wall-clock boundary.\n\n\
         Examples:\n\
         - Check a pending PR review in 2 minutes (adaptive one-shot wait): `duration_seconds=120, prompt=\"Check PR review status\"`\n\
         - Poll deployment status every 5 minutes until it passes: `cron=\"*/5 * * * *\", prompt=\"Check deployment status and report progress\", is_daemon=false`\n\
         - Run a health check every hour, up to 3 times: `cron=\"0 * * * *\", max_iterations=3, prompt=\"Run health check and report results\", is_daemon=false`\n\
         - Daily 9am summary report in a specific timezone: `cron=\"CRON_TZ=Asia/Shanghai 0 9 * * *\", prompt=\"Summarize issues from the last 24h\", is_daemon=true`\n\n\
         Use {{manage_task}}(action=\"kill\", task_id=\"...\") to cancel active schedules, and never use a shell sleep command as a timer."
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
                    "description": "Standard 5-field cron expression (e.g. '*/5 * * * *', optionally prefixed with 'CRON_TZ=<IANA zone> ') or @hourly/@daily/@weekly/@monthly. Mutually exclusive with 'duration_seconds'."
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
            let next_fire_at_ms = summary.as_ref().and_then(|s| s.next_fire_at_ms);
            let resolved_cond = summary
                .as_ref()
                .and_then(|s| s.timer_condition.clone())
                .unwrap_or_else(|| condition.as_str().to_string());
            let label = format_timer_label(duration);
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
                        "Successfully scheduled one-shot timer ({label}, task_id: {task_id}).\n\
                         Expected to fire at: {fire_line}\n\
                         Prompt: {prompt}\n\
                         Early Termination: {early_term}\n\
                         This call returns immediately; stop calling tools to end your turn and wait for notifications."
                    ),
                }],
                details: serde_json::json!({
                    "task_id": task_id,
                    "step_index": step_index,
                    "kind": "timer",
                    "command": label,
                    "duration_seconds": duration_seconds,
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
                        "\nNext fire at: {} (in {})",
                        format_fire_time_ms(ms, tz_name.as_deref()),
                        format_remaining_duration(rem)
                    )
                })
                .unwrap_or_default();

            Ok(ToolResult {
                content: vec![Content::Text {
                    text: format!(
                        "Successfully scheduled {label} (task_id: {task_id}, mode: {mode}{limit_clause}).{next_line}\n\
                         Prompt: {prompt}\n\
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
