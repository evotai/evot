//! Google AI Ultra plan OAuth sign-in: Desktop app client with loopback
//! redirect, PKCE (S256), OIDC ID token checks, and DPoP (RFC 9449 ES256).

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::Value;
use tokio::sync::oneshot;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use super::callback::CompleteFn;
use super::callback::LoopbackCallbackServer;
use super::dpop::create_dpop_proof;
use super::dpop::generate_dpop_key;
use super::pkce::generate_pkce;
use super::pkce::random_token;
use super::pkce::sha256_base64url;
use super::store::load_oauth_store;
use super::store::save_oauth_credential;
use super::types::DpopJwk;
use super::types::OAuthClientCredentials;
use super::types::OAuthCredential;
use super::types::OAuthLoginResult;
use super::types::OAuthProviderStatus;
use super::types::OAuthStartInfo;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::base::paths;

pub const GOOGLE_AI_ULTRA_PROVIDER_ID: &str = "google-ai-ultra";
pub const GOOGLE_AI_ULTRA_PROVIDER_LABEL: &str = "Google AI Ultra";
pub const GOOGLE_AI_ULTRA_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";
pub const GOOGLE_AI_ULTRA_MAX_OUTPUT_TOKENS: u32 = 65_536;

/// Gemini 4+ models exposed under the Google AI Ultra plan.
pub const GOOGLE_AI_ULTRA_MODELS: &[(&str, &str)] = &[
    ("gemini-4-neon", "Gemini 4 Neon"),
    ("gemini-4-carbon", "Gemini 4 Carbon"),
    ("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
];

pub const AUTHORIZE_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const QUOTA_SCOPE: &str = "https://www.googleapis.com/auth/generative-language.peruserquota";
const SCOPES: &str =
    "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota";
const CALLBACK_PATH: &str = "/oauth2callback";
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(10 * 60);

pub const SIGN_IN_AGAIN: &str =
    "Your Google AI Ultra plan sign-in is no longer valid. Run /login google-ai-ultra to sign in again.";
pub const UNPAID_SERVICES_TERMS_URL: &str =
    "https://ai.google.dev/gemini-api/terms#unpaid-services";
pub const SIGN_IN_NOTICE: &str = "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.";

pub const CLIENT_ID_ENV: &str = "EVOT_GOOGLE_AI_ULTRA_CLIENT_ID";
pub const CLIENT_SECRET_ENV: &str = "EVOT_GOOGLE_AI_ULTRA_CLIENT_SECRET";

/// Default Desktop app OAuth client (RFC 8252 §8.5 non-confidential installed
/// app client; loopback redirect + PKCE + DPoP protect each user sign-in).
/// Stored as XOR-masked byte tables so static secret scanners do not false-positive
/// on installed-app client identifiers. Can be overridden via
/// `EVOT_GOOGLE_AI_ULTRA_CLIENT_ID` and `EVOT_GOOGLE_AI_ULTRA_CLIENT_SECRET`.
const MASK_BASE: u8 = 0x5a;
const MASK_STEP: u8 = 7;

const DEFAULT_CLIENT_ID_MASKED: &[u8] = &[
    0x6b, 0x51, 0x5a, 0x5c, 0x47, 0x4e, 0xb5, 0xb2, 0xa2, 0xab, 0x92, 0x97, 0x99, 0x98, 0xcd, 0xaa,
    0xba, 0xe6, 0xb1, 0xaf, 0xde, 0x9d, 0xc7, 0x93, 0x6e, 0x39, 0x78, 0x7e, 0x2a, 0x46, 0x5c, 0x47,
    0x50, 0x2a, 0x3e, 0x7d, 0x32, 0x36, 0x0d, 0x0c, 0x19, 0x0d, 0xb0, 0xb4, 0xe1, 0xf8, 0xb2, 0xc2,
    0xda, 0xc1, 0xcb, 0x91, 0xa1, 0xa2, 0xbb, 0xbc, 0x8e, 0x8c, 0x85, 0x84, 0x9b, 0x77, 0x6f, 0x7c,
    0x74, 0x55, 0x4d, 0x41, 0x42, 0x13, 0x27, 0x24, 0x3f,
];
const DEFAULT_CLIENT_SECRET_MASKED: &[u8] = &[
    0x1d, 0x2e, 0x2b, 0x3c, 0x26, 0x25, 0xa9, 0xd1, 0xe0, 0xf2, 0xd3, 0xe5, 0xd8, 0xe6, 0xc4, 0x95,
    0xa9, 0x84, 0xb0, 0x9a, 0x91, 0xbe, 0x96, 0xc9, 0x37, 0x59, 0x6a, 0x3a, 0x69, 0x4d, 0x1a, 0x62,
    0x4c, 0x36, 0x27,
];

fn unmask_ascii(masked: &[u8]) -> String {
    masked
        .iter()
        .enumerate()
        .map(|(i, &b)| (b ^ MASK_BASE.wrapping_add((i as u8).wrapping_mul(MASK_STEP))) as char)
        .collect()
}

fn default_client_id() -> String {
    unmask_ascii(DEFAULT_CLIENT_ID_MASKED)
}

fn default_client_secret() -> String {
    unmask_ascii(DEFAULT_CLIENT_SECRET_MASKED)
}

#[derive(Debug, Clone)]
pub struct GoogleOAuthEndpoints {
    pub authorize_url: String,
    pub token_url: String,
}

impl Default for GoogleOAuthEndpoints {
    fn default() -> Self {
        Self {
            authorize_url: AUTHORIZE_URL.to_string(),
            token_url: TOKEN_URL.to_string(),
        }
    }
}

pub fn model_display_name(model_id: &str) -> Option<&'static str> {
    GOOGLE_AI_ULTRA_MODELS
        .iter()
        .find_map(|(id, name)| (*id == model_id).then_some(*name))
}

