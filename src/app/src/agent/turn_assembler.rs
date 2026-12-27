//! Per-turn preparation, independent of agent/session lifecycle supervision.
//!
//! Agent setters and admitted run factories share this component. Mutable
//! assembly settings remain live between turns; the selected LLM is supplied
//! separately as a per-run snapshot.

use std::path::PathBuf;
use std::sync::Arc;

use evot_engine::tools::PersistedMessage;
use parking_lot::RwLock;

use super::orphaned_tasks::delivered_completions;
use super::processes::ProcessRegistry;
use super::prompt::bind_workspace_sections;
use super::prompt::dynamic_sections;
use super::prompt::is_gemini_model;
use super::prompt::load_turn_skills;
use super::prompt::prompt_mode;
use super::prompt::skills_prompt_section;
use super::prompt::DynamicContext;
use super::prompt::Section;
use super::prompt::SystemPrompt;
use super::run::engine::EngineOptions;
use super::run::policy::ExecutionBudget;
use super::run::policy::ToolAccess;
use super::run::runtime::TurnInput;
use super::subagents::InvokeSubagentTool;
use super::subagents::ManageSubagentsTool;
use super::subagents::SubagentRegistry;
use super::subagents::SubagentSpawnContext;
use super::tools::build_tools;
use super::tools::HostTools;
use super::tools::ToolMode;
use super::ExecutionLimits;
use super::Variables;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::conf::Config;
use crate::conf::LlmConfig;
use crate::session::storage::Storage;
use crate::session::Session;
use crate::types::ListTranscriptEntries;

pub struct TurnBuildRequest {
    pub input: Vec<evot_engine::Content>,
    pub host_tools: Option<HostTools>,
    /// Run-scoped tools from a prepared command, appended after the mode's set.
    pub extra_tools: Vec<Arc<dyn evot_engine::AgentTool>>,
    /// Gate for every tool call of the turn, applied after the set is final.
    pub approver: Option<Arc<dyn super::tools::ToolApprover>>,
    /// Selection replaced by the latest model switch, if any.
    pub previous_llm: Option<LlmConfig>,
    /// Existing run-local directory for temporary files, outside the project.
    pub scratch_dir: Option<PathBuf>,
}

pub struct TurnAssembler {
    pub(super) system_prompt_sections: RwLock<Vec<Section>>,
    pub(super) limits: RwLock<ExecutionLimits>,
    pub(super) skills_dirs: RwLock<Vec<PathBuf>>,
    pub(super) skill_names: RwLock<Option<Vec<String>>>,
    /// Memory vault the builtin `memory` skill reads and writes
    /// (`<state root>/memory`). Resolved from the config, never from `HOME`.
    pub(super) memory_dir: PathBuf,
    pub(super) spill_root: Option<PathBuf>,
    pub(super) variables: RwLock<Option<Arc<Variables>>>,
    pub(super) provider_override: RwLock<Option<Arc<dyn evot_engine::provider::StreamProvider>>>,
    pub(super) processes: ProcessRegistry,
    pub(super) subagents: SubagentRegistry,
}

/// Drop saved completion notices whose result the transcript already contains.
/// A save interrupted by a crash, or written by an older evot, can outlive the
/// delivery it was waiting for. Senders that report repeatedly are kept: an
/// earlier report says nothing about this one.
async fn drop_delivered(
    session_id: &str,
    mut messages: Vec<PersistedMessage>,
    storage: &dyn Storage,
) -> Vec<PersistedMessage> {
    if !messages.iter().any(|message| message.marks_sender_claimed) {
        return messages;
    }
    // The whole transcript, since the delivery may predate a compaction.
    let entries = storage
        .list_entries(ListTranscriptEntries {
            session_id: session_id.to_string(),
            run_id: None,
            after_seq: None,
            limit: None,
        })
        .await;
    match entries {
        Ok(entries) => {
            let delivered = delivered_completions(entries.iter().map(|entry| &entry.item));
            messages.retain(|message| {
                !(message.marks_sender_claimed && delivered.contains(&message.sender_id))
            });
        }
        Err(error) => {
            tracing::warn!(session_id = %session_id, %error, "failed to check pending messages against the transcript");
        }
    }
    messages
}

