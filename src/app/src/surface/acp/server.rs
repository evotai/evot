//! ACP v1 method handlers and the per-connection read loop.

use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::Arc;

use agent_client_protocol_schema::v1 as acp;
use agent_client_protocol_schema::ProtocolVersion;
use futures::StreamExt;
use parking_lot::Mutex;
use parking_lot::RwLock;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::task::JoinSet;
use tokio_util::codec::FramedRead;
use tokio_util::codec::LinesCodec;
use tokio_util::codec::LinesCodecError;
use tokio_util::sync::CancellationToken;

use super::config_reload::ConfigFiles;
use super::connection::to_value;
use super::connection::write_frames;
use super::connection::Connection;
use super::connection::Inbound;
use super::errors;
use super::errors::internal;
use super::history::history_updates;
use super::mcp;
use super::models::model_options;
use super::permission::AcpApprover;
use super::projection::TurnProjection;
use super::prompt::prepare_input;
use super::prompt::prompt_input;
use super::tasks;
use super::AcpOptions;
use crate::agent::models::unavailable_model_error;
use crate::agent::models::ModelSelection;
use crate::agent::Agent;
use crate::agent::QueryRequest;
use crate::agent::SubmitOutcome;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::conf::Config;

/// Largest accepted inbound frame, including base64-encoded image prompts.
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MODEL_CONFIG_ID: &str = "model";

type RpcResult<T> = std::result::Result<T, acp::Error>;

/// Serve ACP on this process's stdin/stdout until stdin closes. Stdout
/// carries protocol frames only; diagnostics go to tracing.
pub async fn serve_stdio(config: Config, options: AcpOptions) -> Result<()> {
    let agent = if options.ephemeral {
        crate::agent::bootstrap::build_ephemeral_agent(&config).await?
    } else {
        crate::agent::bootstrap::build_agent(&config).await?
    };
    serve(
        agent,
        config,
        options,
        tokio::io::stdin(),
        tokio::io::stdout(),
    )
    .await
}

/// Serve ACP on an arbitrary byte stream until `reader` reaches end of input.
/// In-flight prompts are cancelled when the client disconnects.
pub async fn serve<R, W>(
    agent: Arc<Agent>,
    config: Config,
    options: AcpOptions,
    reader: R,
    writer: W,
) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (connection, frames_out) = Connection::new();
    let writer = tokio::spawn(write_frames(writer, frames_out));
    let files = ConfigFiles::for_config(&config)?.map(tokio::sync::Mutex::new);
    let server = Arc::new(Server {
        agent,
        mcp_enabled: options.mode == crate::agent::ToolMode::Interactive,
        config: RwLock::new(config),
        files,
        options,
        connection: Arc::new(connection),
        sessions: Mutex::new(HashMap::new()),
    });

    let mut frames = FramedRead::new(reader, LinesCodec::new_with_max_length(MAX_FRAME_BYTES));
    let mut prompts = JoinSet::new();
    let mut read_error = None;
    while let Some(frame) = frames.next().await {
        match frame {
            Ok(line) if line.trim().is_empty() => {}
            Ok(line) => server.dispatch(&line, &mut prompts).await,
            Err(LinesCodecError::MaxLineLengthExceeded) => {
                // The codec skips to the next newline; the stream stays usable.
                server.connection.error(
                    Value::Null,
                    acp::Error::invalid_request().data(Value::from("frame too large")),
                );
            }
            Err(LinesCodecError::Io(error)) => {
                read_error = Some(error);
                break;
            }
        }
        while prompts.try_join_next().is_some() {}
    }

    server.disconnect();
    while prompts.join_next().await.is_some() {}
    drop(server);
    match writer.await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!("acp: output closed: {error}"),
        Err(error) => tracing::warn!("acp: writer task failed: {error}"),
    }
    match read_error {
        Some(error) => Err(EvotError::Io(error)),
        None => Ok(()),
    }
}

