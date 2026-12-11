use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::Mutex;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use evot::auth::oauth::dpop::create_dpop_proof;
use evot::auth::oauth::dpop::generate_dpop_key;
use evot::auth::oauth::google_ai_ultra::exchange_code_with_endpoints;
use evot::auth::oauth::google_ai_ultra::parse_manual_redirect_url;
use evot::auth::oauth::google_ai_ultra::refresh_credential_with_endpoints;
use evot::auth::oauth::google_ai_ultra::start_login_with_config;
use evot::auth::oauth::google_ai_ultra::GoogleOAuthEndpoints;
use evot::auth::oauth::google_ai_ultra::QUOTA_SCOPE;
use evot::auth::oauth::google_ai_ultra::SIGN_IN_AGAIN;
use evot::auth::oauth::load_oauth_credential;
use evot::auth::oauth::pkce::sha256_base64url;
use evot::auth::oauth::refresh_provider::OAuthRefreshingProvider;
use evot::auth::oauth::refresh_provider::OAuthTokenRefresher;
use evot::auth::oauth::remove_oauth_credential;
use evot::auth::oauth::save_oauth_credential;
use evot::auth::oauth::submit_manual_url;
use evot::auth::oauth::wait_login;
use evot::auth::oauth::DpopJwk;
use evot::auth::oauth::OAuthClientCredentials;
use evot::auth::oauth::OAuthCredential;
use evot::auth::oauth::GOOGLE_AI_ULTRA_PROVIDER_ID;
use evot::conf::settings::config_to_env_groups;
use evot::conf::Config;
use evot::conf::Protocol;
use evot_engine::provider::ProviderError;
use evot_engine::provider::StreamConfig;
use evot_engine::provider::StreamEvent;
use evot_engine::provider::StreamOutcome;
use evot_engine::provider::StreamProvider;
use ring::signature::UnparsedPublicKey;
use ring::signature::ECDSA_P256_SHA256_FIXED;
use serde_json::json;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use wiremock::matchers::method;
use wiremock::matchers::path;
use wiremock::Mock;
use wiremock::MockServer;
use wiremock::Request;
use wiremock::Respond;
use wiremock::ResponseTemplate;

use crate::conf_load_test::env_lock;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn with_home<F, Fut>(body: F) -> TestResult
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = TestResult>,
{
    let _guard = env_lock().lock().map_err(|_| "env lock poisoned")?;
    let dir = tempfile::tempdir()?;
    std::fs::create_dir_all(dir.path().join(".evotai"))?;
    let prev_home = std::env::var_os("HOME");
    std::env::set_var("HOME", dir.path());
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(body());
    match prev_home {
        Some(v) => std::env::set_var("HOME", v),
        None => std::env::remove_var("HOME"),
    }
    result
}

fn make_id_token(iss: &str, aud: &str, nonce: &str, exp: i64, email: &str) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&json!({
            "iss": iss,
            "aud": aud,
            "nonce": nonce,
            "exp": exp,
            "email": email,
        }))
        .expect("json"),
    );
    format!("{header}.{payload}.sig")
}

fn verify_dpop_jwt(jwt: &str, key: &DpopJwk) -> (Value, Value) {
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3, "expected 3 JWT segments");
    let header: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).expect("b64 header"))
            .expect("header json");
    let payload: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).expect("b64 payload"))
            .expect("payload json");
    let sig = URL_SAFE_NO_PAD.decode(parts[2]).expect("b64 sig");
    assert_eq!(
        sig.len(),
        64,
        "ES256 DPoP signature must be raw 64-byte R||S"
    );

    let x = URL_SAFE_NO_PAD.decode(&key.x).expect("x");
    let y = URL_SAFE_NO_PAD.decode(&key.y).expect("y");
    let mut pub_sec1 = Vec::with_capacity(65);
    pub_sec1.push(0x04);
    pub_sec1.extend_from_slice(&x);
    pub_sec1.extend_from_slice(&y);

    let signing_input = format!("{}.{}", parts[0], parts[1]);
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &pub_sec1)
        .verify(signing_input.as_bytes(), &sig)
        .expect("valid ES256 signature");

    (header, payload)
}