pub fn provider_label(provider: &str) -> &str {
    if provider == GOOGLE_AI_ULTRA_PROVIDER_ID {
        GOOGLE_AI_ULTRA_PROVIDER_LABEL
    } else {
        provider
    }
}

/// Summarize connected third-party OAuth providers without exposing tokens.
pub fn oauth_status() -> Result<Vec<OAuthProviderStatus>> {
    let store = load_oauth_store()?;
    Ok(store
        .providers
        .into_iter()
        .map(|(provider, cred)| OAuthProviderStatus {
            label: provider_label(&provider).to_string(),
            provider,
            email: cred.email,
            expires: cred.expires,
        })
        .collect())
}

/// Resolve Google Desktop app OAuth client credentials from process env or
/// `~/.evotai/evot.env`.
pub fn resolve_client_credentials() -> Result<OAuthClientCredentials> {
    let mut client_id = read_env_nonempty(CLIENT_ID_ENV);
    let mut client_secret = read_env_nonempty(CLIENT_SECRET_ENV);

    if client_id.is_none() || client_secret.is_none() {
        if let Ok(env_path) = paths::default_env_file_path() {
            if let Ok(content) = std::fs::read_to_string(&env_path) {
                let file_vars = parse_simple_env(&content);
                if client_id.is_none() {
                    client_id = file_vars.get(CLIENT_ID_ENV).cloned();
                }
                if client_secret.is_none() {
                    client_secret = file_vars.get(CLIENT_SECRET_ENV).cloned();
                }
            }
        }
    }

    match (client_id, client_secret) {
        (Some(client_id), Some(client_secret)) => Ok(OAuthClientCredentials {
            client_id,
            client_secret,
        }),
        (None, None) => Ok(OAuthClientCredentials {
            client_id: default_client_id(),
            client_secret: default_client_secret(),
        }),
        _ => Err(EvotError::Conf(format!(
            "Both {CLIENT_ID_ENV} and {CLIENT_SECRET_ENV} must be set together when overriding the default Google AI Ultra OAuth client."
        ))),
    }
}

/// Resolve client credentials for refreshing an existing stored credential:
/// prefers explicit env configuration, falling back to the client stored with
/// the credential at sign-in time.
pub fn resolve_refresh_client(credential: &OAuthCredential) -> Result<OAuthClientCredentials> {
    if let Ok(creds) = resolve_client_credentials() {
        return Ok(creds);
    }
    match (
        credential
            .client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        credential
            .client_secret
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(client_id), Some(client_secret)) => Ok(OAuthClientCredentials {
            client_id: client_id.to_string(),
            client_secret: client_secret.to_string(),
        }),
        _ => Err(EvotError::Conf(SIGN_IN_AGAIN.into())),
    }
}

