//! `update_steps` progress checklist tool implementation.

use async_trait::async_trait;

use super::checklist::parse_steps_params;
use super::types::MAX_STEPS;
use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Retention;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

const DESCRIPTION: &str = "\
Shows the user a live checklist of the steps you are carrying out.

When to use:
- Call it once you have committed to an ordered list of 3 to 12 distinct steps for the current request, whatever their source: an approved plan, a list the user gave you, a skill's procedure, or steps you worked out yourself.
- Skip it for requests that take 1-2 steps, pure questions, and open-ended exploration where you cannot name the steps yet. Never invent steps just to fill the list.

How to use:
- Always send the full list. Each call replaces the previous one, so to re-plan, send the new list. Keep steps in the order you do them: when you split or add a step, put it where it happens, not at the end.
- Mark the step you are working on \"in_progress\"; the rest are \"pending\", \"done\", \"skipped\" or \"failed\". When you work on several steps at once (for example, parallel subagents), mark each of them \"in_progress\".
- Call it in parallel with the first tool call of a step, so it adds no extra turn: once at the start (first step in_progress), then each time you move on (mark the finished step done and the next one in_progress in the same call).
- When the last step is finished, call it once more with every step done before writing your final reply.
- Each time you mark a step done, tell the user in one or two sentences what you did and what comes next, in your message alongside that call.

Titles:
- Short and imperative (2-6 words), in plain words the user would use, e.g. \"Merge branch into main\".
- No numbers, IDs or labels from your plan (\"0.1\", \"Step 2:\", \"P0\"), and no code identifiers unless the user named them.
- Aim for 3 to 8 steps; group small tasks into one step rather than listing each.";

#[derive(Default)]
pub struct UpdateStepsTool;

impl UpdateStepsTool {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl AgentTool for UpdateStepsTool {
    fn name(&self) -> &str {
        "update_steps"
    }

    fn name_aliases(&self) -> Vec<(String, String)> {
        vec![("claude".into(), "UpdateSteps".into())]
    }

    fn label(&self) -> &str {
        "Update Steps"
    }

    fn description(&self) -> &str {
        DESCRIPTION
    }

    /// The checklist renders in the step tray, never as a call.
    fn takes_activity(&self) -> bool {
        false
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Update the live checklist of steps for multi-step tasks (3 to 12 steps)")
    }

    fn prompt_guidelines(&self) -> Vec<&str> {
        vec![
            "Keep the active checklist across mid-run user steering messages and background `<task-notification>` turns. If a message changes scope, order, or priorities, call {{update_steps}} in the same turn with the full revised list; if the user cancels or pivots away from the remaining plan, mark superseded steps skipped.",
        ]
    }

    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "maxItems": MAX_STEPS,
                    "description": "The full ordered list of steps (at most 12). Replaces any previous list.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": {
                                "type": "string",
                                "description": "Short imperative title of the step (2-6 words), e.g. 'Merge branch into main'."
                            },
                            "status": {
                                "type": "string",
                                "enum": ["pending", "in_progress", "done", "skipped", "failed"],
                                "description": "Current status of the step."
                            }
                        },
                        "required": ["title", "status"]
                    }
                }
            },
            "required": ["steps"]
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
        let normalized = parse_steps_params(&params)?;

        Ok(ToolResult {
            content: vec![Content::Text { text: "OK".into() }],
            details: serde_json::json!({
                "steps": normalized,
            }),
            retention: Retention::Normal,
        })
    }
}
