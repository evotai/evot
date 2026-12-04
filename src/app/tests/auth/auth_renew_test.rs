use std::ffi::OsString;
use std::path::Path;

use evot::auth;
use evot::auth::AuthState;
use evot::auth::CatalogOutcome;
use evot::auth::RefreshOutcome;
use wiremock::matchers::body_json;
use wiremock::matchers::header;
use wiremock::matchers::method;
use wiremock::matchers::path;
use wiremock::Mock;
use wiremock::MockServer;
use wiremock::ResponseTemplate;

use crate::conf_load_test::env_lock;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

const LEGACY: &str = include_str!("../fixtures/schema/auth-state-v1-without-expiry.json");
const HOUR_MS: i64 = 60 * 60 * 1000;

/// `AuthState` exactly as released before rotation; it never denied unknown fields.
#[derive(serde::Deserialize)]
#[allow(dead_code)]
struct LegacyAuthState {
    #[serde(default)]
    version: u32,
    server_base_url: String,
    user: auth::CloudUser,
    cli_token: String,
    refresh_token: String,
    models_synced_at: i64,
}

fn login(
    server: &str,
    access: &str,
    refresh: &str,
    expires_at: Option<i64>,
) -> TestResult<AuthState> {
    let mut state: AuthState = serde_json::from_str(LEGACY)?;
    state.server_base_url = server.into();
    state.cli_token = access.into();
    state.refresh_token = refresh.into();
    state.cli_token_expires_at = expires_at;
    Ok(state)
}

/// Run `body` with HOME pointing at a fresh profile holding `state`.
fn with_home(state: Option<&AuthState>, body: impl AsyncFnOnce(&Path) -> TestResult) -> TestResult {
    let _guard = env_lock().lock().map_err(|_| "env lock poisoned")?;
    let home = tempfile::tempdir()?;
    std::fs::create_dir_all(home.path().join(".evotai"))?;
    let original = std::env::var_os("HOME");
    std::env::set_var("HOME", home.path());
    let result = (|| -> TestResult {
        if let Some(state) = state {
            auth::save_auth(state)?;
        }
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(body(home.path()))
    })();
    restore(original);
    result
}

fn restore(value: Option<OsString>) {
    match value {
        Some(value) => std::env::set_var("HOME", value),
        None => std::env::remove_var("HOME"),
    }
}

fn now() -> i64 {
    evot_engine::now_ms() as i64
}

async fn mount_rotation(server: &MockServer, refresh: &str, next: (&str, &str), times: u64) {
    Mock::given(method("POST"))
        .and(path("/v1/auth/token"))
        .and(body_json(serde_json::json!({ "refresh_token": refresh })))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "status": "success", "cli_token": next.0, "refresh_token": next.1,
            "expires_in_ms": 24 * HOUR_MS,
            "user": {"id": "u1", "name": "bo", "email": "bo@test.dev"},
        })))
        .expect(times)
        .mount(server)
        .await;
}

#[test]
fn auth_state_schema_reads_both_directions() -> TestResult {
    let legacy: AuthState = serde_json::from_str(LEGACY)?;
    assert_eq!(legacy.cli_token_expires_at, None);
    assert!(auth::renew::needs_refresh(&legacy, now()));
    // Without a deadline, the current writer keeps the historical shape.
    let rewritten: serde_json::Value = serde_json::to_value(&legacy)?;
    assert_eq!(
        rewritten,
        serde_json::from_str::<serde_json::Value>(LEGACY)?
    );

    let current = AuthState {
        cli_token_expires_at: Some(now() + 24 * HOUR_MS),
        ..legacy
    };
    let written = serde_json::to_string(&current)?;
    let old: LegacyAuthState = serde_json::from_str(&written)?;
    assert_eq!(
        (old.cli_token.as_str(), old.refresh_token.as_str()),
        (current.cli_token.as_str(), current.refresh_token.as_str())
    );
    assert!(!auth::renew::needs_refresh(&current, now()));
    assert!(auth::renew::needs_refresh(
        &AuthState {
            cli_token_expires_at: Some(now() + auth::renew::REFRESH_AHEAD_MS),
            ..current
        },
        now(),
    ));
    Ok(())
}

#[test]
fn a_login_near_expiry_rotates_once_and_keeps_its_identity() -> TestResult {
    let near = now() + HOUR_MS;
    with_home(None, async |_| {
        let server = MockServer::start().await;
        mount_rotation(&server, "refresh-1", ("access-2", "refresh-2"), 1).await;
        auth::save_auth(&login(&server.uri(), "access-1", "refresh-1", Some(near))?)?;
        let rotated = auth::current_auth().await?.ok_or("signed out")?;
        assert_eq!(
            (rotated.cli_token.as_str(), rotated.refresh_token.as_str()),
            ("access-2", "refresh-2")
        );
        assert_eq!(rotated.user.id, "u1");
        let expiry = rotated.cli_token_expires_at.ok_or("no deadline")?;
        assert!(expiry > now() + 23 * HOUR_MS);
        let stored = auth::load_auth()?.ok_or("signed out")?;
        assert_eq!(stored.cli_token, "access-2");
        // Far from expiry: the next read does not rotate again (`expect(1)`).
        assert_eq!(
            auth::current_auth().await?.ok_or("signed out")?.cli_token,
            "access-2"
        );
        Ok(())
    })
}