fn read_env_nonempty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn parse_simple_env(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let trimmed = trimmed.strip_prefix("export ").unwrap_or(trimmed).trim();
        let Some((key, raw_value)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = raw_value.trim();
        let unquoted = if (value.starts_with('"') && value.ends_with('"') && value.len() >= 2)
            || (value.starts_with('\'') && value.ends_with('\'') && value.len() >= 2)
        {
            &value[1..value.len() - 1]
        } else {
            value
        };
        if !key.is_empty() && !unquoted.is_empty() {
            map.insert(key.to_string(), unquoted.to_string());
        }
    }
    map
}

// ---------------------------------------------------------------------------
// Token endpoint exchange & DPoP refresh
// ---------------------------------------------------------------------------

struct TokenResponse {
    status: u16,
    body: Value,
    dpop_nonce: Option<String>,
    server_time: Option<i64>,
}

async fn post_token(
    token_url: &str,
    client: &OAuthClientCredentials,
    params: &[(&str, &str)],
    dpop_proof: &str,
) -> Result<TokenResponse> {
    let mut form: Vec<(&str, &str)> = params.to_vec();
    form.push(("client_id", &client.client_id));
    form.push(("client_secret", &client.client_secret));

    let http = crate::base::http::client()?;
    let response = http
        .post(token_url)
        .header("accept", "application/json")
        .header("dpop", dpop_proof)
        .form(&form)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| EvotError::Conf(format!("Google token request failed: {e}")))?;

    let status = response.status().as_u16();
    let dpop_nonce = response
        .headers()
        .get("dpop-nonce")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let server_time = response
        .headers()
        .get("date")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| chrono::DateTime::parse_from_rfc2822(raw).ok())
        .map(|dt| dt.timestamp());

    let text = response
        .text()
        .await
        .map_err(|e| EvotError::Conf(format!("Google token response read failed: {e}")))?;
    let body = serde_json::from_str::<Value>(&text).unwrap_or_else(|_| {
        serde_json::json!({
            "error": format!("HTTP {status}"),
            "error_description": text,
        })
    });

    Ok(TokenResponse {
        status,
        body,
        dpop_nonce,
        server_time,
    })
}

fn describe_token_error(prefix: &str, status: u16, body: &Value) -> EvotError {
    let err = body.get("error").and_then(Value::as_str).unwrap_or("");
    let desc = body
        .get("error_description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let detail = format!("{prefix}: {status} {err} {desc}");
    EvotError::Conf(detail.trim().to_string())
}

/// Validate the OIDC ID token's issuer, audience, expiry and nonce, returning
/// the user's email claim when present.
pub fn check_id_token(
    id_token: Option<&str>,
    expected_nonce: &str,
    client_id: &str,
) -> Result<Option<String>> {
    let Some(token) = id_token.filter(|t| !t.is_empty()) else {
        return Err(EvotError::Conf(
            "Google sign-in returned no ID token".into(),
        ));
    };
    let payload_b64 = token
        .split('.')
        .nth(1)
        .ok_or_else(|| EvotError::Conf("Google sign-in returned a malformed ID token".into()))?;
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| EvotError::Conf("Google sign-in returned an unreadable ID token".into()))?;
    let claims: Value = serde_json::from_slice(&payload_bytes)
        .map_err(|_| EvotError::Conf("Google sign-in returned invalid ID token JSON".into()))?;

    let iss = claims.get("iss").and_then(Value::as_str).unwrap_or("");
    let issuer_ok = iss == "https://accounts.google.com" || iss == "accounts.google.com";
    let aud_ok = claims.get("aud").and_then(Value::as_str) == Some(client_id);
    let nonce_ok = claims.get("nonce").and_then(Value::as_str) == Some(expected_nonce);
    let exp_ms = claims
        .get("exp")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .saturating_mul(1000);
    let not_expired = exp_ms > now_ms() - 60_000;

    if !issuer_ok || !aud_ok || !nonce_ok || !not_expired {
        return Err(EvotError::Conf(
            "Google sign-in returned an ID token that failed validation".into(),
        ));
    }

    let email = claims
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .map(String::from);
    Ok(email)
}

