//! Session-scoped Subagent registry and tools (`invoke_subagent`,
//! `manage_subagents`) with automatic `IdleSubagentGuard` parent reporting.
//!
//! Mirrors agy's `InvokeSubagent` / `ManageSubagents` / `IdleSubagentGuardStopHook`:
//! - Child subagents run asynchronously in isolated contexts (clean by default,
//!   or forked from parent history when `fork_context: true`).
//! - Child subagents never receive subagent-spawning tools (preventing recursion)
//!   and are bounded by a turn limit.
//! - Completion, failure, or silent-idle termination always publishes a
//!   structured `<task-notification>` onto the parent session's `ProcessManager`
//!   message bus, waking the parent and early-cancelling any matching
//!   `schedule(cancel_on="<subagent_id>" | "any")` timer.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use evot_engine::context::ContextConfig;
use evot_engine::context::ExecutionLimits;
use evot_engine::provider::StreamProvider;
use evot_engine::tools::BashTool;
use evot_engine::tools::EditFileTool;
use evot_engine::tools::GlobTool;
use evot_engine::tools::GrepTool;
use evot_engine::tools::ProcessManager;
use evot_engine::tools::ReadFileTool;
use evot_engine::tools::SearchTool;
use evot_engine::tools::SearchTranscriptTool;
use evot_engine::tools::WriteFileTool;
use evot_engine::AgentEvent;
use evot_engine::AgentMessage;
use evot_engine::AgentTool;
use evot_engine::Content;
use evot_engine::Message;
use evot_engine::PathGuard;
use evot_engine::Retention;
use evot_engine::StopReason;
use evot_engine::ToolContext;
use evot_engine::ToolError;
use evot_engine::ToolResult;
use parking_lot::Mutex;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::conf::LlmConfig;

const MAX_CONCURRENT_SUBAGENTS: usize = 8;
const MAX_SUBAGENT_TURNS: usize = 25;
const MAX_REPORT_BYTES: usize = 8 * 1024;
const SUBAGENT_SYSTEM_PROMPT: &str = "\
You are a focused subagent dispatched by a parent coding agent to execute a specific \
subtask autonomously.\n\n\
Rules:\n\
- Complete the assigned task thoroughly using your available tools.\n\
- Be concise and factual in your final response: report concrete findings, file paths, \
line numbers, commands run, and verification outcomes.\n\
- Your final assistant response is automatically delivered back to the parent agent.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubagentStatus {
    Running,
    Completed,
    Failed,
    Killed,
}

impl SubagentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Killed => "killed",
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Running)
    }
}

struct SubagentEntry {
    id: String,
    description: String,
    readonly: bool,
    forked: bool,
    started_at: Instant,
    finished_at: Option<Instant>,
    status: SubagentStatus,
    output: Option<String>,
    error: Option<String>,
    cancel: CancellationToken,
}

#[derive(Clone)]
pub(crate) struct SubagentSpawnContext {
    pub llm: LlmConfig,
    pub provider_override: Option<Arc<dyn StreamProvider>>,
    pub cwd: PathBuf,
    pub session_dir: Option<PathBuf>,
    pub parent_history: Arc<Vec<AgentMessage>>,
    pub process_manager: Arc<ProcessManager>,
    pub envs: Vec<(String, String)>,
}

/// Per-session registry of spawned subagents.
pub(crate) struct SessionSubagents {
    next_seq: AtomicU64,
    entries: Mutex<HashMap<String, SubagentEntry>>,
}

impl SessionSubagents {
    fn new() -> Self {
        Self {
            next_seq: AtomicU64::new(1),
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn cancel_all(&self) {
        for entry in self.entries.lock().values() {
            entry.cancel.cancel();
        }
    }

    fn running_count(&self) -> usize {
        self.entries
            .lock()
            .values()
            .filter(|e| e.status == SubagentStatus::Running)
            .count()
    }
}

#[derive(Default)]
pub struct SubagentRegistry {
    sessions: Mutex<HashMap<String, Arc<SessionSubagents>>>,
}

impl Drop for SubagentRegistry {
    fn drop(&mut self) {
        for session in self.sessions.lock().values() {
            session.cancel_all();
        }
    }
}

impl SubagentRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn for_session(&self, session_id: &str) -> Arc<SessionSubagents> {
        let mut sessions = self.sessions.lock();
        sessions
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(SessionSubagents::new()))
            .clone()
    }
}

