use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use parking_lot::RwLock;
use tokio_util::sync::CancellationToken;

use super::request::ExecutionLimits;
use super::run::registry::RunRegistry;
use super::snapshot_writer::SnapshotWriter;
use super::turn_assembler::TurnAssembler;
use super::variables::Variables;
use crate::agent::models::ModelSelection;
use crate::agent::prompt::Section;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::conf::Config;
use crate::conf::LlmConfig;
use crate::session::storage::open_storage;
use crate::session::storage::MemoryStorage;
use crate::session::storage::Storage;
use crate::session::SessionGates;

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

/// Callback invoked when the backend idle wake scheduler opens a continuation
/// run for completed background tasks on a session with no external UI watcher.
pub type BackgroundWakeHandler = Arc<dyn Fn(String, super::run::Run) + Send + Sync>;

pub struct Agent {
    pub(super) selection: Arc<ModelSelection>,
    pub(super) model_catalog_config: RwLock<Arc<Config>>,
    pub(super) system_prompt: RwLock<String>,
    pub(super) assembler: Arc<TurnAssembler>,
    pub(super) cwd: String,
    pub(super) storage: Arc<dyn Storage>,
    /// session_id → (run_id, handle, done_flag)
    pub(super) active_runs: Arc<RunRegistry>,
    /// Fixed sharded gates linearize start/clear/delete per session without
    /// retaining one lock per historical session.
    pub(super) session_lifecycle_gates: SessionGates,
    /// Per-session cancellation tokens for armed backend idle wake waiters.
    pub(super) wake_tasks: Arc<Mutex<HashMap<String, CancellationToken>>>,
    /// Out-of-band background pre-compaction supervisor.
    pub(super) bg_compactor: Arc<crate::session::compact::background::BackgroundCompactor>,
    /// Optional subscriber invoked when the backend wakes an idle session.
    pub(super) background_wake_handler: Arc<RwLock<Option<BackgroundWakeHandler>>>,
}

impl Drop for Agent {
    fn drop(&mut self) {
        for (_, cancel) in self.wake_tasks.lock().drain() {
            cancel.cancel();
        }
        self.bg_compactor.cancel_all();
    }
}

impl Agent {
    pub fn new(config: &Config, cwd: impl Into<String>) -> Result<Arc<Self>> {
        let cwd = cwd.into();
        let storage = open_storage(&config.storage)?;
        Ok(Arc::new(Self::new_inner(config, cwd, storage)?))
    }

    /// Agent whose sessions live only in memory: no session archive, no
    /// spilled tool results, nothing left on disk after the process exits.
    pub fn new_ephemeral(config: &Config, cwd: impl Into<String>) -> Result<Arc<Self>> {
        let mut agent = Self::new_inner(config, cwd.into(), Arc::new(MemoryStorage::new()))?;
        let mut assembler = TurnAssembler::new(config)?;
        assembler.spill_root = None;
        agent.assembler = Arc::new(assembler);
        Ok(Arc::new(agent))
    }