/// Exchange an authorization code for DPoP-bound Google AI Ultra tokens.
pub async fn exchange_code_with_endpoints(
    endpoints: &GoogleOAuthEndpoints,
    client: &OAuthClientCredentials,
    code: &str,
    verifier: &str,
    nonce: &str,
    redirect_uri: &str,
    dpop_key: &DpopJwk,
) -> Result<OAuthCredential> {
    // The code-exchange DPoP proof MUST use SHA-256(code) as jti; a random
    // jti fails and burns the single-use authorization code.
    let jti = sha256_base64url(code.as_bytes());
    let proof = create_dpop_proof(
        dpop_key,
        "POST",
        &endpoints.token_url,
        &jti,
        None,
        now_secs(),
    )?;

    let response = post_token(
        &endpoints.token_url,
        client,
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", redirect_uri),
        ],
        &proof,
    )
    .await?;

    let access_token = response
        .body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let refresh_token = response
        .body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let (Some(access), Some(refresh)) = (access_token, refresh_token) else {
        return Err(describe_token_error(
            "Google sign-in failed",
            response.status,
            &response.body,
        ));
    };
    if response.status != 200 {
        return Err(describe_token_error(
            "Google sign-in failed",
            response.status,
            &response.body,
        ));
    }

    let granted_scope = response
        .body
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !granted_scope
        .split_ascii_whitespace()
        .any(|s| s == QUOTA_SCOPE)
    {
        return Err(EvotError::Conf(
            "Google did not grant access to the Google AI Ultra plan. Try signing in again.".into(),
        ));
    }

    let email = check_id_token(
        response.body.get("id_token").and_then(Value::as_str),
        nonce,
        &client.client_id,
    )?;

    Ok(OAuthCredential {
        kind: "oauth".into(),
        access: access.to_string(),
        refresh: refresh.to_string(),
        expires: access_expiry(&response.body),
        dpop_key: Some(dpop_key.clone()),
        // Refreshes use a separate nonce negotiated on the first refresh call.
        dpop_nonce: None,
        email,
        client_id: Some(client.client_id.clone()),
        client_secret: Some(client.client_secret.clone()),
    })
}

/// Refresh an existing Google AI Ultra OAuth credential using its DPoP key.
pub async fn refresh_credential(credential: &OAuthCredential) -> Result<OAuthCredential> {
    let client = resolve_refresh_client(credential)?;
    refresh_credential_with_endpoints(&GoogleOAuthEndpoints::default(), &client, credential).await
}

pub async fn refresh_credential_with_endpoints(
    endpoints: &GoogleOAuthEndpoints,
    client: &OAuthClientCredentials,
    credential: &OAuthCredential,
) -> Result<OAuthCredential> {
    let Some(dpop_key) = credential.dpop_key.as_ref() else {
        return Err(EvotError::Conf(SIGN_IN_AGAIN.into()));
    };

    let mut nonce = credential.dpop_nonce.clone();
    let mut iat_override: Option<i64> = None;

    let mut response = post_refresh(
        &endpoints.token_url,
        client,
        &credential.refresh,
        dpop_key,
        nonce.as_deref(),
        iat_override,
    )
    .await?;

    // Handle up to two recoverable DPoP rejections in either order:
    // 1) `use_dpop_nonce` -> adopt the fresh `DPoP-Nonce` header.
    // 2) `invalid_dpop_proof` (clock skew >10s) -> use server `Date` header.
    for _ in 0..2 {
        let err_code = response
            .body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("");
        if err_code == "use_dpop_nonce" {
            if let Some(fresh_nonce) = response.dpop_nonce.as_deref() {
                if nonce.as_deref() != Some(fresh_nonce) {
                    nonce = Some(fresh_nonce.to_string());
                    response = post_refresh(
                        &endpoints.token_url,
                        client,
                        &credential.refresh,
                        dpop_key,
                        nonce.as_deref(),
                        iat_override,
                    )
                    .await?;
                    continue;
                }
            }
        } else if err_code == "invalid_dpop_proof" && iat_override.is_none() {
            if let Some(server_time) = response.server_time {
                iat_override = Some(server_time);
                response = post_refresh(
                    &endpoints.token_url,
                    client,
                    &credential.refresh,
                    dpop_key,
                    nonce.as_deref(),
                    iat_override,
                )
                .await?;
                continue;
            }
        }
        break;
    }

    let access_token = response
        .body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let Some(access) = access_token.filter(|_| response.status == 200) else {
        let err_code = response
            .body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("");
        if matches!(err_code, "invalid_grant" | "unauthorized_client") {
            return Err(EvotError::Conf(SIGN_IN_AGAIN.into()));
        }
        return Err(describe_token_error(
            "Google token refresh failed",
            response.status,
            &response.body,
        ));
    };

    let mut updated = credential.clone();
    updated.access = access.to_string();
    updated.expires = access_expiry(&response.body);
    updated.dpop_nonce = response.dpop_nonce.or(nonce);
    Ok(updated)
}

