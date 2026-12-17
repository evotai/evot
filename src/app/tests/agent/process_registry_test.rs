//! `ProcessRegistry` admission and lifecycle, tested without an `Agent`.

use evot::agent::processes::ProcessRegistry;

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn acquire_is_idempotent_per_session_and_distinct_across_sessions() -> TestResult {
    let registry = ProcessRegistry::new();
    let first = registry.acquire("a")?;
    let again = registry.acquire("a")?;
    let other = registry.acquire("b")?;
    assert!(std::sync::Arc::ptr_eq(&first, &again));
    assert!(!std::sync::Arc::ptr_eq(&first, &other));
    Ok(())
}

#[test]
fn idle_unreferenced_managers_are_dropped_on_the_next_acquire() -> TestResult {
    let registry = ProcessRegistry::new();
    let idle = registry.acquire("idle")?;
    let weak = std::sync::Arc::downgrade(&idle);
    drop(idle);
    assert!(weak.upgrade().is_some());
    // The idle manager has no live work and no other owner, so acquiring for a
    // different session reclaims it instead of retaining it forever.
    let _busy = registry.acquire("busy")?;
    assert!(weak.upgrade().is_none());
    let recreated = registry.acquire("idle")?;
    assert_eq!(std::sync::Arc::strong_count(&recreated), 2);
    Ok(())
}

#[test]
fn retained_managers_stay_bounded_when_every_one_is_still_referenced() -> TestResult {
    let registry = ProcessRegistry::new();
    let mut held = Vec::new();
    for index in 0..256 {
        held.push(registry.acquire(&format!("session-{index}"))?);
    }
    let error = match registry.acquire("one-too-many") {
        Ok(_) => return Err("expected the retained-manager limit to reject".into()),
        Err(error) => error.to_string(),
    };
    assert!(error.contains("limit: 256"), "{error}");
    // Capacity applies only to new sessions, not turns of an admitted session.
    assert!(std::sync::Arc::ptr_eq(
        &held[0],
        &registry.acquire("session-0")?
    ));
    drop(held);
    // Once the holders are gone, the idle managers are reclaimed.
    registry.acquire("one-too-many")?;
    Ok(())
}

#[tokio::test]
async fn unknown_sessions_report_nothing_rather_than_failing() -> TestResult {
    let registry = ProcessRegistry::new();
    assert!(registry.summaries("missing").is_empty());
    assert_eq!(registry.blocking_waiters("missing"), 0);
    assert_eq!(registry.release_blocking_waiters("missing"), 0);
    assert_eq!(registry.pending_notifications("missing"), 0);
    assert_eq!(registry.pending_wake_notifications("missing"), 0);
    assert!(registry.stop_background("missing", "task").await?.is_none());
    assert!(registry.stop_all_background("missing").await.is_empty());
    registry.retire("missing").await;
    assert_eq!(registry.kill_all_now(), 0);
    Ok(())
}

#[tokio::test]
async fn retire_forgets_the_session_manager() -> TestResult {
    let registry = ProcessRegistry::new();
    let before = registry.acquire("s")?;
    registry.retire("s").await;
    let after = registry.acquire("s")?;
    assert!(!std::sync::Arc::ptr_eq(&before, &after));
    assert_manager_closed(&before).await?;
    Ok(())
}

async fn assert_manager_closed(manager: &evot_engine::tools::ProcessManager) -> TestResult {
    let dir = tempfile::tempdir()?;
    let request = evot_engine::tools::process::StartProcess {
        command: tokio::process::Command::new("evot-registry-test-must-not-spawn"),
        command_text: "closed manager test".into(),
        description: None,
        origin: Default::default(),
        tool_call_id: "closed".into(),
        step_index: None,
        cwd: dir.path().to_path_buf(),
        timeout: std::time::Duration::from_secs(1),
        output_dir: dir.path().to_path_buf(),
        tail_bytes: 1024,
        background_reason: None,
        background_on_timeout: false,
        is_daemon: false,
        notification_timeout: None,
    };
    let error = manager
        .start(request)
        .await
        .err()
        .ok_or("manager remained open")?;
    assert!(error.to_string().contains("closed"), "{error}");
    Ok(())
}