impl TurnAssembler {
    /// Builtin skills are written under the config's storage root and seed the
    /// skills directories, so every agent — including ephemeral and test
    /// agents — loads them without consulting `HOME`.
    pub fn new(config: &Config) -> Result<Self> {
        let builtin = super::prompt::skill::ensure_builtin_skills_dir(&config.storage.fs.root_dir)
            .map_err(|error| {
                EvotError::Agent(format!("cannot initialize builtin skills: {error}"))
            })?;
        // Live companion skills synced in the background (e.g. sandbox from
        // box.evot.ai/skill.md) override the compiled-in fallback while still
        // yielding to user/catalog skills in `~/.evotai/skills`.
        let runtime = config.storage.fs.root_dir.join("runtime-skills");
        Ok(Self {
            system_prompt_sections: RwLock::new(Vec::new()),
            limits: RwLock::new(ExecutionLimits::default()),
            skills_dirs: RwLock::new(vec![builtin, runtime]),
            skill_names: RwLock::new(None),
            memory_dir: config.storage.fs.root_dir.join("memory"),
            spill_root: Some(config.storage.fs.root_dir.clone()),
            variables: RwLock::new(None),
            provider_override: RwLock::new(None),
            processes: ProcessRegistry::new(),
            subagents: SubagentRegistry::new(),
        })
    }

    /// Root of the on-disk session archive, when storage is on disk.
    pub(super) fn sessions_dir(&self) -> Option<PathBuf> {
        self.spill_root.as_ref().map(|root| root.join("sessions"))
    }

    /// Forks inherit limits, but not skills, variables, provider overrides,
    /// spill storage, or session process managers. Their system prompt is the
    /// given `sections`, not the parent's.
    pub(super) fn fork(&self, sections: Vec<Section>) -> Self {
        Self {
            system_prompt_sections: RwLock::new(sections),
            limits: RwLock::new(self.limits.read().clone()),
            skills_dirs: RwLock::new(Vec::new()),
            skill_names: RwLock::new(None),
            memory_dir: self.memory_dir.clone(),
            spill_root: None,
            variables: RwLock::new(None),
            provider_override: RwLock::new(None),
            processes: ProcessRegistry::new(),
            subagents: SubagentRegistry::new(),
        }
    }

    fn build_system_prompt_sections(&self, mode: ToolMode, cwd: &str) -> Vec<Section> {
        let mut sections = if mode == ToolMode::Chat {
            // The coding identity, tool guidance, and workspace instructions
            // all describe a toolset a tool-free turn does not have.
            SystemPrompt::chat(cwd).1
        } else {
            let mut sections = self.system_prompt_sections.read().clone();
            bind_workspace_sections(&mut sections, cwd);
            sections
        };
        let ctx = DynamicContext {
            mode: prompt_mode(mode),
            variables: self
                .variables
                .read()
                .as_ref()
                .map(|v| v.variable_names())
                .unwrap_or_default(),
        };
        sections.extend(dynamic_sections(&ctx));
        sections
    }

    /// Restore persisted schedules and undelivered bus messages for `session_id`
    /// from storage (idempotent per session). Only allocates a `ProcessManager`
    /// when persisted state is actually present so ordinary resumes stay cheap.
    pub(super) async fn ensure_session_schedules_restored(
        &self,
        session_id: &str,
        storage: &dyn Storage,
    ) -> Result<()> {
        if !self.processes.mark_schedules_restored(session_id) {
            return Ok(());
        }
        let saved_schedules = match storage.load_schedules(session_id).await {
            Ok(saved) => saved,
            Err(error) => {
                tracing::warn!(session_id = %session_id, %error, "failed to load persisted session schedules");
                Vec::new()
            }
        };
        let saved_messages = match storage.load_pending_messages(session_id).await {
            Ok(saved) => saved,
            Err(error) => {
                tracing::warn!(session_id = %session_id, %error, "failed to load persisted pending messages");
                Vec::new()
            }
        };
        if saved_schedules.is_empty() && saved_messages.is_empty() {
            return Ok(());
        }
        let undelivered = drop_delivered(session_id, saved_messages, storage).await;
        let manager = self.processes.acquire(session_id)?;
        if !saved_schedules.is_empty() {
            manager.restore_schedules(saved_schedules);
        }
        if !undelivered.is_empty() {
            manager.restore_pending_messages(undelivered);
        }
        Ok(())
    }

    pub async fn build_turn(
        &self,
        llm: &LlmConfig,
        mode: ToolMode,
        session: Arc<Session>,
        session_id: &str,
        request: TurnBuildRequest,
    ) -> Result<TurnInput> {
        self.build_segment(llm, mode, session, session_id, request, false)
            .await
    }

