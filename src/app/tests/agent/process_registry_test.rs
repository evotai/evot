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
