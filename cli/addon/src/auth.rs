use evot::api::auth;
use napi::Result as NapiResult;
use napi_derive::napi;

fn to_json<T: serde::Serialize>(value: &T) -> NapiResult<String> {
    serde_json::to_string(value)
        .map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))
}

#[napi]
pub async fn auth_begin(server_url: String, fingerprint_id: String) -> NapiResult<String> {
    let response = auth::begin_login(&server_url, &fingerprint_id)
        .await
        .map_err(to_napi)?;
    to_json(&response)
}

#[napi]
pub async fn auth_poll(server_url: String, code: String, expires_at: i64) -> NapiResult<String> {
    match auth::poll_status(&server_url, &code, expires_at).await {
        Ok(auth::PollOutcome::Pending) => Ok(r#"{"status":"pending"}"#.to_string()),
        Ok(auth::PollOutcome::Expired) => Ok(r#"{"status":"expired"}"#.to_string()),
        Ok(auth::PollOutcome::Denied {
            reason,
            reason_code,
        }) => to_json(&serde_json::json!({
            "status": "denied",
            "reason": reason,
            "reason_code": reason_code,
        })),
        Ok(auth::PollOutcome::Success { user }) => {
            auth::save_auth(&user).map_err(to_napi)?;
            match sync_models_inner().await {
                Ok(cache) => to_json(
                    &serde_json::json!({ "status": "success", "state": user, "models": cache.response }),
                ),
                Err(error) => to_json(
                    &serde_json::json!({ "status": "success", "state": user, "sync_error": error.to_string() }),
                ),
            }
        }
        Err(error) => Err(to_napi(error)),
    }
}

#[napi]
pub async fn auth_sync_models() -> NapiResult<String> {
    let cache = sync_models_inner().await.map_err(to_napi)?;
    to_json(&cache.response)
}

#[napi]
pub async fn auth_sync_notices() -> NapiResult<String> {
    let state = auth::load_auth()
        .map_err(to_napi)?
        .ok_or_else(|| napi::Error::from_reason("not logged in"))?;
    let notices = auth::sync_notices(&state.server_base_url)
        .await
        .map_err(to_napi)?;
    if let Some(mut cache) = auth::load_models_cache().map_err(to_napi)? {
        cache.response.notices.clone_from(&notices);
        auth::save_models_cache(&cache).map_err(to_napi)?;
    }
    to_json(&notices)
}

async fn sync_models_inner() -> evot::api::Result<evot::api::auth::ModelsCache> {
    // The periodic sync is what keeps an idle TUI's login rotated before expiry.
    let state = auth::current_auth()
        .await?
        .ok_or_else(|| evot::api::EvotError::Conf("not logged in".into()))?;
    let response = match auth::fetch_catalog_refreshing(state).await.1 {
        auth::CatalogOutcome::Ready(response) => response,
        auth::CatalogOutcome::Refused => {
            return Err(evot::api::EvotError::Conf(
                "sync models: cloud login refused".into(),
            ))
        }
        auth::CatalogOutcome::Unavailable(error) => return Err(evot::api::EvotError::Conf(error)),
    };
    let cache = evot::api::auth::ModelsCache::new(now_ms(), response);
    auth::save_models_cache(&cache)?;
    Ok(cache)
}

#[napi]
pub fn auth_logout() -> NapiResult<()> {
    auth::logout().map_err(to_napi)
}

#[napi]
pub fn auth_whoami() -> Option<String> {
    let state = auth::load_auth().ok()??;
    serde_json::to_string(&state.user).ok()
}

/// Repair a cloud session the LLM gateway rejected by re-minting the scoped key.
///
/// - `recovered`: a fresh scoped key was cached; the caller can retry.
/// - `login_required`: the CLI token was refused and could not be rotated; the
///   dead credential is cleared here.
/// - `unavailable`: server unreachable, so nothing is cleared.
#[napi]
pub async fn auth_refresh_session() -> NapiResult<String> {
    let Some(state) = auth::current_auth().await.map_err(to_napi)? else {
        return to_json(&serde_json::json!({ "status": "login_required", "user": null }));
    };
    let (state, outcome) = auth::fetch_catalog_refreshing(state).await;
    match outcome {
        auth::CatalogOutcome::Ready(response) => {
            let cache = evot::api::auth::ModelsCache::new(now_ms(), response);
            auth::save_models_cache(&cache).map_err(to_napi)?;
            to_json(&serde_json::json!({ "status": "recovered", "user": state.user }))
        }
        auth::CatalogOutcome::Refused => match auth::clear_refused_login(&state).await {
            // Another process stored a newer login meanwhile; adopt it.
            Ok(false) => to_json(&serde_json::json!({
                "status": "recovered",
                "user": auth::load_auth().ok().flatten().map(|latest| latest.user),
            })),
            // A failed cleanup must still report `login_required`.
            cleared => to_json(&serde_json::json!({
                "status": "login_required",
                "user": null,
                "cleanup_error": cleared.err().map(|error| error.to_string()),
            })),
        },
        auth::CatalogOutcome::Unavailable(error) => to_json(&serde_json::json!({
            "status": "unavailable",
            "user": state.user,
            "error": error,
        })),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn to_napi<E: std::fmt::Display>(error: E) -> napi::Error {
    napi::Error::new(napi::Status::GenericFailure, error.to_string())
}

use std::collections::HashMap;

pub fn cloud_model_meta() -> HashMap<String, evot::api::auth::FreeModelOption> {
    let mut map = HashMap::new();
    if let Ok(Some(cache)) = evot::api::auth::load_models_cache() {
        for model in cache.response.models {
            map.insert(model.id.clone(), model);
        }
    }
    map
}

/// Presentation for each server-pushed provider group, keyed by provider name.
/// The server owns the heading and the ordering; the CLI only renders them.
pub fn cloud_provider_groups() -> HashMap<String, (String, i64)> {
    let mut map = HashMap::new();
    if let Ok(Some(cache)) = evot::api::auth::load_models_cache() {
        for group in cache.response.providers {
            let name = group.name.clone();
            map.insert(name, (group.label, group.sort_order));
        }
    }
    map
}

#[napi]
pub fn auth_notices() -> Option<String> {
    let cache = evot::api::auth::load_models_cache().ok()??;
    serde_json::to_string(&cache.response.notices).ok()
}

#[napi]
pub async fn oauth_login_start(provider: String) -> NapiResult<String> {
    let info = auth::oauth::start_login(&provider).await.map_err(to_napi)?;
    to_json(&info)
}

#[napi]
pub async fn oauth_login_wait(session_id: String) -> NapiResult<String> {
    let result = auth::oauth::wait_login(&session_id)
        .await
        .map_err(to_napi)?;
    to_json(&result)
}

#[napi]
pub async fn oauth_login_submit_url(session_id: String, url: String) -> NapiResult<()> {
    auth::oauth::submit_manual_url(&session_id, url)
        .await
        .map_err(to_napi)
}

#[napi]
pub async fn oauth_login_cancel(session_id: String) -> NapiResult<()> {
    auth::oauth::cancel_login(&session_id).await;
    Ok(())
}

#[napi]
pub fn oauth_logout(provider: String) -> NapiResult<bool> {
    auth::oauth::remove_oauth_credential(&provider).map_err(to_napi)
}

#[napi]
pub fn oauth_status() -> NapiResult<String> {
    let statuses = auth::oauth::oauth_status().map_err(to_napi)?;
    to_json(&statuses)
}