#[tokio::test]
async fn dropping_registry_closes_managers_even_with_external_holders() -> TestResult {
    let registry = ProcessRegistry::new();
    let manager = registry.acquire("s")?;
    drop(registry);
    assert_manager_closed(&manager).await
}

#[test]
fn agent_delegates_process_admission_and_lifecycle() {
    for agent in [
        include_str!("../../src/agent/agent.rs"),
        include_str!("../../src/agent/agent_processes.rs"),
    ] {
        assert!(!agent.contains("process_managers"));
        assert!(!agent.contains("MAX_SESSION_PROCESS_MANAGERS"));
        assert!(!agent.contains("ProcessManager::new"));
    }
    let registry = include_str!("../../src/agent/processes.rs");
    for forbidden in [
        "use crate::surface::gateway",
        "use crate::session::storage",
        "use super::Agent",
    ] {
        assert!(!registry.contains(forbidden));
    }
}

#[tokio::test]
async fn external_wake_watcher_flag_tracks_active_wait_lifetime() -> TestResult {
    let registry = std::sync::Arc::new(ProcessRegistry::new());
    assert!(!registry.has_external_wake_watcher("s"));
    let watcher_registry = std::sync::Arc::clone(&registry);
    let task = tokio::spawn(async move {
        watcher_registry
            .wait_for_wake_notification(
                "s",
                std::time::Duration::from_millis(50),
                std::time::Duration::from_secs(5),
            )
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    assert!(registry.has_external_wake_watcher("s"));
    task.abort();
    let _ = task.await;
    assert!(!registry.has_external_wake_watcher("s"));
    Ok(())
}

#[tokio::test]
async fn backend_auto_wake_opens_continuation_run_when_unwatched() -> TestResult {
    use std::sync::Arc;

    use evot::agent::Agent;
    use evot::agent::QueryRequest;
    use evot::agent::SubmitOutcome;
    use evot::agent::ToolMode;
    use evot::conf::Config;
    use evot::conf::Protocol;
    use evot::conf::ProviderProfile;
    use evot::session::storage::MemoryStorage;
    use evot_engine::provider::mock::MockProvider;
    use evot_engine::provider::mock::MockResponse;
    use evot_engine::provider::mock::MockToolCall;

    let dir = tempfile::TempDir::new()?;
    let mut config = Config::new(dir.path().to_path_buf());
    config.providers.insert("test".into(), ProviderProfile {
        protocol: Protocol::OpenAi,
        api_key: "test-key".into(),
        base_url: "http://localhost".into(),
        models: vec!["test-model".into()],
        compat_caps: Default::default(),
        route_capabilities: Default::default(),
        thinking_level: None,
        context_window: None,
        max_tokens: None,
        supports_image: None,
    });
    config.llm.provider = "test".into();
    let provider = MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "bash".into(),
            arguments: serde_json::json!({
                "command": "sleep 0.15; echo bg-wake-ok",
                "run_in_background": true,
                "description": "Quick background job",
            }),
        }]),
        MockResponse::Text("Started in background.".into()),
        MockResponse::Text("Completed after backend wake.".into()),
    ]);
    let agent = Agent::new_with_provider_for_test(
        &config,
        dir.path().to_string_lossy(),
        Arc::new(MemoryStorage::new()),
        provider,
    )?;

    let (woke_tx, woke_rx) = tokio::sync::oneshot::channel::<String>();
    let tx_slot = Arc::new(parking_lot::Mutex::new(Some(woke_tx)));
    agent.set_background_wake_handler(Some(Arc::new(move |session_id, mut run| {
        let tx_slot = Arc::clone(&tx_slot);
        tokio::spawn(async move {
            while run.next().await.is_some() {}
            if let Some(tx) = tx_slot.lock().take() {
                let _ = tx.send(session_id);
            }
        });
    })));

    let SubmitOutcome::Run(mut initial_run) = agent
        .submit(QueryRequest::text("Run job").mode(ToolMode::Interactive))
        .await?
    else {
        return Err("expected started run".into());
    };
    let initial_session = initial_run.session_id.clone();
    while initial_run.next().await.is_some() {}

    let woken_session = tokio::time::timeout(std::time::Duration::from_secs(5), woke_rx).await??;
    assert_eq!(woken_session, initial_session);
    Ok(())
}