#[test]
fn dpop_key_roundtrip_and_es256_fixed_signature_verification() -> TestResult {
    let key = generate_dpop_key()?;
    assert_eq!(key.kty, "EC");
    assert_eq!(key.crv, "P-256");

    let proof = create_dpop_proof(
        &key,
        "POST",
        "https://oauth2.googleapis.com/token",
        "jti-123",
        Some("nonce-xyz"),
        1_750_000_000,
    )?;
    let (header, payload) = verify_dpop_jwt(&proof, &key);
    assert_eq!(header["typ"], "dpop+jwt");
    assert_eq!(header["alg"], "ES256");
    assert_eq!(header["jwk"]["kty"], "EC");
    assert_eq!(header["jwk"]["crv"], "P-256");
    assert_eq!(header["jwk"]["x"], key.x);
    assert_eq!(header["jwk"]["y"], key.y);
    assert!(header["jwk"].get("d").is_none());

    assert_eq!(payload["htm"], "POST");
    assert_eq!(payload["htu"], "https://oauth2.googleapis.com/token");
    assert_eq!(payload["jti"], "jti-123");
    assert_eq!(payload["nonce"], "nonce-xyz");
    assert_eq!(payload["iat"], 1_750_000_000);
    Ok(())
}

#[tokio::test]
async fn code_exchange_uses_code_hash_jti_and_validates_scope_and_id_token() -> TestResult {
    let server = MockServer::start().await;
    let dpop_key = generate_dpop_key()?;
    let client = OAuthClientCredentials {
        client_id: "test-client-id".into(),
        client_secret: "test-client-secret".into(),
    };
    let future_exp = (evot_engine::now_ms() as i64 / 1000) + 3600;
    let id_token = make_id_token(
        "https://accounts.google.com",
        "test-client-id",
        "nonce-1",
        future_exp,
        "ultra@example.com",
    );

    let captured_dpop: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let capture_clone = captured_dpop.clone();
    let id_token_clone = id_token.clone();

    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(move |req: &Request| {
            let dpop = req
                .headers
                .get("dpop")
                .and_then(|v| v.to_str().ok())
                .map(String::from);
            *capture_clone.lock().expect("lock") = dpop;
            ResponseTemplate::new(200).set_body_json(json!({
                "access_token": "ya29.access",
                "refresh_token": "1//refresh",
                "expires_in": 3600,
                "scope": format!("openid email {QUOTA_SCOPE}"),
                "id_token": id_token_clone,
            }))
        })
        .mount(&server)
        .await;

    let endpoints = GoogleOAuthEndpoints {
        authorize_url: format!("{}/auth", server.uri()),
        token_url: format!("{}/token", server.uri()),
    };
    let cred = exchange_code_with_endpoints(
        &endpoints,
        &client,
        "auth-code-xyz",
        "pkce-verifier",
        "nonce-1",
        "http://127.0.0.1:43210/oauth2callback",
        &dpop_key,
    )
    .await?;

    assert_eq!(cred.access, "ya29.access");
    assert_eq!(cred.refresh, "1//refresh");
    assert_eq!(cred.email.as_deref(), Some("ultra@example.com"));
    assert_eq!(cred.dpop_nonce, None);

    let dpop_header = captured_dpop
        .lock()
        .expect("lock")
        .clone()
        .expect("dpop header sent");
    let (_, payload) = verify_dpop_jwt(&dpop_header, &dpop_key);
    assert_eq!(payload["jti"], sha256_base64url(b"auth-code-xyz"));
    assert_eq!(payload["htu"], endpoints.token_url);
    Ok(())
}

struct RefreshResponder {
    calls: AtomicUsize,
    dpop_key: DpopJwk,
}

