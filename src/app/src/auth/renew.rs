//! Keeps the stored CLI login alive across every evot process.
//!
//! The server issues a CLI token and refresh token that expire together.
//! Rotation must happen before that deadline; after it only `/login` helps.
//! Every rotation revokes the previous refresh token, so concurrent processes
//! serialize on one lock and re-read `auth.json` before using the network.

use std::fs::File;
use std::sync::atomic::AtomicI64;
use std::sync::atomic::Ordering;
use std::sync::OnceLock;
use std::time::Duration;

use tokio::sync::Mutex;

use super::fetch_catalog;
use super::load_auth;
use super::store::save_rotated_auth;
use super::CatalogOutcome;
use super::CloudUser;
use crate::auth::types::AuthState;
use crate::base::error::EvotError;
use crate::base::error::Result;

/// Rotate this long before expiry, so an idle or sleeping computer still has
/// time to try again before the pair becomes unusable.
pub const REFRESH_AHEAD_MS: i64 = 6 * 60 * 60 * 1000;
/// After a failed proactive rotation, wait before trying again.
const RETRY_AFTER_MS: i64 = 60 * 1000;

#[derive(Debug)]
pub enum RefreshOutcome {
    /// A current login, rotated here or already rotated by another process.
    Refreshed(AuthState),
    /// The server refused the refresh token. Only a new login can fix it.
    Refused,
    /// The rotation could not finish. The stored login was left unchanged.
    Unavailable(String),
}

/// Whether a login should rotate now. A login written by an older client has
/// no deadline, so the first rotation records one.
pub fn needs_refresh(state: &AuthState, now_ms: i64) -> bool {
    state
        .cli_token_expires_at
        .is_none_or(|expires_at| expires_at.saturating_sub(now_ms) <= REFRESH_AHEAD_MS)
}

/// The stored login, rotated first when its deadline is near.
///
/// A rotation failure keeps the existing login: it may still be valid, and the
/// caller's normal request decides whether the server accepts it.
pub async fn current_auth() -> Result<Option<AuthState>> {
    let Some(state) = load_auth()? else {
        return Ok(None);
    };
    let now = evot_engine::now_ms() as i64;
    if !needs_refresh(&state, now) || now < retry_at().load(Ordering::Relaxed) {
        return Ok(Some(state));
    }
    match refresh_login(&state).await {
        RefreshOutcome::Refreshed(next) => Ok(Some(next)),
        RefreshOutcome::Refused => {
            retry_at().store(now + RETRY_AFTER_MS, Ordering::Relaxed);
            Ok(Some(state))
        }
        RefreshOutcome::Unavailable(error) => {
            retry_at().store(now + RETRY_AFTER_MS, Ordering::Relaxed);
            tracing::warn!(%error, "cloud login rotation unavailable");
            Ok(Some(state))
        }
    }
}

/// Read the catalog. If the server refuses the CLI token, rotate it once and
/// read again. Returns the login that produced the outcome.
pub async fn fetch_catalog_refreshing(state: AuthState) -> (AuthState, CatalogOutcome) {
    let outcome = fetch_catalog(&state).await;
    if !matches!(outcome, CatalogOutcome::Refused) {
        return (state, outcome);
    }
    match refresh_login(&state).await {
        RefreshOutcome::Refreshed(next) => {
            let outcome = fetch_catalog(&next).await;
            (next, outcome)
        }
        RefreshOutcome::Refused => (state, CatalogOutcome::Refused),
        RefreshOutcome::Unavailable(error) => (state, CatalogOutcome::Unavailable(error)),
    }
}

/// Rotate `stale`, unless another process already replaced it.
pub async fn refresh_login(stale: &AuthState) -> RefreshOutcome {
    let _process = process_lock().lock().await;
    let _file = match lock_refresh().await {
        Ok(file) => file,
        Err(error) => return RefreshOutcome::Unavailable(error.to_string()),
    };
    // Another process may have rotated while this one waited for the lock.
    let latest = match load_auth() {
        Ok(Some(latest)) => latest,
        Ok(None) => return RefreshOutcome::Refused,
        Err(error) => return RefreshOutcome::Unavailable(error.to_string()),
    };
    if latest.cli_token != stale.cli_token || latest.server_base_url != stale.server_base_url {
        return RefreshOutcome::Refreshed(latest);
    }
    if latest.refresh_token.trim().is_empty() {
        return RefreshOutcome::Refused;
    }
    match rotate(&latest).await {
        Ok(Some(next)) => match save_rotated_auth(&latest, &next) {
            Ok(Some(winner)) => RefreshOutcome::Refreshed(winner),
            Ok(None) => RefreshOutcome::Refused,
            Err(error) => RefreshOutcome::Unavailable(format!("save rotated login: {error}")),
        },
        Ok(None) => RefreshOutcome::Refused,
        Err(error) => RefreshOutcome::Unavailable(error.to_string()),
    }
}

/// Sign out after `refused` was rejected, unless another process has already
/// replaced it with a newer login. Returns whether the login was cleared.
pub async fn clear_refused_login(refused: &AuthState) -> Result<bool> {
    let _process = process_lock().lock().await;
    let _file = lock_refresh().await?;
    match load_auth()? {
        Some(latest)
            if latest.cli_token != refused.cli_token
                || latest.server_base_url != refused.server_base_url =>
        {
            Ok(false)
        }
        _ => {
            super::logout()?;
            Ok(true)
        }
    }
}

#[derive(serde::Deserialize)]
struct TokenResponse {
    cli_token: String,
    refresh_token: String,
    #[serde(default)]
    expires_in_ms: Option<i64>,
    #[serde(default)]
    user: Option<CloudUser>,
}

/// `Ok(None)` means the server refused the refresh token.
async fn rotate(state: &AuthState) -> Result<Option<AuthState>> {
    let url = format!(
        "{}/v1/auth/token",
        state.server_base_url.trim_end_matches('/')
    );
    let response = crate::base::http::client()?
        .post(&url)
        .json(&serde_json::json!({ "refresh_token": state.refresh_token }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| EvotError::Conf(format!("rotate login: {error}")))?;
    let status = response.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(EvotError::Conf(format!(
            "rotate login: server returned {status}"
        )));
    }
    let body = response
        .json::<TokenResponse>()
        .await
        .map_err(|error| EvotError::Conf(format!("rotate login: decode: {error}")))?;
    if body.cli_token.trim().is_empty() || body.refresh_token.trim().is_empty() {
        return Err(EvotError::Conf("rotate login: empty token".into()));
    }
    Ok(Some(AuthState {
        version: state.version.max(1),
        server_base_url: state.server_base_url.clone(),
        user: body.user.unwrap_or_else(|| state.user.clone()),
        cli_token: body.cli_token,
        refresh_token: body.refresh_token,
        cli_token_expires_at: expires_at(body.expires_in_ms),
        models_synced_at: state.models_synced_at,
    }))
}

/// Deadline from a server duration, measured on this clock.
pub fn expires_at(expires_in_ms: Option<i64>) -> Option<i64> {
    expires_in_ms
        .filter(|duration| *duration > 0)
        .map(|duration| (evot_engine::now_ms() as i64).saturating_add(duration))
}

async fn lock_refresh() -> Result<File> {
    let path = super::auth_file_path()?.with_extension("refresh.lock");
    crate::base::blocking::blocking_io("cloud login lock", move |_| {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)?;
        fs2::FileExt::lock_exclusive(&file)?;
        Ok(file)
    })
    .await
}

fn process_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn retry_at() -> &'static AtomicI64 {
    static RETRY: AtomicI64 = AtomicI64::new(0);
    &RETRY
}