#[tokio::test]
async fn persisted_session_schedules_survive_registry_restart_on_fs_storage() -> TestResult {
    let dir = tempfile::tempdir()?;
    let storage: std::sync::Arc<dyn evot::session::storage::Storage> = std::sync::Arc::new(
        evot::session::storage::fs::FsStorage::new(dir.path().to_path_buf()),
    );
    let session_id = "019a0000-0000-7000-8000-000000000042";

    let make_saver = |store: std::sync::Arc<dyn evot::session::storage::Storage>| {
        std::sync::Arc::new(
            move |sid: String, schedules: Vec<evot_engine::tools::PersistedSchedule>| {
                let store = std::sync::Arc::clone(&store);
                tokio::spawn(async move {
                    let _ = store.save_schedules(&sid, schedules).await;
                });
            },
        )
    };

    // Process 1 creates a session cron; ProcessRegistry persists schedules.json via callback.
    let reg1 = ProcessRegistry::new();
    reg1.set_schedule_saver(make_saver(storage.clone()));
    let mgr1 = reg1.acquire(session_id)?;
    let cron_id = mgr1.start_schedule(evot_engine::tools::StartSchedule::Cron {
        expression: "*/10 * * * *".into(),
        prompt: "Check deployment health".into(),
        max_iterations: Some(5),
        is_daemon: true,
        exact_timing: true,
        step_index: Some(12),
    })?;
    assert_eq!(cron_id, "task-12");

    // Wait briefly for the spawned async save_schedules task to flush schedules.json.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while storage.load_schedules(session_id).await?.is_empty()
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }
    let on_disk = storage.load_schedules(session_id).await?;
    assert_eq!(on_disk.len(), 1);
    assert_eq!(on_disk[0].task_id, "task-12");
    drop(reg1);
    drop(mgr1);

    // Process 2 opens the same session and restores the active cron automatically.
    let reg2 = ProcessRegistry::new();
    reg2.set_schedule_saver(make_saver(storage.clone()));
    let mgr2 = reg2.acquire(session_id)?;
    assert!(reg2.mark_schedules_restored(session_id));
    let restored = mgr2.restore_schedules(storage.load_schedules(session_id).await?);
    assert_eq!(restored, 1);
    let snap = mgr2.snapshot("task-12").ok_or("restored cron missing")?;
    assert_eq!(snap.kind, evot_engine::tools::TaskKind::Cron);
    assert!(snap.is_daemon);
    assert_eq!(snap.cron_expression.as_deref(), Some("*/10 * * * *"));

    // Retiring the session clears persisted schedules cleanly.
    reg2.retire(session_id).await;
    let clear_deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while !storage.load_schedules(session_id).await?.is_empty()
        && std::time::Instant::now() < clear_deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }
    assert!(storage.load_schedules(session_id).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn backend_idle_wake_takes_over_after_external_watcher_detaches_and_tracks_daemon_cron(
) -> TestResult {
    use std::sync::Arc;

    use evot::agent::Agent;
    use evot::agent::QueryRequest;
    use evot::agent::SubmitOutcome;
    use evot::agent::ToolMode;
    use evot::conf::Config;
    use evot::conf::Protocol;
    use evot::conf::ProviderProfile;
    use evot::session::storage::MemoryStorage;
    use evot_engine::provider::mock::MockProvider;
    use evot_engine::provider::mock::MockResponse;
    use evot_engine::provider::mock::MockToolCall;

    let reg = ProcessRegistry::new();
    let mgr = reg.acquire("sess-daemon-wake")?;
    let _cron_id = mgr.start_schedule(evot_engine::tools::StartSchedule::Cron {
        expression: "0 * * * *".into(),
        prompt: "Patrol and fix bugs".into(),
        max_iterations: None,
        is_daemon: true,
        exact_timing: false,
        step_index: Some(1),
    })?;
    assert!(!reg.has_running_agent_tasks("sess-daemon-wake"));
    assert!(reg.has_active_wake_sources("sess-daemon-wake"));
    reg.retire("sess-daemon-wake").await;

    let dir = tempfile::TempDir::new()?;
    let mut config = Config::new(dir.path().to_path_buf());
    config.providers.insert("test".into(), ProviderProfile {
        protocol: Protocol::OpenAi,
        api_key: "test-key".into(),
        base_url: "http://localhost".into(),
        models: vec!["test-model".into()],
        compat_caps: Default::default(),
        route_capabilities: Default::default(),
        thinking_level: None,
        context_window: None,
        max_tokens: None,
        supports_image: None,
    });
    config.llm.provider = "test".into();
    let provider = MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "schedule".into(),
            arguments: serde_json::json!({
                "duration_seconds": 1,
                "prompt": "Run scheduled bug fix",
            }),
        }]),
        MockResponse::Text("Scheduled 1s timer.".into()),
        MockResponse::Text("Executed scheduled bug fix.".into()),
    ]);
    let agent = Agent::new_with_provider_for_test(
        &config,
        dir.path().to_string_lossy(),
        Arc::new(MemoryStorage::new()),
        provider,
    )?;

    let (woke_tx, woke_rx) = tokio::sync::oneshot::channel::<String>();
    let tx_slot = Arc::new(parking_lot::Mutex::new(Some(woke_tx)));
    agent.set_background_wake_handler(Some(Arc::new(move |session_id, mut run| {
        let tx_slot = Arc::clone(&tx_slot);
        tokio::spawn(async move {
            while run.next().await.is_some() {}
            if let Some(tx) = tx_slot.lock().take() {
                let _ = tx.send(session_id);
            }
        });
    })));

    let SubmitOutcome::Run(mut initial_run) = agent
        .submit(QueryRequest::text("/schedule fix bug").mode(ToolMode::Interactive))
        .await?
    else {
        return Err("expected started run".into());
    };
    let initial_session = initial_run.session_id.clone();

    // Simulate an attached TUI watcher still polling when the initial turn finishes,
    // then detaching (e.g. user switches session) BEFORE the 1s timer fires.
    let agent_watcher = Arc::clone(&agent);
    let watched_sid = initial_session.clone();
    let watcher_task = tokio::spawn(async move {
        let _ = agent_watcher
            .wait_for_process_wake(&watched_sid, 50, 250)
            .await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    while initial_run.next().await.is_some() {}
    watcher_task.await?;

    let woken_session = tokio::time::timeout(std::time::Duration::from_secs(5), woke_rx).await??;
    assert_eq!(woken_session, initial_session);
    Ok(())
}

#[tokio::test]
async fn restore_session_schedules_loads_persisted_cron_without_running_a_turn() -> TestResult {
    use std::sync::Arc;

    use evot::agent::Agent;
    use evot::conf::Config;
    use evot_engine::tools::PersistedSchedule;
    use evot_engine::tools::TaskKind;

    let dir = tempfile::tempdir()?;
    let config = Config::new(dir.path().to_path_buf());
    let agent = Agent::new(&config, dir.path().to_string_lossy().as_ref())?;
    let session_id = "019a0000-0000-7000-8000-000000000099";

    agent
        .storage()
        .save_schedules(session_id, vec![PersistedSchedule {
            task_id: "task-7".into(),
            step_index: Some(7),
            kind: TaskKind::Cron,
            prompt: "Patrol production cluster".into(),
            started_at_ms: 1_700_000_000_000,
            duration_ms: None,
            fires_at_ms: None,
            last_scheduled_slot_ms: None,
            cancel_on: None,
            cron_expression: Some("0 * * * *".into()),
            exact_timing: false,
            max_iterations: None,
            iterations_completed: 1,
            is_daemon: true,
        }])
        .await?;

    // Before restoring, no ProcessManager exists for this resumed session.
    assert!(agent.background_processes(session_id).is_empty());

    // Restoring loads persisted schedules immediately so TUI active items show them.
    let restored = agent.restore_session_schedules(session_id).await?;
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].task_id, "task-7");
    assert_eq!(restored[0].kind, TaskKind::Cron);
    assert!(restored[0].is_daemon);
    assert_eq!(
        restored[0].timer_prompt.as_deref(),
        Some("Patrol production cluster")
    );

    // Subsequent calls are idempotent and background_processes now reports the live cron.
    let again = agent.restore_session_schedules(session_id).await?;
    assert_eq!(again.len(), 1);
    assert_eq!(agent.background_processes(session_id).len(), 1);
    drop(Arc::new(agent));
    Ok(())
}