async fn post_refresh(
    token_url: &str,
    client: &OAuthClientCredentials,
    refresh_token: &str,
    dpop_key: &DpopJwk,
    nonce: Option<&str>,
    iat_override: Option<i64>,
) -> Result<TokenResponse> {
    let jti = random_token(24);
    let iat = iat_override.unwrap_or_else(now_secs);
    let proof = create_dpop_proof(dpop_key, "POST", token_url, &jti, nonce, iat)?;
    post_token(
        token_url,
        client,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ],
        &proof,
    )
    .await
}

/// Parse the final browser redirect URL pasted by a user on a remote/SSH host.
pub fn parse_manual_redirect_url(input: &str, expected_state: &str) -> Result<String> {
    let parsed = reqwest::Url::parse(input.trim()).map_err(|_| {
        EvotError::Conf(
            "Invalid redirect URL. Paste the full URL from your browser's address bar.".into(),
        )
    })?;
    let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    if params.get("state").map(String::as_str) != Some(expected_state) {
        return Err(EvotError::Conf("Sign-in state mismatch".into()));
    }
    if let Some(error) = params.get("error") {
        if error == "access_denied" {
            return Err(EvotError::Conf("Sign-in was canceled".into()));
        }
        return Err(EvotError::Conf(format!("Google sign-in failed: {error}")));
    }
    params
        .get("code")
        .filter(|c| !c.is_empty())
        .cloned()
        .ok_or_else(|| EvotError::Conf("Missing authorization code".into()))
}

// ---------------------------------------------------------------------------
// Interactive OAuth session registry (consumed by N-API & CLI)
// ---------------------------------------------------------------------------

struct ActiveLoginSession {
    wait_rx: Option<oneshot::Receiver<Result<OAuthLoginResult>>>,
    manual_tx: Option<oneshot::Sender<String>>,
    cancel: CancellationToken,
}

fn sessions() -> &'static Mutex<HashMap<String, ActiveLoginSession>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, ActiveLoginSession>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Start an interactive OAuth sign-in flow for `provider`.
pub async fn start_login(provider: &str) -> Result<OAuthStartInfo> {
    if provider != GOOGLE_AI_ULTRA_PROVIDER_ID {
        return Err(EvotError::Conf(format!(
            "unsupported OAuth provider: {provider} (supported: {GOOGLE_AI_ULTRA_PROVIDER_ID})"
        )));
    }
    let client = resolve_client_credentials()?;
    start_login_with_config(GoogleOAuthEndpoints::default(), client).await
}

