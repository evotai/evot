//! Run lifecycle on the agent: submit, steer, abort, compact.

use std::sync::Arc;
use std::time::Duration;

use super::agent::Agent;
use super::models::unavailable_model_error;
use super::models::ModelSelection;
use super::request::expand_prompt_command;
use super::request::PromptCommandContext;
use super::request::QueryRequest;
use super::request::SubmitOutcome;
use super::run::run::Run;
use super::run::runtime;
use super::run::runtime::TurnFactory;
use super::turn_factory::AgentTurnFactory;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::session::Session;
use crate::session::SessionSelection;

enum AbortRunOutcome {
    Stopped,
    Cancelled,
    TimedOut,
}

const RUN_ABORT_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

impl Agent {
    pub(super) fn session_lifecycle_gate(&self, session_id: &str) -> &tokio::sync::Mutex<()> {
        self.session_lifecycle_gates.gate(session_id)
    }

    // -- run control ---------------------------------------------------------

    /// Send a steering message to the active run for a session.
    pub fn steer(&self, session_id: &str, input: Vec<evot_engine::Content>) {
        self.try_steer(session_id, input);
    }

    pub fn try_steer(&self, session_id: &str, input: Vec<evot_engine::Content>) -> bool {
        let (input, provenance) =
            crate::session::conversation::input::PreparedInput::user(input).finish();
        self.active_runs.try_steer(
            session_id,
            evot_engine::AgentMessage::Llm(evot_engine::Message::User {
                provenance,
                content: input,
                timestamp: evot_engine::now_ms(),
            }),
        )
    }

    /// Send a follow-up message to the active run for a session.
    pub fn follow_up(&self, session_id: &str, text: impl Into<String>) {
        let (content, provenance) = crate::session::conversation::input::PreparedInput::user(vec![
            evot_engine::Content::Text { text: text.into() },
        ])
        .finish();
        self.active_runs.follow_up(
            session_id,
            evot_engine::AgentMessage::Llm(evot_engine::Message::User {
                content,
                provenance,
                timestamp: evot_engine::now_ms(),
            }),
        );
    }

    /// Abort the active run for a session.
    pub fn abort_run(&self, session_id: &str) {
        self.cancel_backend_idle_wake(session_id);
        self.bg_compactor.cancel(session_id);
        self.assembler.processes.stop_idle_nudge(session_id);
        self.active_runs.abort(session_id);
    }

    pub(super) fn cancel_backend_idle_wake(&self, session_id: &str) {
        if let Some(cancel) = self.wake_tasks.lock().remove(session_id) {
            cancel.cancel();
        }
    }

    /// Wait for any in-flight background pre-compaction for `session_id` to finish.
    pub async fn wait_for_background_compaction(&self, session_id: &str) -> bool {
        self.bg_compactor.wait(session_id).await
    }

