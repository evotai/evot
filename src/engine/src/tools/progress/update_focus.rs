use async_trait::async_trait;

use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Retention;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

const DESCRIPTION: &str = "\
Updates the live status summary shown to the user while tool calls are collapsed.

Guidelines:
- Call this tool on multi-step tasks (3+ tool calls) to communicate your high-level goal instead of low-level per-tool activity. Skip it for simple replies or 1-2 tool lookups.
- Always call it in parallel alongside the first tool call of a new phase so it adds no extra turn latency.
- Call it again whenever you transition to a distinct new phase (e.g. from investigating code to editing files or running tests) so the displayed focus never goes stale.";

#[derive(Default)]
pub struct UpdateFocusTool;

impl UpdateFocusTool {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl AgentTool for UpdateFocusTool {
    fn name(&self) -> &str {
        "update_focus"
    }

    fn name_aliases(&self) -> Vec<(String, String)> {
        vec![("claude".into(), "UpdateFocus".into())]
    }

    fn label(&self) -> &str {
        "Update Focus"
    }

    fn description(&self) -> &str {
        DESCRIPTION
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Update the live status focus phrase shown to the user during multi-step tasks")
    }

    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "focus": {
                    "type": "string",
                    "description": "Concise present-participle phrase (3-8 words) describing the high-level task you are currently working on, e.g. 'Inspecting auth token refresh flow' or 'Running unit tests to verify fix'."
                }
            },
            "required": ["focus"]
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
        let focus = params["focus"]
            .as_str()
            .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidArgs("focus must be non-empty".into()))?;

        Ok(ToolResult {
            content: vec![Content::Text { text: "OK".into() }],
            details: serde_json::json!({
                "focus": focus,
            }),
            retention: Retention::Normal,
        })
    }
}