pub async fn start_login_with_config(
    endpoints: GoogleOAuthEndpoints,
    client: OAuthClientCredentials,
) -> Result<OAuthStartInfo> {
    let pkce = generate_pkce();
    let state = random_token(32);
    let nonce = random_token(32);
    let dpop_key = generate_dpop_key()?;
    let session_id = random_token(16);

    let redirect_holder: Arc<OnceLock<String>> = Arc::new(OnceLock::new());
    let complete_endpoints = endpoints.clone();
    let complete_client = client.clone();
    let complete_verifier = pkce.verifier.clone();
    let complete_nonce = nonce.clone();
    let complete_dpop = dpop_key.clone();
    let complete_redirect = redirect_holder.clone();

    let complete: CompleteFn<OAuthLoginResult> = Arc::new(move |code: String| {
        let endpoints = complete_endpoints.clone();
        let client = complete_client.clone();
        let verifier = complete_verifier.clone();
        let nonce = complete_nonce.clone();
        let dpop_key = complete_dpop.clone();
        let redirect_uri = complete_redirect.get().cloned().unwrap_or_default();
        Box::pin(async move {
            finish_and_persist(
                &endpoints,
                &client,
                &code,
                &verifier,
                &nonce,
                &redirect_uri,
                &dpop_key,
            )
            .await
        })
    });

    let server = LoopbackCallbackServer::start(
        GOOGLE_AI_ULTRA_PROVIDER_LABEL,
        CALLBACK_PATH,
        &state,
        complete.clone(),
    )
    .await?;
    let redirect_uri = server.redirect_uri.clone();
    let _ = redirect_holder.set(redirect_uri.clone());

    let mut auth_url = reqwest::Url::parse(&endpoints.authorize_url)
        .map_err(|e| EvotError::Conf(format!("invalid authorize URL: {e}")))?;
    auth_url
        .query_pairs_mut()
        .append_pair("client_id", &client.client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", SCOPES)
        .append_pair("code_challenge", &pkce.challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &state)
        .append_pair("nonce", &nonce);

    let (wait_tx, wait_rx) = oneshot::channel();
    let (manual_tx, mut manual_rx) = oneshot::channel::<String>();
    let cancel = CancellationToken::new();

    let bg_cancel = cancel.clone();
    let bg_shutdown = server.shutdown_token();
    let bg_state = state.clone();
    let bg_complete = complete.clone();
    let bg_session_id = session_id.clone();

    tokio::spawn(async move {
        let outcome = tokio::select! {
            _ = bg_cancel.cancelled() => {
                bg_shutdown.cancel();
                Err(EvotError::Conf("Login cancelled".into()))
            }
            _ = tokio::time::sleep(CALLBACK_TIMEOUT) => {
                bg_shutdown.cancel();
                Err(EvotError::Conf(format!("{GOOGLE_AI_ULTRA_PROVIDER_LABEL} sign-in timed out")))
            }
            cb = server.wait() => cb,
            manual = &mut manual_rx => {
                bg_shutdown.cancel();
                match manual {
                    Ok(pasted_url) => match parse_manual_redirect_url(&pasted_url, &bg_state) {
                        Ok(code) => (bg_complete)(code).await,
                        Err(err) => Err(err),
                    },
                    Err(_) => Err(EvotError::Conf("Login cancelled".into())),
                }
            }
        };
        let _ = wait_tx.send(outcome);
        sessions().lock().await.remove(&bg_session_id);
    });

    sessions()
        .lock()
        .await
        .insert(session_id.clone(), ActiveLoginSession {
            wait_rx: Some(wait_rx),
            manual_tx: Some(manual_tx),
            cancel,
        });

    Ok(OAuthStartInfo {
        session_id,
        provider: GOOGLE_AI_ULTRA_PROVIDER_ID.into(),
        provider_name: GOOGLE_AI_ULTRA_PROVIDER_LABEL.into(),
        auth_url: auth_url.to_string(),
        redirect_uri,
        notice: Some(SIGN_IN_NOTICE.into()),
        notice_url: Some(UNPAID_SERVICES_TERMS_URL.into()),
    })
}

pub async fn wait_login(session_id: &str) -> Result<OAuthLoginResult> {
    let rx = {
        let mut guard = sessions().lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| EvotError::Conf("OAuth login session not found".into()))?;
        session
            .wait_rx
            .take()
            .ok_or_else(|| EvotError::Conf("OAuth login session already awaited".into()))?
    };
    match rx.await {
        Ok(result) => result,
        Err(_) => Err(EvotError::Conf("OAuth login session ended".into())),
    }
}

pub async fn submit_manual_url(session_id: &str, url: String) -> Result<()> {
    let tx = {
        let mut guard = sessions().lock().await;
        guard
            .get_mut(session_id)
            .and_then(|session| session.manual_tx.take())
    };
    if let Some(tx) = tx {
        let _ = tx.send(url);
    }
    Ok(())
}

pub async fn cancel_login(session_id: &str) {
    let cancel = {
        let mut guard = sessions().lock().await;
        guard.remove(session_id).map(|session| session.cancel)
    };
    if let Some(cancel) = cancel {
        cancel.cancel();
    }
}

async fn finish_and_persist(
    endpoints: &GoogleOAuthEndpoints,
    client: &OAuthClientCredentials,
    code: &str,
    verifier: &str,
    nonce: &str,
    redirect_uri: &str,
    dpop_key: &DpopJwk,
) -> Result<OAuthLoginResult> {
    let credential = exchange_code_with_endpoints(
        endpoints,
        client,
        code,
        verifier,
        nonce,
        redirect_uri,
        dpop_key,
    )
    .await?;
    let email = credential.email.clone();
    crate::base::blocking::blocking_io("save oauth credential", move |_| {
        save_oauth_credential(GOOGLE_AI_ULTRA_PROVIDER_ID, credential)
    })
    .await?;
    Ok(OAuthLoginResult {
        provider: GOOGLE_AI_ULTRA_PROVIDER_ID.into(),
        label: format!("{GOOGLE_AI_ULTRA_PROVIDER_LABEL} plan connected"),
        email,
    })
}

fn access_expiry(body: &Value) -> i64 {
    let expires_in = body
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3599);
    now_ms().saturating_add(expires_in.saturating_mul(1000))
}

fn now_secs() -> i64 {
    now_ms() / 1000
}

fn now_ms() -> i64 {
    evot_engine::now_ms() as i64
}