/// Connection-scoped state of one ACP session.
struct SessionState {
    mcp_tools: mcp::Tools,
    /// Per-session model choice; switching it never moves other sessions.
    selection: Arc<ModelSelection>,
    /// Tools the client chose to always allow in this session.
    always_allowed: Arc<Mutex<HashSet<String>>>,
    prompt: Option<Arc<ActivePrompt>>,
    /// Ends the session's task notifications when the session leaves this
    /// connection.
    _watch: tokio_util::sync::DropGuard,
}

#[derive(Default)]
struct ActivePrompt {
    cancel: CancellationToken,
    finished: CancellationToken,
    /// Only an idle wait can yield. A new request and a background report
    /// compete to take the same token; exactly one can start the next run.
    idle: Mutex<Option<CancellationToken>>,
}

/// Reserved synchronously in wire order, before spawning or waiting on reload.
struct AdmittedPrompt {
    mcp_tools: mcp::Tools,
    input: Vec<evot_engine::Content>,
    selection: Arc<ModelSelection>,
    always_allowed: Arc<Mutex<HashSet<String>>>,
    session_id: String,
    active: Arc<ActivePrompt>,
}

struct Server {
    mcp_enabled: bool,
    agent: Arc<Agent>,
    /// Model catalog and providers. A long-lived ACP process reloads this
    /// when the files it was loaded from change; see [`Server::refresh_config`].
    config: RwLock<Config>,
    /// Files behind `config`; `None` for an in-memory config.
    files: Option<tokio::sync::Mutex<ConfigFiles>>,
    options: AcpOptions,
    connection: Arc<Connection>,
    /// Sessions created or resumed on this connection. Prompts are accepted
    /// only for these, as ACP requires.
    sessions: Mutex<HashMap<String, SessionState>>,
}

impl Server {
    async fn dispatch(self: &Arc<Self>, line: &str, prompts: &mut JoinSet<()>) {
        match Inbound::parse(line) {
            // Prompts run concurrently so cancel and other requests get through.
            Ok(Inbound::Request { id, method, params }) if method == "session/prompt" => {
                match self.admit_prompt(params).await {
                    Ok(prompt) => {
                        let server = self.clone();
                        prompts.spawn(async move {
                            let _finished = PromptFinished {
                                server: server.clone(),
                                session_id: prompt.session_id.clone(),
                                active: prompt.active.clone(),
                            };
                            let result = server.prompt(prompt).await;
                            server.connection.reply(id, result);
                        });
                    }
                    Err(error) => self.connection.error(id, error),
                }
            }
            // Stopping waits for the process to exit; keep reading meanwhile.
            Ok(Inbound::Request { id, method, params }) if method == tasks::STOP_METHOD => {
                let server = self.clone();
                prompts.spawn(async move {
                    let result = server.stop_task(params).await;
                    server.connection.reply(id, result);
                });
            }
            Ok(Inbound::Request { id, method, params }) => {
                let result = self.request(&method, params).await;
                self.connection.reply(id, result);
            }
            Ok(Inbound::Notification { method, params }) => {
                if method == "session/cancel" {
                    if let Ok(cancel) = serde_json::from_value::<acp::CancelNotification>(params) {
                        self.cancel_prompt(&cancel.session_id.0);
                    }
                }
            }
            Ok(Inbound::Response { id, frame }) => self.connection.resolve(&id, frame),
            Err(error) => self.connection.error(Value::Null, error),
        }
    }

    async fn request(&self, method: &str, params: Value) -> RpcResult<Value> {
        match method {
            "initialize" => to_value(self.initialize(parse(params)?)),
            "authenticate" => to_value(acp::AuthenticateResponse::new()),
            "session/new" => to_value(self.new_session(parse(params)?).await?),
            "session/load" => to_value(self.load_session(parse(params)?).await?),
            "session/resume" => to_value(self.resume_session(parse(params)?).await?),
            "session/list" => to_value(self.list_sessions(parse(params)?).await?),
            "session/close" => to_value(self.close_session(parse(params)?).await?),
            "session/delete" => to_value(self.delete_session(parse(params)?).await?),
            "session/set_config_option" => to_value(self.set_config_option(parse(params)?).await?),
            _ => Err(acp::Error::method_not_found()),
        }
    }