pub(crate) struct InvokeSubagentTool {
    registry: Arc<SessionSubagents>,
    spawn_ctx: SubagentSpawnContext,
}

impl InvokeSubagentTool {
    pub(crate) fn new(registry: Arc<SessionSubagents>, spawn_ctx: SubagentSpawnContext) -> Self {
        Self {
            registry,
            spawn_ctx,
        }
    }
}

#[async_trait]
impl AgentTool for InvokeSubagentTool {
    fn name(&self) -> &str {
        "invoke_subagent"
    }

    fn label(&self) -> &str {
        "Invoke subagent"
    }

    fn description(&self) -> &str {
        "Spawn an asynchronous subagent with an isolated context window to investigate \
         a codebase area, run focused analysis, or execute a self-contained subtask in parallel.\n\n\
         - Returns immediately with `subagent_id`; end your turn (or work on independent tasks) \
           and the subagent's report will arrive automatically as a `<task-notification>`.\n\
         - `readonly`: true by default (read/grep/glob/search/search_transcript only); set false \
           only when the subagent must run shell commands or edit files.\n\
         - `fork_context`: false by default (clean context to save tokens); set true only when \
           the subtask depends on prior reasoning in this conversation.\n\
         - Use `manage_subagents` to inspect or cancel running subagents, or `schedule(cancel_on=\"<subagent_id>\")` \
           to arm a timeout check-in that cancels automatically when the subagent reports back."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Spawn an isolated background subagent for parallel exploration or self-contained subtasks")
    }

    fn parameters_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "description": {
                    "type": "string",
                    "description": "Short 3-8 word summary of the subtask."
                },
                "prompt": {
                    "type": "string",
                    "description": "Complete self-contained instructions for the subagent."
                },
                "readonly": {
                    "type": "boolean",
                    "description": "True (default) restricts the subagent to read/search tools; false allows bash/edit/write."
                },
                "fork_context": {
                    "type": "boolean",
                    "description": "If true, forks the parent conversation history up to this point (default: false)."
                }
            },
            "required": ["description", "prompt"]
        })
    }

    fn preview_command(&self, params: &Value) -> Option<String> {
        params["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }

    async fn execute(&self, params: Value, ctx: ToolContext) -> Result<ToolResult, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let description = params["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ToolError::InvalidArgs("'description' must be a non-empty string".into())
            })?
            .to_string();
        let prompt = params["prompt"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidArgs("'prompt' must be a non-empty string".into()))?
            .to_string();
        let readonly = params["readonly"].as_bool().unwrap_or(true);
        let fork_context = params["fork_context"].as_bool().unwrap_or(false);

        if self.registry.running_count() >= MAX_CONCURRENT_SUBAGENTS {
            return Err(ToolError::Failed(format!(
                "Too many running subagents (limit: {MAX_CONCURRENT_SUBAGENTS}). \
                 Wait for one to finish or cancel one with manage_subagents(action=\"kill\")."
            )));
        }

        let num = ctx
            .step_index
            .unwrap_or_else(|| self.registry.next_seq.fetch_add(1, Ordering::AcqRel));
        let mut subagent_id = format!("subagent-{num}");
        let cancel = CancellationToken::new();
        {
            let mut entries = self.registry.entries.lock();
            while entries.contains_key(&subagent_id) {
                let extra = self.registry.next_seq.fetch_add(1, Ordering::AcqRel);
                subagent_id = format!("subagent-{num}-{extra}");
            }
            entries.insert(subagent_id.clone(), SubagentEntry {
                id: subagent_id.clone(),
                description: description.clone(),
                readonly,
                forked: fork_context,
                started_at: Instant::now(),
                finished_at: None,
                status: SubagentStatus::Running,
                output: None,
                error: None,
                cancel: cancel.clone(),
            });
        }

        self.spawn_ctx
            .process_manager
            .register_external_sender(subagent_id.clone(), description.clone());

        let registry = Arc::clone(&self.registry);
        let spawn_ctx = self.spawn_ctx.clone();
        let id_for_task = subagent_id.clone();
        let desc_for_task = description.clone();
        tokio::spawn(async move {
            run_subagent_task(
                registry,
                spawn_ctx,
                id_for_task,
                desc_for_task,
                prompt,
                readonly,
                fork_context,
                cancel,
            )
            .await;
        });

        let mode = if readonly { "readonly" } else { "coding" };
        let ctx_note = if fork_context { "forked" } else { "clean" };
        Ok(ToolResult {
            content: vec![Content::Text {
                text: format!(
                    "Spawned subagent `{subagent_id}` ({mode}, {ctx_note} context): {description}\n\
                     It is running asynchronously. Stop calling tools (or continue independent work) — \
                     its report will arrive automatically as a `<task-notification>`."
                ),
            }],
            details: serde_json::json!({
                "subagent_id": subagent_id,
                "description": description,
                "readonly": readonly,
                "fork_context": fork_context,
                "status": "running",
            }),
            retention: Retention::Normal,
        })
    }
}