    fn spawn_background_compaction(
        weak_agent: &std::sync::Weak<Self>,
        session_id: &str,
        session: &Arc<Session>,
        llm: &crate::conf::LlmConfig,
    ) {
        let Some(agent) = weak_agent.upgrade() else {
            return;
        };
        let busy_agent = weak_agent.clone();
        let busy_sid = session_id.to_string();
        let is_busy: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
            let Some(agent) = busy_agent.upgrade() else {
                return true;
            };
            agent.has_active_run(&busy_sid)
                || agent
                    .assembler
                    .processes
                    .pending_wake_notifications(&busy_sid)
                    > 0
        });
        let job = crate::session::compact::background::BackgroundCompactJob {
            session_id: session_id.to_string(),
            session: Arc::clone(session),
            active_llm: llm.clone(),
            summarizer: agent.compact_summarizer_for(llm),
            system_prompt_tokens: evot_engine::context::estimate_tokens(&agent.system_prompt()),
            auxiliary_snapshot: agent.session_auxiliary_snapshot(session_id),
            is_busy,
        };
        agent.bg_compactor.spawn(job);
    }

    fn arm_backend_idle_wake(
        weak_agent: std::sync::Weak<Self>,
        session_id: String,
        session: Arc<Session>,
        build_request: Arc<dyn Fn() -> QueryRequest + Send + Sync>,
    ) {
        const COALESCE: std::time::Duration = std::time::Duration::from_millis(100);
        const POLL_SLICE: std::time::Duration = std::time::Duration::from_secs(5);
        let Some(agent) = weak_agent.upgrade() else {
            return;
        };
        if agent.background_wake_handler.read().is_none()
            || (!agent
                .assembler
                .processes
                .has_active_wake_sources(&session_id)
                && agent
                    .assembler
                    .processes
                    .pending_wake_notifications(&session_id)
                    == 0)
        {
            return;
        }
        let cancel = tokio_util::sync::CancellationToken::new();
        if let Some(previous) = agent
            .wake_tasks
            .lock()
            .insert(session_id.clone(), cancel.clone())
        {
            previous.cancel();
        }
        tokio::spawn(async move {
            loop {
                let Some(agent) = weak_agent.upgrade() else {
                    return;
                };
                if cancel.is_cancelled() || agent.background_wake_handler.read().is_none() {
                    return;
                }
                if !agent
                    .assembler
                    .processes
                    .has_active_wake_sources(&session_id)
                    && agent
                        .assembler
                        .processes
                        .pending_wake_notifications(&session_id)
                        == 0
                {
                    break;
                }
                let woke = tokio::select! {
                    () = cancel.cancelled() => return,
                    ready = agent.assembler.processes.wait_for_wake_notification_internal(
                        &session_id,
                        COALESCE,
                        POLL_SLICE,
                    ) => ready,
                };
                if !woke || cancel.is_cancelled() {
                    continue;
                }
                if agent.has_active_run(&session_id)
                    || agent
                        .assembler
                        .processes
                        .should_defer_backend_wake(&session_id)
                    || agent
                        .assembler
                        .processes
                        .pending_wake_notifications(&session_id)
                        == 0
                {
                    tokio::select! {
                        () = cancel.cancelled() => return,
                        () = tokio::time::sleep(COALESCE) => continue,
                    }
                }
                let Some(handler) = agent.background_wake_handler.read().clone() else {
                    return;
                };
                match agent.start_run(build_request(), session).await {
                    Ok(run) => handler(session_id.clone(), run),
                    Err(error) => {
                        tracing::warn!(
                            stage = "run",
                            status = "backend_wake_failed",
                            %session_id,
                            %error,
                        );
                    }
                }
                return;
            }
            if let Some(agent) = weak_agent.upgrade() {
                let mut tasks = agent.wake_tasks.lock();
                if !cancel.is_cancelled() {
                    tasks.remove(&session_id);
                }
            }
        });
    }

    /// Check if a session has an active (non-finished) run.
    /// Automatically cleans up finished runs.
    pub fn has_active_run(&self, session_id: &str) -> bool {
        self.active_runs.contains(session_id)
    }

    /// Abort the current run for a session and wait until its cleanup callback
    /// has completed. Returns whether a run was active when the request began.
    pub async fn abort_run_and_wait_for_completion(&self, session_id: &str) -> Result<bool> {
        let active = self.has_active_run(session_id);
        if !active {
            return Ok(false);
        }
        let cancel = tokio_util::sync::CancellationToken::new();
        match self.abort_run_and_wait(session_id, &cancel).await {
            AbortRunOutcome::Stopped => Ok(true),
            AbortRunOutcome::Cancelled => Err(EvotError::Run(
                "run abort was unexpectedly cancelled".to_string(),
            )),
            AbortRunOutcome::TimedOut => Err(EvotError::Run(format!(
                "active run did not stop within {} seconds",
                RUN_ABORT_WAIT_TIMEOUT.as_secs()
            ))),
        }
    }

    async fn abort_run_and_wait(
        &self,
        session_id: &str,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> AbortRunOutcome {
        let active = self.active_runs.abort(session_id);
        let Some(completed) = active else {
            return AbortRunOutcome::Stopped;
        };
        if completed.is_cancelled() {
            return AbortRunOutcome::Stopped;
        }

        tokio::select! {
            _ = cancel.cancelled() => AbortRunOutcome::Cancelled,
            _ = completed.cancelled() => AbortRunOutcome::Stopped,
            _ = tokio::time::sleep(RUN_ABORT_WAIT_TIMEOUT) => {
                tracing::warn!(
                    stage = "compact",
                    status = "run_abort_timeout",
                    session_id = %session_id,
                    timeout_ms = RUN_ABORT_WAIT_TIMEOUT.as_millis() as u64,
                );
                AbortRunOutcome::TimedOut
            }
        }
    }

    /// Manually compact an existing session with an abortable lifecycle.
    pub async fn compact(
        &self,
        session_id: &str,
        custom_instructions: Option<String>,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<crate::session::compact::orchestrator::ManualCompactionOutcome> {
        self.compact_with_observer(session_id, custom_instructions, cancel, None)
            .await
    }

    pub async fn compact_with_observer(
        &self,
        session_id: &str,
        custom_instructions: Option<String>,
        cancel: tokio_util::sync::CancellationToken,
        observer: Option<crate::session::compact::orchestrator::ManualCompactionObserver>,
    ) -> Result<crate::session::compact::orchestrator::ManualCompactionOutcome> {
        match self.abort_run_and_wait(session_id, &cancel).await {
            AbortRunOutcome::Stopped => {}
            AbortRunOutcome::Cancelled => {
                return Ok(
                    crate::session::compact::orchestrator::ManualCompactionOutcome::Cancelled,
                )
            }
            AbortRunOutcome::TimedOut => {
                return Err(EvotError::Run(format!(
                    "active run did not stop within {} seconds; compaction was not started",
                    RUN_ABORT_WAIT_TIMEOUT.as_secs()
                )))
            }
        }
        let Some(session) = self.load_session(session_id).await? else {
            return Ok(
                crate::session::compact::orchestrator::ManualCompactionOutcome::NothingToCompact,
            );
        };
        self.compact_resolved_session(&session, custom_instructions, cancel, observer)
            .await
    }

    // -- query ---------------------------------------------------------------

    pub async fn submit(self: &Arc<Self>, mut request: QueryRequest) -> Result<SubmitOutcome> {
        // Pin the initial route for this run; only its own handoff can replace
        // it. An interactive caller may opt into live effort on that route.
        let llm = request.llm.clone().unwrap_or_else(|| self.llm());
        self.ensure_model_available(&llm)?;
        request.llm = Some(llm.clone());
        let session = self
            .session_service()
            .resolve(
                request.session_id.as_deref(),
                &request.source,
                SessionSelection {
                    provider: llm.provider.clone(),
                    model: llm.model.clone(),
                    thinking_level: ModelSelection::persisted_thinking_level_for(&llm),
                },
                request.cwd.as_deref(),
            )
            .await?;
        // A retried scheduled run may find a session created by an older
        // executor. Never silently reuse its inherited CLI checkout.
        if request.scratch_dir.is_some() {
            if let Some(cwd) = &request.cwd {
                if session.meta().await.cwd != *cwd {
                    return Err(EvotError::Conf(
                        "task session workspace differs from the prepared run workspace".into(),
                    ));
                }
            }
        }
        self.submit_to_session(request, session).await
    }

    /// Channel path: session is already resolved by the caller (RunManager).
    /// Intercepts gateway commands before starting a run.
    pub async fn submit_to_session(
        self: &Arc<Self>,
        request: QueryRequest,
        session: Arc<Session>,
    ) -> Result<SubmitOutcome> {
        // Intercept gateway commands (/clear, /compact, ...)
        if let Some(outcome) = self.maybe_handle_command(&request, &session).await? {
            return Ok(outcome);
        }
        // `/clip all` and `/sessions <query>` become prepared prompts and
        // continue as a normal run.
        let skills_dirs = self.assembler.skills_dirs.read().clone();
        let request = expand_prompt_command(request, &PromptCommandContext {
            skills_dirs: &skills_dirs,
            storage: self.storage.clone(),
            session: &session,
        })
        .await?;

        let run = self.start_run(request, session).await?;
        Ok(SubmitOutcome::Run(run))
    }

    // -- command handling (private) -------------------------------------------

    async fn maybe_handle_command(
        self: &Arc<Self>,
        request: &QueryRequest,
        session: &Arc<Session>,
    ) -> Result<Option<SubmitOutcome>> {
        use crate::agent::command::parse_command;
        use crate::agent::command::Command;

        let cmd = match parse_command(&request.input_text()) {
            Some(cmd) => cmd,
            None => return Ok(None),
        };

        match cmd {
            Command::UsageError(msg) => Ok(Some(SubmitOutcome::Command(msg))),
            Command::Clear => {
                let session_id = session.session_id().await;
                let _lifecycle = self.session_lifecycle_gate(&session_id).lock().await;
                self.abort_run_and_wait_for_completion(&session_id).await?;
                self.cancel_backend_idle_wake(&session_id);
                self.bg_compactor.cancel_and_reset(&session_id).await;
                self.assembler.processes.retire(&session_id).await;
                session.write_clear_marker().await?;
                session.save().await?;
                Ok(Some(SubmitOutcome::Command("Session cleared.".into())))
            }
            Command::Compact {
                custom_instructions,
            } => {
                let session_id = session.session_id().await;
                let cancel = tokio_util::sync::CancellationToken::new();
                let outcome = match self.abort_run_and_wait(&session_id, &cancel).await {
                    AbortRunOutcome::Stopped => {
                        self.compact_resolved_session(session, custom_instructions, cancel, None)
                            .await?
                    }
                    AbortRunOutcome::Cancelled => {
                        crate::session::compact::orchestrator::ManualCompactionOutcome::Cancelled
                    }
                    AbortRunOutcome::TimedOut => {
                        return Err(EvotError::Run(format!(
                            "active run did not stop within {} seconds; compaction was not started",
                            RUN_ABORT_WAIT_TIMEOUT.as_secs()
                        )))
                    }
                };
                let msg = outcome.describe();
                Ok(Some(SubmitOutcome::Command(msg)))
            }
            // Expanded into a normal prompt by `expand_prompt_command` after
            // this interception step; nothing to handle here.
            Command::ClipSession | Command::SessionSearch(_) | Command::Schedule { .. } => Ok(None),
        }
    }

    // -- run execution (private) ----------------------------------------------

    fn session_auxiliary_snapshot(&self, session_id: &str) -> Option<String> {
        let tasks_snapshot = self
            .assembler
            .processes
            .get(session_id)
            .and_then(|manager| manager.format_running_tasks_snapshot());
        let logs_snapshot = self.assembler.sessions_dir().map(|dir| {
            evot_engine::tools::format_conversation_logs_snapshot(&dir.join(session_id))
        });
        evot_engine::context::combine_auxiliary_sections([tasks_snapshot, logs_snapshot])
    }

    async fn compact_resolved_session(
        &self,
        session: &Arc<Session>,
        custom_instructions: Option<String>,
        cancel: tokio_util::sync::CancellationToken,
        observer: Option<crate::session::compact::orchestrator::ManualCompactionObserver>,
    ) -> Result<crate::session::compact::orchestrator::ManualCompactionOutcome> {
        if cancel.is_cancelled() {
            return Ok(crate::session::compact::orchestrator::ManualCompactionOutcome::Cancelled);
        }
        let session_id = session.session_id().await;
        self.bg_compactor.cancel_and_wait(&session_id).await;
        let auxiliary_snapshot = self.session_auxiliary_snapshot(&session_id);
        let context_window = self.resolved_context_window() as usize;
        let active_llm = self.selection.snapshot();
        let request = crate::session::compact::orchestrator::ManualCompactRequest {
            reason: crate::types::CompactReason::Manual,
            custom_instructions,
            summary_override: None,
            summarizer: Some(self.compact_summarizer_for(&active_llm)),
            settings: crate::session::compact::orchestrator::CompactSettings {
                context_window,
                ..Default::default()
            },
            observer,
            auxiliary_snapshot,
        };
        crate::session::compact::service::compact(session, request, cancel).await
    }

    fn build_compact_summarizer(
        &self,
        llm: crate::conf::LlmConfig,
        fallback: Option<Box<crate::session::compact::orchestrator::CompactSummarizer>>,
    ) -> crate::session::compact::orchestrator::CompactSummarizer {
        let override_provider = self.assembler.provider_override.read().clone();
        let provider = crate::agent::models::transport::for_llm(&llm, override_provider);
        crate::session::compact::orchestrator::CompactSummarizer {
            provider,
            llm,
            reserve_tokens: evot_engine::DEFAULT_SUMMARY_RESERVE_TOKENS,
            timeout: None,
            fallback,
        }
    }

    fn compact_summarizer_for(
        &self,
        active_llm: &crate::conf::LlmConfig,
    ) -> crate::session::compact::orchestrator::CompactSummarizer {
        let active = self.build_compact_summarizer(active_llm.clone(), None);
        match self
            .model_catalog_config
            .read()
            .compaction_llm_for(active_llm)
        {
            Some(fast_llm) => self.build_compact_summarizer(fast_llm, Some(Box::new(active))),
            None => active,
        }
    }

    /// Refuse a run on the live model the latest config reload found unserved,
    /// instead of sending it or quietly switching to another model.
    fn ensure_model_available(&self, llm: &crate::conf::LlmConfig) -> Result<()> {
        if self.selection.refuses(llm) {
            return Err(unavailable_model_error(&llm.provider, &llm.model));
        }
        Ok(())
    }

    async fn start_run(
        self: &Arc<Self>,
        request: QueryRequest,
        session: Arc<Session>,
    ) -> Result<Run> {
        // `submit_to_session` is also public and may bypass `submit`, so keep a
        // fallback snapshot here for channel callers that did not pin one.
        let llm = request.llm.clone().unwrap_or_else(|| self.llm());
        self.ensure_model_available(&llm)?;
        let session_id = session.meta().await.session_id.clone();
        let _lifecycle = self.session_lifecycle_gate(&session_id).lock().await;
        self.abort_run_and_wait_for_completion(&session_id).await?;
        self.bg_compactor.settle_for_run(&session_id).await;
        let run_id = crate::types::new_id();
        session
            .set_run_model_selection(
                llm.provider.clone(),
                llm.model.clone(),
                ModelSelection::persisted_thinking_level_for(&llm),
            )
            .await?;

        tracing::info!(
            stage = "run",
            status = "started",
            run_id = %run_id,
            session_id = %session_id,
            provider = ?llm.provider,
            model = %llm.model,
        );

        // Cancel any armed backend wake watcher or idle-nudge timer once a new run begins.
        self.cancel_backend_idle_wake(&session_id);
        self.assembler.processes.stop_idle_nudge(&session_id);

        // Completion is a one-shot signal, not a polled flag. This avoids a
        // manual compaction waiting forever on stale run state.
        let completed = tokio_util::sync::CancellationToken::new();

        // Build cleanup callback — signal completion, remove only if still this run,
        // arm the passive background-task idle nudger, and schedule coalesced
        // backend auto-wake when a handler is registered and no external UI watches.
        let active_runs = self.active_runs.clone();
        let assembler = Arc::clone(&self.assembler);
        let weak_agent = Arc::downgrade(self);
        let wake_session = Arc::clone(&session);
        let wake_sid = session_id.clone();
        let wake_mode = request.mode;
        let wake_source = request.source.clone();
        let wake_llm = llm.clone();
        let wake_handoff = request.allow_model_handoff;
        let wake_live_thinking = request.live_thinking;
        let wake_host_tools = request.host_tools.clone();
        let wake_cwd = request.cwd.clone();
        let wake_scratch_dir = request.scratch_dir.clone();
        let wake_extra_tools = request.extra_tools.clone();
        let wake_approver = request.approver.clone();
        let build_wake_request: Arc<dyn Fn() -> QueryRequest + Send + Sync> =
            Arc::new(move || QueryRequest {
                input: Vec::new(),
                session_id: Some(wake_sid.clone()),
                mode: wake_mode,
                source: wake_source.clone(),
                llm: Some(wake_llm.clone()),
                allow_model_handoff: wake_handoff,
                live_thinking: wake_live_thinking,
                host_tools: wake_host_tools.clone(),
                cwd: wake_cwd.clone(),
                scratch_dir: wake_scratch_dir.clone(),
                extra_tools: wake_extra_tools.clone(),
                approver: wake_approver.clone(),
            });
        let bg_llm = llm.clone();
        let bg_session = Arc::clone(&session);
        let sid = session_id.clone();
        let rid = run_id.clone();
        let completed_signal = completed.clone();
        let on_complete: Arc<dyn Fn(bool) + Send + Sync> = Arc::new(move |completed_cleanly| {
            active_runs.complete(&sid, &rid, &completed_signal);
            if completed_cleanly {
                assembler.processes.maybe_start_idle_nudge(&sid);
                Self::spawn_background_compaction(&weak_agent, &sid, &bg_session, &bg_llm);
                Self::arm_backend_idle_wake(
                    weak_agent.clone(),
                    sid.clone(),
                    Arc::clone(&wake_session),
                    Arc::clone(&build_wake_request),
                );
            } else {
                assembler.processes.stop_idle_nudge(&sid);
            }
        });

        let allow_model_handoff = request.allow_model_handoff
            && request.mode.policy().tools == super::run::policy::ToolAccess::Full;
        let catalog = self.model_catalog_config.read().clone();
        let factory: Arc<dyn TurnFactory> = Arc::new(AgentTurnFactory {
            assembler: Arc::clone(&self.assembler),
            session: Arc::clone(&session),
            mode: request.mode,
            session_id: session_id.clone(),
            llm,
            selection: self.selection.clone(),
            live_thinking: request.live_thinking,
            previous_llm: self.selection.previous_llm(),
            catalog,
            allow_model_handoff,
            host_tools: request.host_tools.clone(),
            extra_tools: request.extra_tools.clone(),
            approver: request.approver.clone(),
            scratch_dir: request.scratch_dir.clone(),
        });

        let run = runtime::execute_run(runtime::ExecuteRunArgs {
            run_id: run_id.clone(),
            session_id: session_id.clone(),
            session,
            initial_input: request.input,
            user_handoff_selection: (request.mode == super::tools::ToolMode::Interactive
                && request.allow_model_handoff)
                .then(|| self.selection.clone()),
            factory,
            on_complete: Some(on_complete),
        });

        // Register while holding the same map lock used by on_complete. The
        // completion token is cancelled before that callback takes the lock, so
        // this ordering closes the check/insert race that could leave a finished
        // run registered forever.
        self.active_runs
            .register(session_id, run_id, run.handle(), completed);

        Ok(run)
    }
}
