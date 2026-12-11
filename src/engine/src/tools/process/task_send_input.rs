//! `task_send_input` tool: deliver stdin text (and optional EOF) to a running
//! background shell task, matching agy's `manage_task(Action="send_input")`.

use std::sync::Arc;

use async_trait::async_trait;

use super::manager::ProcessManager;
use super::types::task_label;
use crate::types::AgentTool;
use crate::types::Content;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

pub struct TaskSendInputTool {
    manager: Arc<ProcessManager>,
}

impl TaskSendInputTool {
    pub fn new(manager: Arc<ProcessManager>) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl AgentTool for TaskSendInputTool {
    fn name(&self) -> &str {
        "task_send_input"
    }

    fn label(&self) -> &str {
        "Send Task Input"
    }

    fn description(&self) -> &str {
        "Send stdin input (such as answering an interactive prompt like 'y\\n') to a running background shell task, and optionally close its stdin (EOF)."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Send stdin input to a running background command (e.g. to answer an interactive prompt)")
    }

    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "task_id": {
                    "type": "string",
                    "description": "Background shell task ID"
                },
                "input": {
                    "type": "string",
                    "description": "Text to write to the task's stdin. Include a trailing newline (\\n) when submitting a line to a prompt."
                },
                "close_stdin": {
                    "type": "boolean",
                    "description": "Close the task's stdin stream (send EOF) after writing input (default false)."
                }
            },
            "required": ["task_id"]
        })
    }

    async fn execute(
        &self,
        params: serde_json::Value,
        _ctx: ToolContext,
    ) -> Result<ToolResult, ToolError> {
        let task_id = params["task_id"]
            .as_str()
            .ok_or_else(|| ToolError::InvalidArgs("missing 'task_id' parameter".into()))?;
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
                "task_id": summary.task_id,
                "command": summary.command,
                "description": summary.description,
                "label": label,
                "bytes_written": input.len(),
                "close_stdin": close_stdin,
                "status": summary.status.as_str(),
                "is_daemon": summary.is_daemon,
            }),
            retention: Default::default(),
        })
    }
}