pub(crate) struct ManageSubagentsTool {
    registry: Arc<SessionSubagents>,
    process_manager: Arc<ProcessManager>,
}

impl ManageSubagentsTool {
    pub(crate) fn new(
        registry: Arc<SessionSubagents>,
        process_manager: Arc<ProcessManager>,
    ) -> Self {
        Self {
            registry,
            process_manager,
        }
    }
}

#[async_trait]
impl AgentTool for ManageSubagentsTool {
    fn name(&self) -> &str {
        "manage_subagents"
    }

    fn label(&self) -> &str {
        "Manage subagents"
    }

    fn description(&self) -> &str {
        "Inspect or stop subagents spawned in this session (`list`, `status`, `kill`)."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("List, inspect status of, or cancel subagents spawned in this session")
    }

    fn parameters_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "status", "kill"],
                    "description": "'list' shows all session subagents; 'status' and 'kill' require subagent_id."
                },
                "subagent_id": {
                    "type": "string",
                    "description": "Target subagent ID (e.g. 'subagent-14'). Required for 'status' and 'kill'."
                }
            },
            "required": ["action"]
        })
    }

    fn preview_command(&self, params: &Value) -> Option<String> {
        let action = params["action"].as_str()?;
        match params["subagent_id"].as_str().filter(|s| !s.is_empty()) {
            Some(id) => Some(format!("{action} {id}")),
            None => Some(action.to_string()),
        }
    }

    async fn execute(&self, params: Value, ctx: ToolContext) -> Result<ToolResult, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let action = params["action"].as_str().ok_or_else(|| {
            ToolError::InvalidArgs("'action' must be one of list, status, kill".into())
        })?;
        match action {
            "list" => {
                let entries = self.registry.entries.lock();
                if entries.is_empty() {
                    return Ok(ToolResult {
                        content: vec![Content::Text {
                            text: "No subagents have been spawned in this session.".into(),
                        }],
                        details: serde_json::json!({ "action": "list", "count": 0, "subagents": [] }),
                        retention: Retention::Normal,
                    });
                }
                let mut rows: Vec<&SubagentEntry> = entries.values().collect();
                rows.sort_by_key(|e| e.started_at);
                let mut lines = Vec::with_capacity(rows.len());
                let mut items = Vec::with_capacity(rows.len());
                for entry in rows {
                    let elapsed = entry
                        .finished_at
                        .unwrap_or_else(Instant::now)
                        .saturating_duration_since(entry.started_at)
                        .as_secs();
                    let mode = if entry.readonly { "readonly" } else { "coding" };
                    lines.push(format!(
                        "- [subagent/{mode}] {} | status={} | elapsed={}s | {}",
                        entry.id,
                        entry.status.as_str(),
                        elapsed,
                        entry.description
                    ));
                    items.push(serde_json::json!({
                        "subagent_id": entry.id,
                        "status": entry.status.as_str(),
                        "readonly": entry.readonly,
                        "fork_context": entry.forked,
                        "elapsed_secs": elapsed,
                        "description": entry.description,
                    }));
                }
                Ok(ToolResult {
                    content: vec![Content::Text {
                        text: lines.join("\n"),
                    }],
                    details: serde_json::json!({
                        "action": "list",
                        "count": items.len(),
                        "subagents": items,
                    }),
                    retention: Retention::Normal,
                })
            }
            "status" => {
                let id = params["subagent_id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        ToolError::InvalidArgs("'subagent_id' is required for status".into())
                    })?;
                let entries = self.registry.entries.lock();
                let entry = entries
                    .get(id)
                    .ok_or_else(|| ToolError::Failed(format!("Unknown subagent: {id}")))?;
                let elapsed = entry
                    .finished_at
                    .unwrap_or_else(Instant::now)
                    .saturating_duration_since(entry.started_at)
                    .as_secs();
                let mut text = format!(
                    "Subagent ID: {}\nStatus: {}\nDescription: {}\nElapsed: {}s",
                    entry.id,
                    entry.status.as_str(),
                    entry.description,
                    elapsed
                );
                if let Some(err) = &entry.error {
                    text.push_str(&format!("\nError: {err}"));
                }
                if let Some(out) = &entry.output {
                    text.push_str(&format!("\nResponse:\n{out}"));
                }
                Ok(ToolResult {
                    content: vec![Content::Text { text }],
                    details: serde_json::json!({
                        "action": "status",
                        "subagent_id": entry.id,
                        "status": entry.status.as_str(),
                        "elapsed_secs": elapsed,
                    }),
                    retention: Retention::Normal,
                })
            }
            "kill" => {
                let id = params["subagent_id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        ToolError::InvalidArgs("'subagent_id' is required for kill".into())
                    })?;
                let mut entries = self.registry.entries.lock();
                let entry = entries
                    .get_mut(id)
                    .ok_or_else(|| ToolError::Failed(format!("Unknown subagent: {id}")))?;
                if entry.status.is_terminal() {
                    return Ok(ToolResult {
                        content: vec![Content::Text {
                            text: format!(
                                "Subagent `{id}` already finished with status {}.",
                                entry.status.as_str()
                            ),
                        }],
                        details: serde_json::json!({
                            "action": "kill",
                            "subagent_id": id,
                            "status": entry.status.as_str(),
                        }),
                        retention: Retention::Normal,
                    });
                }
                entry.cancel.cancel();
                entry.status = SubagentStatus::Killed;
                entry.finished_at = Some(Instant::now());
                drop(entries);
                self.process_manager.unregister_external_sender(id);
                Ok(ToolResult {
                    content: vec![Content::Text {
                        text: format!("Subagent `{id}` cancelled."),
                    }],
                    details: serde_json::json!({
                        "action": "kill",
                        "subagent_id": id,
                        "status": "killed",
                    }),
                    retention: Retention::Normal,
                })
            }
            other => Err(ToolError::InvalidArgs(format!(
                "unknown manage_subagents action {other:?}; expected list, status, or kill"
            ))),
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_subagent_task(
    registry: Arc<SessionSubagents>,
    spawn_ctx: SubagentSpawnContext,
    subagent_id: String,
    description: String,
    prompt: String,
    readonly: bool,
    fork_context: bool,
    cancel: CancellationToken,
) {
    let tools = build_subagent_tools(readonly, &spawn_ctx);
    let llm = spawn_ctx.llm.clone();
    let provider = crate::agent::models::transport::for_run(
        &llm.protocol,
        spawn_ctx.provider_override.clone(),
    );
    let provider = crate::auth::recovery::with_recovery(provider, &llm.provider, &llm.model_config);
    let context_config = ContextConfig::from_model(&llm.model_config, llm.thinking_level);
    let prior_messages = if fork_context {
        (*spawn_ctx.parent_history).clone()
    } else {
        Vec::new()
    };

    let system_prompt = format!(
        "{SUBAGENT_SYSTEM_PROMPT}\n\nWorking directory: {}",
        spawn_ctx.cwd.display()
    );
    let mut agent = evot_engine::Agent::new(provider)
        .with_model(&llm.model)
        .with_api_key(&llm.api_key)
        .with_model_config(llm.model_config)
        .with_context_config(context_config)
        .with_system_prompt(system_prompt)
        .with_messages(prior_messages)
        .with_execution_limits_opt(Some(ExecutionLimits {
            max_turns: MAX_SUBAGENT_TURNS,
            ..ExecutionLimits::default()
        }))
        .with_tools(tools)
        .with_cwd(spawn_ctx.cwd.clone())
        .with_path_guard(Arc::new(PathGuard::open()))
        .with_thinking(llm.thinking_level);

    let (handle, mut rx) = agent.submit_text(prompt).await;
    let cancel_for_abort = cancel.clone();
    let abort_watcher = tokio::spawn(async move {
        cancel_for_abort.cancelled().await;
        handle.abort();
    });

    let mut last_assistant_text = String::new();
    let mut last_error: Option<String> = None;
    while let Some(event) = rx.recv().await {
        match event {
            AgentEvent::MessageEnd {
                message:
                    AgentMessage::Llm(Message::Assistant {
                        content,
                        stop_reason,
                        error_message,
                        ..
                    }),
            } => {
                if stop_reason == StopReason::Error {
                    last_error = error_message.or_else(|| Some("provider error".into()));
                } else {
                    let text: String = content
                        .iter()
                        .filter_map(|b| match b {
                            Content::Text { text } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    if !text.trim().is_empty() {
                        last_assistant_text = text;
                    }
                }
            }
            AgentEvent::Error { error } => {
                last_error = Some(error.message);
            }
            _ => {}
        }
    }
    abort_watcher.abort();
    agent.finish().await;
    let (final_text, final_error) = (last_assistant_text, last_error);

    let (status, notification) = if cancel.is_cancelled() {
        (SubagentStatus::Killed, None)
    } else if let Some(err) = final_error
        .as_ref()
        .filter(|_| final_text.trim().is_empty())
    {
        let notice = format!(
            "<task-notification>\n<task-id>{subagent_id}</task-id>\n<status>failed</status>\n\
             <summary>Subagent \"{description}\" failed: {err}</summary>\n</task-notification>"
        );
        (SubagentStatus::Failed, Some(notice))
    } else {
        // IdleSubagentGuard: even if the child went idle without producing visible
        // text, always report back to the parent session so the subagent never
        // disappears silently.
        let body = if final_text.trim().is_empty() {
            format!(
                "Subagent {subagent_id} went idle without producing a visible response. \
                 Inspect or re-dispatch if needed."
            )
        } else {
            truncate_report(&final_text, MAX_REPORT_BYTES)
        };
        let notice = format!(
            "<task-notification>\n<task-id>{subagent_id}</task-id>\n<status>completed</status>\n\
             <summary>Subagent \"{description}\" completed</summary>\n\
             <result>{body}</result>\n</task-notification>"
        );
        (SubagentStatus::Completed, Some(notice))
    };

    {
        let mut entries = registry.entries.lock();
        if let Some(entry) = entries.get_mut(&subagent_id) {
            if !entry.status.is_terminal() {
                entry.status = status;
                entry.finished_at = Some(Instant::now());
            }
            if !final_text.trim().is_empty() {
                entry.output = Some(truncate_report(&final_text, MAX_REPORT_BYTES));
            }
            entry.error = final_error;
        }
    }

    // Queue the report first, so the subagent never looks finished without one.
    if let Some(notice) = notification {
        spawn_ctx.process_manager.publish_external_notification(
            subagent_id.clone(),
            notice,
            true,
            true,
        );
    }
    spawn_ctx
        .process_manager
        .unregister_external_sender(&subagent_id);
}

fn build_subagent_tools(readonly: bool, ctx: &SubagentSpawnContext) -> Vec<Box<dyn AgentTool>> {
    let mut tools: Vec<Box<dyn AgentTool>> = vec![
        Box::new(ReadFileTool::default()),
        Box::new(GrepTool::new()),
        Box::new(GlobTool::new()),
        Box::new(SearchTool::new()),
    ];
    if let Some(dir) = &ctx.session_dir {
        tools.push(Box::new(SearchTranscriptTool::new(dir.clone())));
    }
    if !readonly {
        tools.push(Box::new(BashTool::default().with_envs(ctx.envs.clone())));
        tools.push(Box::new(EditFileTool::new()));
        tools.push(Box::new(WriteFileTool::new()));
    }
    tools
}

fn truncate_report(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let end = text.floor_char_boundary(max_bytes);
    format!(
        "{}\n\n[... subagent output truncated at {} bytes ...]",
        &text[..end],
        max_bytes
    )
}