impl Respond for RefreshResponder {
    fn respond(&self, req: &Request) -> ResponseTemplate {
        let attempt = self.calls.fetch_add(1, Ordering::SeqCst);
        let dpop = req
            .headers
            .get("dpop")
            .and_then(|v| v.to_str().ok())
            .expect("dpop header");
        let (_, payload) = verify_dpop_jwt(dpop, &self.dpop_key);

        match attempt {
            0 => ResponseTemplate::new(400)
                .insert_header("dpop-nonce", "nonce-first")
                .set_body_json(json!({"error": "use_dpop_nonce"})),
            1 => {
                assert_eq!(payload["nonce"], "nonce-first");
                ResponseTemplate::new(400)
                    .insert_header("date", "Wed, 21 Oct 2026 07:28:00 GMT")
                    .set_body_json(json!({"error": "invalid_dpop_proof"}))
            }
            _ => {
                assert_eq!(payload["nonce"], "nonce-first");
                assert_eq!(payload["iat"], 1_792_567_680);
                ResponseTemplate::new(200)
                    .insert_header("dpop-nonce", "nonce-second")
                    .set_body_json(json!({
                        "access_token": "ya29.refreshed",
                        "expires_in": 3599,
                    }))
            }
        }
    }
}

#[tokio::test]
async fn refresh_retries_dpop_nonce_and_clock_skew_and_handles_invalid_grant() -> TestResult {
    let server = MockServer::start().await;
    let dpop_key = generate_dpop_key()?;
    let client = OAuthClientCredentials {
        client_id: "cid".into(),
        client_secret: "csec".into(),
    };
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(RefreshResponder {
            calls: AtomicUsize::new(0),
            dpop_key: dpop_key.clone(),
        })
        .mount(&server)
        .await;

    let endpoints = GoogleOAuthEndpoints {
        authorize_url: format!("{}/auth", server.uri()),
        token_url: format!("{}/token", server.uri()),
    };
    let cred = OAuthCredential {
        kind: "oauth".into(),
        access: "ya29.old".into(),
        refresh: "1//refresh".into(),
        expires: 0,
        dpop_key: Some(dpop_key.clone()),
        dpop_nonce: None,
        email: Some("ultra@example.com".into()),
        client_id: Some("cid".into()),
        client_secret: Some("csec".into()),
    };

    let updated = refresh_credential_with_endpoints(&endpoints, &client, &cred).await?;
    assert_eq!(updated.access, "ya29.refreshed");
    assert_eq!(updated.dpop_nonce.as_deref(), Some("nonce-second"));

    // Now verify `invalid_grant` produces the re-login error.
    let revoked_server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({
            "error": "invalid_grant",
            "error_description": "Token has been expired or revoked."
        })))
        .mount(&revoked_server)
        .await;
    let revoked_endpoints = GoogleOAuthEndpoints {
        authorize_url: format!("{}/auth", revoked_server.uri()),
        token_url: format!("{}/token", revoked_server.uri()),
    };
    let err = refresh_credential_with_endpoints(&revoked_endpoints, &client, &updated)
        .await
        .expect_err("expected invalid_grant failure");
    assert!(err.to_string().contains(SIGN_IN_AGAIN), "{err}");
    Ok(())
}