    pub(super) async fn build_segment(
        &self,
        llm: &LlmConfig,
        mode: ToolMode,
        session: Arc<Session>,
        session_id: &str,
        request: TurnBuildRequest,
        resume: bool,
    ) -> Result<TurnInput> {
        let TurnBuildRequest {
            input,
            host_tools,
            extra_tools,
            approver,
            previous_llm,
            scratch_dir,
        } = request;
        let mut input = crate::session::conversation::input::PreparedInput::user(input);
        let llm = llm.clone();
        if llm.provider.is_empty() {
            return Err(EvotError::Conf(
                "No model available yet. Log in via the dashboard sidebar, run `evot login` here, or add a provider on the Models page."
                    .to_string(),
            ));
        }
        if llm.api_key.trim().is_empty() {
            return Err(EvotError::Conf(format!(
                "No API key set for provider '{}'. Add it in the dashboard settings \
                 or set EVOT_LLM_{}_API_KEY in your env file.",
                llm.provider,
                llm.provider.to_uppercase().replace('-', "_"),
            )));
        }
        let variables = self.variables.read().clone();
        let mut envs = variables.map(|v| v.all_env_pairs()).unwrap_or_default();
        // Values the shell is given show up in tool output with no context a
        // rule could see; the provider key may be echoed by a misbehaving tool.
        crate::privacy::remember_secrets(
            envs.iter()
                .map(|(_, value)| value.as_str())
                .chain([llm.api_key.as_str()]),
        );
        // System dirs cover skill scan directories and the builtin memory vault.
        let cwd = session.meta().await.cwd;
        let cwd_path = std::path::Path::new(&cwd);
        let skill_dirs = self.skills_dirs.read().clone();
        let selected_skill_names = self.skill_names.read().clone();
        let policy = mode.policy();
        // Skills and run-scoped tools only matter when the model can call tools.
        let tool_free = policy.tools == ToolAccess::None;
        let mut skills = if tool_free {
            Vec::new()
        } else {
            load_turn_skills(&skill_dirs, selected_skill_names.as_deref())?
        };
        if !extra_tools
            .iter()
            .any(|tool| tool.name() == super::model_handoff::NAME)
        {
            skills.retain(|skill| skill.name != "model-handoff");
        }
        if let Err(e) = std::fs::create_dir_all(&self.memory_dir) {
            tracing::warn!(
                "cannot create memory dir {}: {e}",
                self.memory_dir.display()
            );
        }
        let session_dir = self
            .sessions_dir()
            .map(|sessions| sessions.join(session_id));
        let spill_dir = session_dir.as_ref().map(|dir| dir.join("tool-results"));
        if let Some(spill_dir) = &spill_dir {
            std::fs::create_dir_all(spill_dir)?;
        }
        if let Some(scratch) = &scratch_dir {
            // Apply after remembering secrets: a managed directory is not a
            // credential. Run-local temp settings override inherited variables.
            const SCRATCH_ENVS: [&str; 4] = ["EVOT_SCRATCH_DIR", "TMPDIR", "TMP", "TEMP"];
            envs.retain(|(key, _)| !SCRATCH_ENVS.contains(&key.as_str()));
            for key in SCRATCH_ENVS {
                envs.push((key.into(), scratch.to_string_lossy().into_owned()));
            }
        }
        let process_manager = if policy.background_processes {
            // Read saved state first: a new manager starts by saving its empty queue.
            self.ensure_session_schedules_restored(session_id, session.storage())
                .await?;
            Some(self.processes.acquire(session_id)?)
        } else {
            None
        };
        let mut tools = build_tools(
            policy,
            envs.clone(),
            process_manager.clone(),
            session_dir.as_deref(),
            host_tools,
        );
        let (prior_messages, compaction_state, transcript_seq) = session.context_snapshot().await;
        if let Some(manager) = process_manager
            .as_ref()
            .filter(|_| !tool_free && policy.tools == ToolAccess::Full)
        {
            let subagent_registry = self.subagents.for_session(session_id);
            let spawn_ctx = SubagentSpawnContext {
                llm: llm.clone(),
                provider_override: self.provider_override.read().clone(),
                cwd: cwd_path.to_path_buf(),
                session_dir: session_dir.clone(),
                parent_history: Arc::new(prior_messages.clone()),
                process_manager: Arc::clone(manager),
                envs,
            };
            tools.push(Box::new(InvokeSubagentTool::new(
                Arc::clone(&subagent_registry),
                spawn_ctx,
            )));
            tools.push(Box::new(ManageSubagentsTool::new(
                subagent_registry,
                Arc::clone(manager),
            )));
        }
        if !tool_free {
            tools.extend(extra_tools.into_iter().map(super::tools::shared_tool));
        }
        // An embedding client may insist on approving each call before it runs.
        if let Some(approver) = &approver {
            tools = super::tools::require_approval(tools, approver);
        }
        let use_pi_prompt =
            is_gemini_model(&llm.model) && !crate::conf::is_cloud_base_url(&llm.base_url);
        let scratch_section = scratch_dir.as_ref().map(|scratch| Section {
            name: "scratch",
            text: format!(
                "Run scratch directory: {}\n\n\
                 Put all temporary scripts, downloads, intermediate data, and debug logs in this directory, never in the project workspace. \
                 Use absolute scratch paths with read/write/edit tools. Before shell commands that generate temporary files, cd to \"$EVOT_SCRATCH_DIR\" or use explicit scratch paths. \
                 EVOT_SCRATCH_DIR, TMPDIR, TMP, and TEMP are set to this directory for shell subprocesses. \
                 Some utilities ignore temp environment variables; for mktemp, always pass an explicit template such as \"$EVOT_SCRATCH_DIR/evot.XXXXXX\". \
                 The current working directory remains the workspace for project reads and intentional project changes; do not move source edits or requested final project artifacts into scratch.",
                scratch.display(),
            ),
        });
        let sections = if use_pi_prompt {
            let base_sections = self.system_prompt_sections.read().clone();
            let ctx = DynamicContext {
                mode: prompt_mode(mode),
                variables: self
                    .variables
                    .read()
                    .as_ref()
                    .map(|v| v.variable_names())
                    .unwrap_or_default(),
            };
            let mut dynamic = dynamic_sections(&ctx);
            if let Some(scratch) = scratch_section {
                dynamic.push(scratch);
            }
            SystemPrompt::pi_sections(
                &cwd,
                &tools,
                &llm.model,
                &base_sections,
                mode == ToolMode::Chat,
                &skills,
                &dynamic,
            )
        } else {
            let mut sections = self.build_system_prompt_sections(mode, &cwd);
            if let Some(scratch) = scratch_section {
                sections.push(scratch);
            }
            if let Some(section) = skills_prompt_section(&skills) {
                let insert_at = sections
                    .iter()
                    .position(|section| matches!(section.name, "environment" | "dynamic_boundary"))
                    .unwrap_or(sections.len());
                sections.insert(insert_at, section);
            }
            sections
        };
        let system_prompt = sections
            .iter()
            .map(|section| section.text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        if let Some(process_manager) = process_manager.as_ref() {
            process_manager.sync_step_floor(transcript_seq);
        }
        let compaction_llm = previous_llm.filter(|previous| {
            (previous.model != llm.model || previous.provider != llm.provider)
                && (resume
                    || last_assistant_model(&prior_messages) == Some(previous.model.as_str()))
        });
        // Replay normalization belongs at the engine LLM boundary, not here.
        let mut notification_lease = None;
        if let Some(process_manager) = process_manager.as_ref().filter(|_| !resume) {
            // Tasks the transcript announced but this process never ran
            // died with an earlier evot; say so once before the model
            // treats them as live watchers. Checked before the drain so
            // a task that finished in this process is never mistaken
            // for one.
            let orphans = super::orphaned_tasks::orphaned_tasks(&prior_messages, process_manager);
            if let Some(notice) = super::orphaned_tasks::orphan_notice(&orphans) {
                if self.processes.mark_orphans_announced(session_id) {
                    input.runtime(
                        notice,
                        "previous_process_tasks",
                        Some("Previous-process background tasks are no longer running".into()),
                    );
                }
            }
            let (notifications, lease) = process_manager.lease_notifications();
            for notification in notifications {
                input.runtime(notification, "background_task", None);
            }
            if !lease.is_empty() {
                notification_lease = Some(lease);
            }
        }
        let (input, provenance) = input.finish();
        Ok(TurnInput {
            options: EngineOptions {
                provider: llm.provider,
                protocol: llm.protocol,
                model: llm.model,
                api_key: llm.api_key,
                model_config: llm.model_config,
                system_prompt,
                limits: if policy.budget == ExecutionBudget::Unbounded {
                    None
                } else {
                    Some(self.limits.read().clone())
                },
                tools,
                thinking_level: llm.thinking_level,
                cwd: cwd_path.to_path_buf(),
                path_guard: Arc::new(evot_engine::PathGuard::open()),
                spill_dir,
                process_manager,
                initial_step_seq: transcript_seq,
                prompt_cache_key: Some(session_id.to_string()),
                provider_override: self.provider_override.read().clone(),
                compaction_llm,
                compaction_state,
            },
            history: prior_messages,
            input,
            provenance,
            submitted_messages: None,
            resume,
            live_thinking: None,
            session,
            transcript_seq,
            notification_lease,
        })
    }
}

/// Model that produced the most recent assistant message in the history.
fn last_assistant_model(messages: &[evot_engine::AgentMessage]) -> Option<&str> {
    messages.iter().rev().find_map(|message| match message {
        evot_engine::AgentMessage::Llm(evot_engine::Message::Assistant { model, .. }) => {
            Some(model.as_str())
        }
        _ => None,
    })
}