    fn initialize(&self, _request: acp::InitializeRequest) -> acp::InitializeResponse {
        // Only v1 exists; ACP has the agent answer with its latest version
        // when it does not support the requested one.
        acp::InitializeResponse::new(ProtocolVersion::V1)
            .agent_capabilities(
                acp::AgentCapabilities::new()
                    .load_session(true)
                    .mcp_capabilities(acp::McpCapabilities::new().http(self.mcp_enabled))
                    .prompt_capabilities(
                        acp::PromptCapabilities::new()
                            .image(true)
                            .embedded_context(true),
                    )
                    .session_capabilities(
                        acp::SessionCapabilities::new()
                            .list(acp::SessionListCapabilities::new())
                            .resume(acp::SessionResumeCapabilities::new())
                            .close(acp::SessionCloseCapabilities::new())
                            .delete(acp::SessionDeleteCapabilities::new()),
                    )
                    .meta(tasks::capability()),
            )
            .agent_info(acp::Implementation::new(
                "evot",
                self.options.agent_version.clone(),
            ))
    }

    async fn new_session(
        &self,
        request: acp::NewSessionRequest,
    ) -> RpcResult<acp::NewSessionResponse> {
        let cwd = absolute_dir(&request.cwd)?;
        let tools = mcp::connect(request.mcp_servers, &cwd, self.mcp_enabled).await?;
        self.refresh_config().await;
        let meta = self
            .agent
            .create_session_in("acp", Some(cwd))
            .await
            .map_err(internal)?;
        let config = self.config.read();
        let selection = Arc::new(ModelSelection::new(self.agent.llm()));
        let options = Self::config_options(&config, &selection);
        self.register(&meta.session_id, selection, tools);
        Ok(acp::NewSessionResponse::new(meta.session_id).config_options(options))
    }

    async fn resume_session(
        &self,
        request: acp::ResumeSessionRequest,
    ) -> RpcResult<acp::ResumeSessionResponse> {
        let options = self
            .reopen(&request.session_id.0, false, request.mcp_servers)
            .await?;
        Ok(acp::ResumeSessionResponse::new().config_options(options))
    }

    /// Like `session/resume`, after replaying the stored conversation as
    /// `session/update` notifications. They share the reply's channel, so
    /// the client receives all of them before the response.
    async fn load_session(
        &self,
        request: acp::LoadSessionRequest,
    ) -> RpcResult<acp::LoadSessionResponse> {
        let options = self
            .reopen(&request.session_id.0, true, request.mcp_servers)
            .await?;
        Ok(acp::LoadSessionResponse::new().config_options(options))
    }

    /// Registers a stored session on this connection, back on its saved model.
    async fn reopen(
        &self,
        session_id: &str,
        replay: bool,
        servers: Vec<acp::McpServer>,
    ) -> RpcResult<Vec<acp::SessionConfigOption>> {
        // Dispatch admits prompts in wire order. No new prompt can start on this
        // connection between this check and registration.
        self.release_idle_prompt(session_id).await?;
        let sessions = self.agent.sessions();
        let meta = sessions
            .find(session_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| acp::Error::resource_not_found(None))?;
        let tools = mcp::connect(servers, &meta.cwd, self.mcp_enabled).await?;
        if replay {
            let transcript = sessions
                .resume_transcript(session_id)
                .await
                .map_err(internal)?;
            for update in history_updates(&transcript) {
                self.connection.update(session_id, update);
            }
        }
        self.refresh_config().await;
        let config = self.config.read();
        let selection = Arc::new(ModelSelection::new(self.agent.llm()));
        if !meta.provider.is_empty() && !meta.model.is_empty() {
            // A saved model that is no longer served stays selected, marked
            // unavailable, instead of silently continuing on another model.
            let spec = format!("{}:{}", meta.provider, meta.model);
            if let Err(error) = selection.select_by_spec(&config, &spec) {
                match selection.reload_provider_for_resume(&config, &spec) {
                    Ok(true) => tracing::info!("acp: resume follows saved model: {error}"),
                    Ok(false) => {
                        tracing::info!("acp: resume keeps saved model unavailable: {error}")
                    }
                    Err(error) => tracing::info!("acp: resume keeps current model: {error}"),
                }
            }
        }
        let options = Self::config_options(&config, &selection);
        self.register(session_id, selection, tools);
        Ok(options)
    }