#[test]
fn loopback_login_persists_credential_and_registers_gemini_4_models_only() -> TestResult {
    with_home(|| async {
        let server = MockServer::start().await;
        let future_exp = (evot_engine::now_ms() as i64 / 1000) + 3600;
        let captured_nonce: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let nonce_for_mock = captured_nonce.clone();

        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(move |_req: &Request| {
                let nonce = nonce_for_mock.lock().expect("lock").clone();
                ResponseTemplate::new(200).set_body_json(json!({
                    "access_token": "ya29.live",
                    "refresh_token": "1//live-refresh",
                    "expires_in": 3600,
                    "scope": format!("openid email {QUOTA_SCOPE}"),
                    "id_token": make_id_token(
                        "https://accounts.google.com",
                        "test-cid",
                        &nonce,
                        future_exp,
                        "dev@example.com",
                    ),
                }))
            })
            .mount(&server)
            .await;

        let endpoints = GoogleOAuthEndpoints {
            authorize_url: format!("{}/auth", server.uri()),
            token_url: format!("{}/token", server.uri()),
        };
        let client = OAuthClientCredentials {
            client_id: "test-cid".into(),
            client_secret: "test-csec".into(),
        };

        let start = start_login_with_config(endpoints, client).await?;
        let parsed_auth = reqwest::Url::parse(&start.auth_url)?;
        let query: std::collections::HashMap<String, String> =
            parsed_auth.query_pairs().into_owned().collect();
        *captured_nonce.lock().expect("lock") = query["nonce"].clone();
        let state = query["state"].clone();

        // Simulate the browser hitting the local loopback callback.
        let cb_url = format!("{}?code=code-123&state={state}", start.redirect_uri);
        let wait_task = tokio::spawn(async move { wait_login(&start.session_id).await });
        let cb_res = reqwest::Client::builder()
            .no_proxy()
            .build()?
            .get(&cb_url)
            .send()
            .await?;
        assert_eq!(cb_res.status(), 200);
        assert!(cb_res.text().await?.contains("Signed in"));

        let outcome = wait_task.await??;
        assert_eq!(outcome.provider, GOOGLE_AI_ULTRA_PROVIDER_ID);
        assert_eq!(outcome.email.as_deref(), Some("dev@example.com"));

        // Reload Config: `google-ai-ultra` is registered with Gemini 4 models only.
        let config = Config::load()?;
        assert!(config.oauth_providers.contains(GOOGLE_AI_ULTRA_PROVIDER_ID));
        assert_eq!(
            config
                .oauth_accounts
                .get(GOOGLE_AI_ULTRA_PROVIDER_ID)
                .map(String::as_str),
            Some("dev@example.com")
        );
        let profile = config
            .providers
            .get(GOOGLE_AI_ULTRA_PROVIDER_ID)
            .expect("google-ai-ultra profile");
        assert_eq!(profile.protocol, Protocol::GoogleInteractions);
        assert_eq!(profile.models, vec![
            "gemini-4-neon".to_string(),
            "gemini-4-carbon".to_string(),
            "gemini-4-hydrogen".to_string()
        ]);
        assert!(
            profile.models.iter().all(|m| m.starts_with("gemini-4")),
            "only Gemini 4+ models should be registered"
        );

        // OAuth credentials must never leak into evot.env groups.
        let env_groups = config_to_env_groups(&config);
        let dumped: String = env_groups
            .iter()
            .flat_map(|g| g.pairs.iter().map(|(k, v)| format!("{k}={v}")))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(!dumped.contains("ya29.live"));
        assert!(!dumped.contains("GOOGLE_AI_ULTRA_API_KEY"));

        assert!(remove_oauth_credential(GOOGLE_AI_ULTRA_PROVIDER_ID)?);
        assert!(load_oauth_credential(GOOGLE_AI_ULTRA_PROVIDER_ID)?.is_none());
        Ok(())
    })
}

#[test]
fn manual_url_submission_completes_login_over_ssh() -> TestResult {
    with_home(|| async {
        let server = MockServer::start().await;
        let future_exp = (evot_engine::now_ms() as i64 / 1000) + 3600;
        let captured_nonce: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let nonce_for_mock = captured_nonce.clone();

        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(move |_req: &Request| {
                let nonce = nonce_for_mock.lock().expect("lock").clone();
                ResponseTemplate::new(200).set_body_json(json!({
                    "access_token": "ya29.manual",
                    "refresh_token": "1//manual-refresh",
                    "expires_in": 3600,
                    "scope": format!("openid email {QUOTA_SCOPE}"),
                    "id_token": make_id_token(
                        "https://accounts.google.com",
                        "test-cid",
                        &nonce,
                        future_exp,
                        "ssh@example.com",
                    ),
                }))
            })
            .mount(&server)
            .await;

        let endpoints = GoogleOAuthEndpoints {
            authorize_url: format!("{}/auth", server.uri()),
            token_url: format!("{}/token", server.uri()),
        };
        let start = start_login_with_config(endpoints, OAuthClientCredentials {
            client_id: "test-cid".into(),
            client_secret: "test-csec".into(),
        })
        .await?;

        let parsed_auth = reqwest::Url::parse(&start.auth_url)?;
        let query: std::collections::HashMap<String, String> =
            parsed_auth.query_pairs().into_owned().collect();
        *captured_nonce.lock().expect("lock") = query["nonce"].clone();
        let state = query["state"].clone();

        assert_eq!(
            parse_manual_redirect_url(
                "http://127.0.0.1:9999/oauth2callback?code=abc&state=s1",
                "s1"
            )?,
            "abc"
        );
        assert!(parse_manual_redirect_url(
            "http://127.0.0.1:9999/oauth2callback?code=abc&state=bad",
            "s1"
        )
        .is_err());

        let pasted = format!("{}?code=manual-code&state={state}", start.redirect_uri);
        submit_manual_url(&start.session_id, pasted).await?;
        let outcome = wait_login(&start.session_id).await?;
        assert_eq!(outcome.email.as_deref(), Some("ssh@example.com"));
        Ok(())
    })
}