    fn new_inner(config: &Config, cwd: String, storage: Arc<dyn Storage>) -> Result<Self> {
        let system_prompt = format!("You are a helpful assistant. Working directory: {cwd}");
        let assembler = TurnAssembler::new(config)?;
        {
            let store = storage.clone();
            assembler.processes.set_schedule_saver(Arc::new(move |sid, schedules| {
                let store = Arc::clone(&store);
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        if let Err(error) = store.save_schedules(&sid, schedules).await {
                            tracing::warn!(session_id = %sid, %error, "failed to persist session schedules");
                        }
                    });
                }
            }));
            let store = storage.clone();
            let messages = SnapshotWriter::new("pending messages", move |sid, snapshot| {
                let store = Arc::clone(&store);
                Box::pin(async move { store.save_pending_messages(&sid, snapshot).await })
            });
            assembler
                .processes
                .set_message_saver(Arc::new(move |sid, snapshot| {
                    messages.submit(sid, snapshot);
                }));
        }
        Ok(Self {
            selection: Arc::new(ModelSelection::new(
                config
                    .startup_llm()
                    .unwrap_or_else(|_| LlmConfig::unconfigured()),
            )),
            model_catalog_config: RwLock::new(Arc::new(config.clone())),
            system_prompt: RwLock::new(system_prompt),
            assembler: Arc::new(assembler),
            cwd,
            storage,
            active_runs: Arc::new(RunRegistry::default()),
            session_lifecycle_gates: SessionGates::new(),
            wake_tasks: Arc::new(Mutex::new(HashMap::new())),
            bg_compactor: Arc::new(crate::session::compact::background::BackgroundCompactor::new()),
            background_wake_handler: Arc::new(RwLock::new(None)),
        })
    }

    pub fn new_with_provider_for_test(
        config: &Config,
        cwd: impl Into<String>,
        storage: Arc<dyn Storage>,
        provider: impl evot_engine::provider::StreamProvider + 'static,
    ) -> Result<Arc<Self>> {
        let agent = Arc::new(Self::new_inner(config, cwd.into(), storage)?);
        *agent.assembler.provider_override.write() = Some(Arc::new(provider));
        Ok(agent)
    }

    // -- configuration (fluent setters) --------------------------------------

    /// Register (or clear) the handler receiving backend-scheduled continuation
    /// runs opened when background tasks settle on an idle session that has no
    /// interactive external wake watcher (such as the TUI REPL).
    pub fn set_background_wake_handler(
        self: &Arc<Self>,
        handler: Option<BackgroundWakeHandler>,
    ) -> Arc<Self> {
        *self.background_wake_handler.write() = handler;
        Arc::clone(self)
    }

    /// Enable self-driving backend continuation runs for headless sessions with
    /// no attached UI subscriber, draining each woken run until it finishes and
    /// persists to storage.
    pub fn enable_headless_background_wake(self: &Arc<Self>) -> Arc<Self> {
        let handler: BackgroundWakeHandler = Arc::new(|_session_id, mut run| {
            tokio::spawn(async move { while run.next().await.is_some() {} });
        });
        self.set_background_wake_handler(Some(handler))
    }

    pub fn with_system_prompt(self: &Arc<Self>, prompt: impl Into<String>) -> Arc<Self> {
        let prompt = prompt.into();
        let mut current_prompt = self.system_prompt.write();
        let mut sections = self.assembler.system_prompt_sections.write();
        *current_prompt = prompt;
        sections.clear();
        Arc::clone(self)
    }

    /// Set the system prompt along with its per-section breakdown. The joined
    /// `text` must equal `sections` joined by `"\n\n"` — same invariant as
    /// `SystemPrompt::build_with_sections`.
    pub fn with_system_prompt_sections(
        self: &Arc<Self>,
        text: String,
        sections: Vec<Section>,
    ) -> Arc<Self> {
        let mut current_prompt = self.system_prompt.write();
        let mut current_sections = self.assembler.system_prompt_sections.write();
        *current_prompt = text;
        *current_sections = sections;
        Arc::clone(self)
    }

    /// Insert extra instructions where pi places `appendSystemPrompt`: after
    /// guidelines and before project context and the working directory.
    pub fn append_system_prompt(self: &Arc<Self>, extra: &str) -> Arc<Self> {
        if extra.is_empty() {
            return Arc::clone(self);
        }

        let mut prompt = self.system_prompt.write();
        let mut sections = self.assembler.system_prompt_sections.write();
        if sections.is_empty() {
            if !prompt.is_empty() {
                prompt.push_str("\n\n");
            }
            prompt.push_str(extra);
            return Arc::clone(self);
        }

        let insert_at = match sections.iter().position(|section| {
            matches!(
                section.name,
                "project_context" | "environment" | "dynamic_boundary"
            )
        }) {
            Some(index) => index,
            None => sections.len(),
        };
        sections.insert(insert_at, Section {
            name: "append",
            text: extra.to_string(),
        });
        *prompt = sections
            .iter()
            .map(|section| section.text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        Arc::clone(self)
    }

    pub fn with_limits(self: &Arc<Self>, limits: ExecutionLimits) -> Arc<Self> {
        *self.assembler.limits.write() = limits;
        Arc::clone(self)
    }

    /// Append skills directories after the ones already scanned (the builtin
    /// dir comes first and is seeded at construction). A later directory
    /// overrides an earlier one by skill name; duplicates are ignored.
    pub fn add_skills_dirs(self: &Arc<Self>, dirs: Vec<PathBuf>) -> Arc<Self> {
        let mut current = self.assembler.skills_dirs.write();
        for dir in dirs {
            if !current.contains(&dir) {
                current.push(dir);
            }
        }
        drop(current);
        Arc::clone(self)
    }

    pub fn set_skill_names(&self, names: Vec<String>) -> Result<()> {
        crate::agent::prompt::skill::load_skills_by_name(&self.skills_dirs(), &names)
            .map_err(|error| EvotError::Agent(error.to_string()))?;
        *self.assembler.skill_names.write() = Some(names);
        Ok(())
    }

    pub fn with_variables(self: &Arc<Self>, variables: Arc<Variables>) -> Arc<Self> {
        crate::privacy::remember_secrets(variables.secret_values());
        *self.assembler.variables.write() = Some(variables);
        Arc::clone(self)
    }

    // -- getters -------------------------------------------------------------

    pub fn system_prompt(&self) -> String {
        self.system_prompt.read().clone()
    }

    pub fn llm(&self) -> LlmConfig {
        self.selection.snapshot()
    }

    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    /// The fully-resolved, ordered list of skills directories the agent scans:
    /// managed builtins, global `~/.evotai/skills`, config dirs, then
    /// `~/.claude/skills`. This is the single source of truth the CLI display
    /// layer should read so `/skill list` and the banner never drift from what
    /// the agent actually loads.
    pub fn skills_dirs(&self) -> Vec<PathBuf> {
        self.assembler.skills_dirs.read().clone()
    }

    pub fn limits(&self) -> ExecutionLimits {
        self.assembler.limits.read().clone()
    }

    pub fn variables(&self) -> Option<Arc<Variables>> {
        self.assembler.variables.read().clone()
    }

    pub fn storage(&self) -> Arc<dyn Storage> {
        self.storage.clone()
    }
}