    async fn list_sessions(
        &self,
        request: acp::ListSessionsRequest,
    ) -> RpcResult<acp::ListSessionsResponse> {
        let cwd = request.cwd.as_deref().map(absolute_dir).transpose()?;
        let sessions = self
            .agent
            .sessions()
            .list(0)
            .await
            .map_err(internal)?
            .into_iter()
            .filter(|meta| cwd.as_ref().is_none_or(|cwd| &meta.cwd == cwd))
            .map(|meta| {
                let title = meta.custom_title.or(meta.title);
                acp::SessionInfo::new(meta.session_id, meta.cwd)
                    .title(title)
                    .updated_at(meta.updated_at)
            })
            .collect();
        Ok(acp::ListSessionsResponse::new(sessions))
    }

    async fn close_session(
        &self,
        request: acp::CloseSessionRequest,
    ) -> RpcResult<acp::CloseSessionResponse> {
        let session_id = request.session_id.0.to_string();
        self.stop_prompt(&session_id).await?;
        self.sessions
            .lock()
            .remove(&session_id)
            .ok_or_else(|| acp::Error::resource_not_found(None))?;
        Ok(acp::CloseSessionResponse::new())
    }

    /// Removes a session from storage, so `session/list` no longer shows it.
    /// A prompt running in it on this connection is stopped first.
    async fn delete_session(
        &self,
        request: acp::DeleteSessionRequest,
    ) -> RpcResult<acp::DeleteSessionResponse> {
        let session_id = request.session_id.0.to_string();
        self.stop_prompt(&session_id).await?;
        let stored = self
            .agent
            .delete_session(&session_id)
            .await
            .map_err(internal)?;
        if self.sessions.lock().remove(&session_id).is_none() && !stored {
            return Err(acp::Error::resource_not_found(None));
        }
        Ok(acp::DeleteSessionResponse::new())
    }

    async fn set_config_option(
        &self,
        request: acp::SetSessionConfigOptionRequest,
    ) -> RpcResult<acp::SetSessionConfigOptionResponse> {
        if request.config_id.0.as_ref() != MODEL_CONFIG_ID {
            return Err(acp::Error::invalid_params().data(Value::from("unknown config option")));
        }
        let acp::SessionConfigOptionValue::ValueId { value } = request.value else {
            return Err(acp::Error::invalid_params().data(Value::from("model expects a value id")));
        };
        let selection = self
            .sessions
            .lock()
            .get(request.session_id.0.as_ref())
            .map(|state| state.selection.clone())
            .ok_or_else(|| acp::Error::resource_not_found(None))?;
        // Clients validate the saved model against the catalog this process
        // advertised. Re-read it first, as restarting the agent would.
        self.refresh_config().await;
        let config = self.config.read();
        selection
            .select_by_spec(&config, &value.0)
            .map_err(|error| acp::Error::invalid_params().data(Value::from(error.to_string())))?;
        Ok(acp::SetSessionConfigOptionResponse::new(
            Self::config_options(&config, &selection),
        ))
    }

    // Dispatch is serial. Only wait for a settled prompt to queue its reply,
    // never for a running model or a tool that might need a client response.
    async fn release_idle_prompt(&self, session_id: &str) -> RpcResult<()> {
        let prompt = self
            .sessions
            .lock()
            .get(session_id)
            .and_then(|s| s.prompt.clone());
        if let Some(prompt) = prompt {
            prompt
                .idle
                .lock()
                .take()
                .ok_or_else(prompt_running)?
                .cancel();
            prompt.finished.cancelled().await;
        }
        Ok(())
    }