#[test]
fn a_refused_catalog_rotates_and_reads_again_with_the_new_token() -> TestResult {
    with_home(None, async |_| {
        let server = MockServer::start().await;
        mount_rotation(&server, "refresh-1", ("access-2", "refresh-2"), 1).await;
        Mock::given(method("GET"))
            .and(path("/v1/config/models"))
            .and(header("authorization", "Bearer access-1"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/v1/config/models"))
            .and(header("authorization", "Bearer access-2"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({"version": 1})),
            )
            .mount(&server)
            .await;
        let stale = login(
            &server.uri(),
            "access-1",
            "refresh-1",
            Some(now() + 20 * HOUR_MS),
        )?;
        auth::save_auth(&stale)?;
        let (state, outcome) = auth::fetch_catalog_refreshing(stale).await;
        assert!(matches!(outcome, CatalogOutcome::Ready(_)), "{outcome:?}");
        assert_eq!(state.cli_token, "access-2");
        Ok(())
    })
}

#[test]
fn a_sibling_rotation_is_reused_without_spending_the_new_refresh_token() -> TestResult {
    with_home(None, async |_| {
        let server = MockServer::start().await;
        mount_rotation(&server, "refresh-1", ("unused", "unused"), 0).await;
        let stale = login(
            &server.uri(),
            "access-1",
            "refresh-1",
            Some(now() + HOUR_MS),
        )?;
        auth::save_auth(&login(
            &server.uri(),
            "access-2",
            "refresh-2",
            Some(now() + 24 * HOUR_MS),
        )?)?;
        match auth::refresh_login(&stale).await {
            RefreshOutcome::Refreshed(latest) => assert_eq!(latest.cli_token, "access-2"),
            other => return Err(format!("expected the sibling's login, got {other:?}").into()),
        }
        // A window that saw the old token refused must not sign the new login out.
        assert!(!auth::clear_refused_login(&stale).await?);
        assert_eq!(
            auth::load_auth()?.ok_or("signed out")?.cli_token,
            "access-2"
        );
        Ok(())
    })
}

#[test]
fn concurrent_rotations_spend_the_refresh_token_once() -> TestResult {
    with_home(None, async |_| {
        let server = MockServer::start().await;
        mount_rotation(&server, "refresh-1", ("access-2", "refresh-2"), 1).await;
        let stale = login(
            &server.uri(),
            "access-1",
            "refresh-1",
            Some(now() + HOUR_MS),
        )?;
        auth::save_auth(&stale)?;
        let (a, b) = tokio::join!(auth::refresh_login(&stale), auth::refresh_login(&stale));
        for outcome in [a, b] {
            match outcome {
                RefreshOutcome::Refreshed(latest) => assert_eq!(latest.cli_token, "access-2"),
                other => return Err(format!("expected one shared rotation, got {other:?}").into()),
            }
        }
        Ok(())
    })
}

#[test]
fn a_refused_refresh_signs_out_but_an_outage_keeps_the_login() -> TestResult {
    for (status, refused) in [(401, true), (403, true), (500, false)] {
        with_home(None, async |home| {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .and(path("/v1/auth/token"))
                .respond_with(ResponseTemplate::new(status))
                .expect(1)
                .mount(&server)
                .await;
            let state = login(
                &server.uri(),
                "access-1",
                "refresh-1",
                Some(now() + HOUR_MS),
            )?;
            auth::save_auth(&state)?;
            let outcome = auth::refresh_login(&state).await;
            assert_eq!(
                matches!(outcome, RefreshOutcome::Refused),
                refused,
                "{status}: {outcome:?}"
            );
            assert_eq!(
                matches!(outcome, RefreshOutcome::Unavailable(_)),
                !refused,
                "{status}: {outcome:?}"
            );
            assert_eq!(
                auth::load_auth()?.ok_or("signed out")?.cli_token,
                "access-1"
            );
            if refused {
                assert!(auth::clear_refused_login(&state).await?);
                assert!(!home.join(".evotai/auth.json").exists());
            }
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn a_new_login_records_when_it_expires() -> TestResult {
    with_home(None, async |_| {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/v1/auth/cli/status"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "status": "success", "cli_token": "access-1", "refresh_token": "refresh-1",
                "expires_in_ms": 24 * HOUR_MS,
                "user": {"id": "u1", "name": "bo", "email": "bo@test.dev"},
            })))
            .mount(&server)
            .await;
        match auth::poll_status(&server.uri(), "CODE", 42).await? {
            auth::PollOutcome::Success { user } => {
                let expiry = user.cli_token_expires_at.ok_or("no deadline")?;
                assert!(expiry > now() + 23 * HOUR_MS && expiry <= now() + 24 * HOUR_MS);
            }
            other => return Err(format!("expected success, got {other:?}").into()),
        }
        Ok(())
    })
}