struct StubProvider {
    seen_keys: Mutex<Vec<String>>,
    reject_first: AtomicUsize,
}

#[async_trait::async_trait]
impl StreamProvider for StubProvider {
    async fn stream(
        &self,
        config: StreamConfig,
        _tx: mpsc::Sender<StreamEvent>,
        _cancel: CancellationToken,
    ) -> Result<StreamOutcome, ProviderError> {
        self.seen_keys.lock().expect("lock").push(config.api_key);
        if self.reject_first.fetch_sub(1, Ordering::SeqCst) > 0 {
            return Err(ProviderError::Auth("HTTP 401 unauthorized".into()));
        }
        Ok(StreamOutcome::complete(evot_engine::Message::user("ok")))
    }
}

struct StubRefresher {
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl OAuthTokenRefresher for StubRefresher {
    async fn refresh(
        &self,
        credential: &OAuthCredential,
    ) -> evot::base::error::Result<OAuthCredential> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        let mut next = credential.clone();
        next.access = format!("ya29.fresh-{n}");
        next.expires = (evot_engine::now_ms() as i64) + 3_600_000;
        Ok(next)
    }
}

#[test]
fn refreshing_provider_proactively_renews_expiring_token_and_retries_401() -> TestResult {
    with_home(|| async {
        // 1. Expiring token (< 5 minutes left) refreshes proactively before hitting inner provider.
        save_oauth_credential(GOOGLE_AI_ULTRA_PROVIDER_ID, OAuthCredential {
            kind: "oauth".into(),
            access: "ya29.expiring".into(),
            refresh: "1//r".into(),
            expires: (evot_engine::now_ms() as i64) + 60_000,
            dpop_key: None,
            dpop_nonce: None,
            email: None,
            client_id: None,
            client_secret: None,
        })?;

        let inner = Arc::new(StubProvider {
            seen_keys: Mutex::new(Vec::new()),
            reject_first: AtomicUsize::new(0),
        });
        let refresher = Arc::new(StubRefresher {
            calls: AtomicUsize::new(0),
        });
        let wrapped = OAuthRefreshingProvider::with_refresher(
            inner.clone(),
            GOOGLE_AI_ULTRA_PROVIDER_ID.into(),
            refresher.clone(),
        );

        let cfg = StreamConfig {
            model: "gemini-4-neon".into(),
            system_prompt: String::new(),
            messages: vec![],
            tools: vec![],
            thinking_level: evot_engine::ThinkingLevel::Medium,
            api_key: "stale-snapshot".into(),
            max_tokens: None,
            model_config: None,
            cache_config: Default::default(),
            prompt_cache_key: None,
            client: None,
        };

        let (tx, _rx) = mpsc::channel(8);
        wrapped
            .stream(cfg.clone(), tx, CancellationToken::new())
            .await?;
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);
        assert_eq!(*inner.seen_keys.lock().expect("lock"), vec!["ya29.fresh-1"]);

        // 2. Non-expiring token that still gets HTTP 401 refreshes reactively and retries once.
        let inner_401 = Arc::new(StubProvider {
            seen_keys: Mutex::new(Vec::new()),
            reject_first: AtomicUsize::new(1),
        });
        let wrapped_401 = OAuthRefreshingProvider::with_refresher(
            inner_401.clone(),
            GOOGLE_AI_ULTRA_PROVIDER_ID.into(),
            refresher.clone(),
        );
        let (tx2, _rx2) = mpsc::channel(8);
        wrapped_401
            .stream(cfg, tx2, CancellationToken::new())
            .await?;
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 2);
        assert_eq!(*inner_401.seen_keys.lock().expect("lock"), vec![
            "ya29.fresh-1",
            "ya29.fresh-2"
        ]);
        Ok(())
    })
}