    async fn admit_prompt(&self, params: Value) -> RpcResult<AdmittedPrompt> {
        let request: acp::PromptRequest = parse(params)?;
        let session_id = request.session_id.0.to_string();
        let input = prompt_input(&request.prompt)?;
        self.release_idle_prompt(&session_id).await?;
        let mut sessions = self.sessions.lock();
        let state = sessions
            .get_mut(&session_id)
            .ok_or_else(|| acp::Error::resource_not_found(None))?;
        let active = Arc::new(ActivePrompt::default());
        state.prompt = Some(active.clone());
        Ok(AdmittedPrompt {
            mcp_tools: state.mcp_tools.clone(),
            selection: state.selection.clone(),
            always_allowed: state.always_allowed.clone(),
            input,
            session_id,
            active,
        })
    }

    async fn prompt(self: &Arc<Self>, prompt: AdmittedPrompt) -> RpcResult<acp::PromptResponse> {
        let AdmittedPrompt {
            mcp_tools,
            input,
            selection,
            always_allowed,
            session_id,
            active,
        } = prompt;
        let cancel = &active.cancel;
        // Admission reserved this prompt before dispatch read another frame.
        // Keep expensive image work off that path so cancel/close/disconnect
        // can drop preparation without waiting for a decoder to finish.
        let input = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                return Ok(acp::PromptResponse::new(acp::StopReason::Cancelled));
            }
            result = prepare_input(input) => result?,
        };
        self.refresh_config().await;
        if cancel.is_cancelled() {
            return Ok(acp::PromptResponse::new(acp::StopReason::Cancelled));
        }
        let llm = selection.snapshot();
        if llm.provider.is_empty() {
            return Err(errors::no_model());
        }
        if selection.refuses(&llm) {
            return Err(errors::failure(
                acp::Error::invalid_request(),
                &unavailable_model_error(&llm.provider, &llm.model).to_string(),
            ));
        }
        let build_query = |input: Vec<evot_engine::Content>| {
            let mut query = QueryRequest::with_input(input)
                .session_id(Some(session_id.clone()))
                .mode(self.options.mode)
                .llm(llm.clone())
                .source("acp");
            query.extra_tools = mcp_tools.clone();
            if self.options.asks_permission() {
                query = query.approver(Arc::new(AcpApprover {
                    connection: self.connection.clone(),
                    session_id: session_id.clone(),
                    always_allowed: always_allowed.clone(),
                }));
            }
            query
        };
        let mut run = match self
            .agent
            .submit(build_query(input))
            .await
            .map_err(internal)?
        {
            SubmitOutcome::Run(run) => run,
            SubmitOutcome::Command(message) => {
                let chunk = acp::ContentChunk::new(acp::ContentBlock::from(message));
                self.connection
                    .update(&session_id, acp::SessionUpdate::AgentMessageChunk(chunk));
                return Ok(acp::PromptResponse::new(acp::StopReason::EndTurn));
            }
        };

        let mut projection = TurnProjection::new(self.options.asks_permission());
        loop {
            // A cancel that raced submission found no run to abort.
            if cancel.is_cancelled() {
                self.agent.abort_run(&session_id);
            }
            while let Some(event) = run.next().await {
                if let Some(update) = projection.apply(&event) {
                    self.connection.update(&session_id, update);
                }
            }
            // ACP requires `cancelled` after session/cancel, whatever the run did.
            if cancel.is_cancelled() {
                return Ok(acp::PromptResponse::new(acp::StopReason::Cancelled));
            }
            // ACP has no agent-initiated turns, and this server registers no
            // idle wake handler. Keep the prompt open while background work
            // that will report back is pending, and continue in the same turn
            // once it does, instead of leaving its result for the next prompt.
            if !projection.settled() || !self.await_background(&session_id, &active).await {
                break;
            }
            run = match self
                .agent
                .submit(build_query(Vec::new()))
                .await
                .map_err(internal)?
            {
                SubmitOutcome::Run(run) => run,
                SubmitOutcome::Command(_) => break,
            };
        }
        if cancel.is_cancelled() {
            return Ok(acp::PromptResponse::new(acp::StopReason::Cancelled));
        }
        projection
            .finish()
            .map(acp::PromptResponse::new)
            .map_err(|message| errors::run_failed(&message))
    }

    /// Wait until a wake notification for `session_id` is pending. False when
    /// no finite background work remains to report, a new prompt superseded the
    /// wait, or the prompt was cancelled.
    async fn await_background(&self, session_id: &str, active: &ActivePrompt) -> bool {
        const COALESCE_MS: u64 = 100;
        // Work that ends without a wake (a user stop) is noticed only between
        // slices, so this bounds how long the prompt outlives it.
        const SLICE_MS: u64 = 500;
        let idle = active.cancel.child_token();
        *active.idle.lock() = Some(idle.clone());
        while !idle.is_cancelled() {
            // Read before the queue: work is dropped only after its report is
            // queued, so a report cannot slip in between the two checks.
            let working = self.agent.has_finite_background_work(session_id);
            if self.agent.pending_process_wake_notifications(session_id) > 0 {
                return active.idle.lock().take().is_some();
            }
            if !working {
                return false;
            }
            tokio::select! {
                biased;
                _ = idle.cancelled() => break,
                _ = self.agent.wait_for_process_wake(session_id, COALESCE_MS, SLICE_MS) => {}
            }
        }
        false
    }

    fn register(&self, session_id: &str, selection: Arc<ModelSelection>, mcp_tools: mcp::Tools) {
        let watch = CancellationToken::new();
        // A session registered again replaces its state, whose guard ends the
        // earlier watch.
        tasks::watch(
            self.agent.clone(),
            self.connection.clone(),
            session_id.to_string(),
            watch.clone(),
        );
        self.sessions
            .lock()
            .insert(session_id.to_string(), SessionState {
                selection,
                mcp_tools,
                always_allowed: Arc::default(),
                prompt: None,
                _watch: watch.drop_guard(),
            });
    }

    /// `_evot/background_tasks/stop`: stop one running background task of a
    /// session on this connection. `stopped` is false when it was not running.
    async fn stop_task(&self, params: Value) -> RpcResult<Value> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct StopTask {
            session_id: String,
            task_id: String,
        }
        let request: StopTask = parse(params)?;
        if !self.sessions.lock().contains_key(&request.session_id) {
            return Err(acp::Error::resource_not_found(None));
        }
        let stopped = self
            .agent
            .stop_background_process(&request.session_id, &request.task_id)
            .await
            .map_err(|error| acp::Error::invalid_params().data(Value::from(error.to_string())))?;
        Ok(serde_json::json!({"stopped": stopped.is_some()}))
    }

    fn cancel_prompt(&self, session_id: &str) {
        if let Some(state) = self.sessions.lock().get(session_id) {
            if let Some(prompt) = &state.prompt {
                self.abort(session_id, prompt);
            }
        }
    }

    /// Wait for admission as well as the engine run: a prompt inside submit()
    /// can still write session state before the engine registers a run to abort.
    async fn stop_prompt(&self, session_id: &str) -> RpcResult<()> {
        let prompt = self
            .sessions
            .lock()
            .get(session_id)
            .and_then(|s| s.prompt.clone());
        if let Some(prompt) = prompt {
            self.abort(session_id, &prompt);
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                prompt.finished.cancelled(),
            )
            .await
            .map_err(|_| acp::Error::internal_error().data(Value::from("prompt did not stop")))?;
        }
        Ok(())
    }

    fn abort(&self, session_id: &str, prompt: &ActivePrompt) {
        prompt.cancel.cancel();
        self.agent.abort_run(session_id);
    }

    /// Client disconnected: stop every running prompt and task notification.
    fn disconnect(&self) {
        self.connection.close();
        for (session_id, state) in self.sessions.lock().drain() {
            if let Some(prompt) = &state.prompt {
                self.abort(&session_id, prompt);
            }
        }
    }

    /// Reload the config when a file it was loaded from changed since the
    /// last load: the cloud catalog cache, cloud login, env file or TOML.
    /// Other evot processes rewrite them (`evot login`, the REPL's catalog
    /// sync, key recovery), and without this a long-lived ACP process keeps
    /// rejecting models its startup snapshot lacked until the client
    /// restarts it. A failed reload keeps the current config and retries on
    /// the next request.
    async fn refresh_config(&self) {
        let Some(files) = &self.files else {
            return;
        };
        // Serialize check/load/publication so a slower request cannot publish
        // an older config after a newer refresh. Never hold a parking_lot
        // guard across the worker await.
        let mut files = files.lock().await;
        let snapshot = files.clone();
        let loaded = crate::base::blocking::blocking_io("acp config reload", move |cancel| {
            snapshot.reload(cancel)
        })
        .await;
        match loaded {
            Ok(Some((fresh, observed))) => {
                // Config -> selection is the same lock order as explicit model
                // switches and session registration. No reader may rebuild a
                // session from the old config after its selection was refreshed.
                let mut config = self.config.write();
                let landing = self.agent.reload_selection(&fresh);
                for state in self.sessions.lock().values() {
                    // Admitted runs own their LlmConfig copies. Refreshing the
                    // session only affects its next prompt and keeps effort.
                    state.selection.reload_selection(&fresh);
                }
                tracing::info!(?landing, "acp: reloaded config after its files changed");
                *config = fresh;
                files.accept(observed);
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!("acp: config reload failed, keeping current config: {error}");
            }
        }
    }

    /// The model selector: configured specs and legacy cloud group aliases,
    /// plus the session's current choice when it is not among them.
    fn config_options(
        config: &Config,
        selection: &ModelSelection,
    ) -> Vec<acp::SessionConfigOption> {
        let current = selection.snapshot();
        if current.provider.is_empty() || current.model.is_empty() {
            return Vec::new();
        }
        let current_value = format!("{}:{}", current.provider, current.model);
        let mut options = model_options(config);
        if !options
            .iter()
            .any(|option| option.value.0.as_ref() == current_value)
        {
            options.push(
                acp::SessionConfigSelectOption::new(current_value.clone(), current.model.clone())
                    .description(current.provider.clone()),
            );
        }
        vec![
            acp::SessionConfigOption::select(MODEL_CONFIG_ID, "Model", current_value, options)
                .category(acp::SessionConfigOptionCategory::Model),
        ]
    }
}

/// Clears the session's running prompt however the prompt task ends.
struct PromptFinished {
    server: Arc<Server>,
    session_id: String,
    active: Arc<ActivePrompt>,
}

impl Drop for PromptFinished {
    fn drop(&mut self) {
        if let Some(state) = self.server.sessions.lock().get_mut(&self.session_id) {
            state.prompt = None;
        }
        self.active.finished.cancel();
    }
}

fn prompt_running() -> acp::Error {
    acp::Error::invalid_request().data(Value::from("a prompt is already running in this session"))
}

fn parse<T: DeserializeOwned>(params: Value) -> RpcResult<T> {
    serde_json::from_value(params)
        .map_err(|error| acp::Error::invalid_params().data(Value::from(error.to_string())))
}

/// ACP session paths must be absolute; evot also needs the directory to
/// exist. Canonical, so it compares equal to the cwd stored with sessions.
fn absolute_dir(path: &std::path::Path) -> RpcResult<String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(acp::Error::invalid_params()
            .data(Value::from("cwd must be an existing absolute directory")));
    }
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    Ok(path.to_string_lossy().to_string())
}