#[tokio::test]
async fn backend_idle_wake_does_not_steal_notification_during_tui_handoff_grace() -> TestResult {
    use std::sync::atomic::AtomicBool;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    use evot::agent::Agent;
    use evot::agent::QueryRequest;
    use evot::agent::SubmitOutcome;
    use evot::agent::ToolMode;
    use evot::conf::Config;
    use evot::conf::Protocol;
    use evot::conf::ProviderProfile;
    use evot::session::storage::MemoryStorage;
    use evot_engine::provider::mock::MockProvider;
    use evot_engine::provider::mock::MockResponse;
    use evot_engine::provider::mock::MockToolCall;

    let dir = tempfile::TempDir::new()?;
    let mut config = Config::new(dir.path().to_path_buf());
    config.providers.insert("test".into(), ProviderProfile {
        protocol: Protocol::OpenAi,
        api_key: "test-key".into(),
        base_url: "http://localhost".into(),
        models: vec!["test-model".into()],
        compat_caps: Default::default(),
        route_capabilities: Default::default(),
        thinking_level: None,
        context_window: None,
        max_tokens: None,
        supports_image: None,
    });
    config.llm.provider = "test".into();
    let provider = MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "schedule".into(),
            arguments: serde_json::json!({
                "duration_seconds": 1,
                "prompt": "Scan production logs",
            }),
        }]),
        MockResponse::Text("Scheduled.".into()),
        MockResponse::Text("Scanned production logs.".into()),
    ]);
    let agent = Agent::new_with_provider_for_test(
        &config,
        dir.path().to_string_lossy(),
        Arc::new(MemoryStorage::new()),
        provider,
    )?;

    let backend_stole = Arc::new(AtomicBool::new(false));
    let backend_stole_flag = Arc::clone(&backend_stole);
    agent.set_background_wake_handler(Some(Arc::new(move |_session_id, mut run| {
        backend_stole_flag.store(true, Ordering::SeqCst);
        tokio::spawn(async move { while run.next().await.is_some() {} });
    })));

    let SubmitOutcome::Run(mut initial_run) = agent
        .submit(QueryRequest::text("/schedule scan logs").mode(ToolMode::Interactive))
        .await?
    else {
        return Err("expected started run".into());
    };
    let session_id = initial_run.session_id.clone();
    while initial_run.next().await.is_some() {}

    // TUI wake loop watches the session, receives `woke == true` when the 1s
    // timer fires, and then takes ~150ms across the NAPI/JS boundary before
    // submitting the empty-text wake turn.
    let woke = agent.wait_for_process_wake(&session_id, 100, 5000).await;
    assert!(woke, "TUI watcher should wake when the 1s timer fires");
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !backend_stole.load(Ordering::SeqCst),
        "backend idle wake must defer during the TUI handoff grace window"
    );
    assert!(
        agent.pending_process_wake_notifications(&session_id) > 0,
        "notification must remain queued for the TUI wake run"
    );

    let SubmitOutcome::Run(mut wake_run) = agent
        .submit(
            QueryRequest::text("")
                .session_id(Some(session_id.clone()))
                .mode(ToolMode::Interactive),
        )
        .await?
    else {
        return Err("expected TUI wake run".into());
    };
    while wake_run.next().await.is_some() {}
    assert!(!backend_stole.load(Ordering::SeqCst));
    let entries = agent.storage().load_active_entries(&session_id).await?;
    let saw_assistant = entries.iter().any(|entry| {
        serde_json::to_string(&entry.item)
            .map(|raw| raw.contains("Scanned production logs."))
            .unwrap_or(false)
    });
    assert!(
        saw_assistant,
        "TUI wake run should consume the timer notification and complete the turn"
    );
    Ok(())
}
