//! Proactive + reactive OAuth access-token refresh at the `StreamProvider`
//! boundary, shared across main turns, compaction, and inline suggestions.

use std::sync::Arc;
use std::sync::OnceLock;

use evot_engine::provider::ProviderError;
use evot_engine::provider::StreamConfig;
use evot_engine::provider::StreamEvent;
use evot_engine::provider::StreamOutcome;
use evot_engine::provider::StreamProvider;
use tokio::sync::mpsc;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use super::google_ai_ultra::refresh_credential;
use super::google_ai_ultra::GOOGLE_AI_ULTRA_PROVIDER_ID;
use super::google_ai_ultra::SIGN_IN_AGAIN;
use super::store::load_oauth_credential;
use super::store::provider_auth_path;
use super::store::save_refreshed_credential;
use super::types::OAuthCredential;

/// Refresh 5 minutes before actual access token expiry, matching Google's docs.
const REFRESH_LEEWAY_MS: i64 = 5 * 60 * 1000;

/// Wrap `inner` with proactive OAuth refresh when `provider` is an OAuth
/// subscription provider.
pub fn with_oauth_refresh(
    inner: Arc<dyn StreamProvider>,
    provider: &str,
) -> Arc<dyn StreamProvider> {
    if provider != GOOGLE_AI_ULTRA_PROVIDER_ID {
        return inner;
    }
    Arc::new(OAuthRefreshingProvider {
        inner,
        provider: provider.to_string(),
        refresher: Arc::new(GoogleAiUltraRefresher),
    })
}

#[async_trait::async_trait]
pub trait OAuthTokenRefresher: Send + Sync {
    async fn refresh(
        &self,
        credential: &OAuthCredential,
    ) -> crate::base::error::Result<OAuthCredential>;
}

struct GoogleAiUltraRefresher;

#[async_trait::async_trait]
impl OAuthTokenRefresher for GoogleAiUltraRefresher {
    async fn refresh(
        &self,
        credential: &OAuthCredential,
    ) -> crate::base::error::Result<OAuthCredential> {
        refresh_credential(credential).await
    }
}

pub struct OAuthRefreshingProvider {
    inner: Arc<dyn StreamProvider>,
    provider: String,
    refresher: Arc<dyn OAuthTokenRefresher>,
}

impl OAuthRefreshingProvider {
    pub fn with_refresher(
        inner: Arc<dyn StreamProvider>,
        provider: String,
        refresher: Arc<dyn OAuthTokenRefresher>,
    ) -> Self {
        Self {
            inner,
            provider,
            refresher,
        }
    }

    async fn resolve_access_token(
        &self,
        force_refresh: bool,
    ) -> Result<(String, bool), ProviderError> {
        let provider = self.provider.clone();
        let current = crate::base::blocking::blocking_io("load oauth credential", move |_| {
            load_oauth_credential(&provider)
        })
        .await
        .map_err(|e| ProviderError::Auth(format!("Could not read OAuth credentials: {e}")))?
        .ok_or_else(|| ProviderError::Auth(SIGN_IN_AGAIN.into()))?;

        let now = evot_engine::now_ms() as i64;
        if !force_refresh && !needs_refresh(&current, now) {
            return Ok((current.access, false));
        }

        let refreshed = self
            .refresh_serialized(&current.access, force_refresh)
            .await?;
        Ok((refreshed, true))
    }

    async fn refresh_serialized(
        &self,
        previous_access: &str,
        force_refresh: bool,
    ) -> Result<String, ProviderError> {
        static REFRESH_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
        let _guard = REFRESH_MUTEX.get_or_init(|| Mutex::new(())).lock().await;

        let lock_path = provider_auth_path()
            .map_err(|_| ProviderError::Auth("OAuth credentials path unavailable".into()))?
            .with_extension("refresh.lock");
        let _file_lock = crate::base::blocking::blocking_io("oauth refresh lock", move |_| {
            if let Some(parent) = lock_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let file = std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(&lock_path)?;
            fs2::FileExt::lock_exclusive(&file)?;
            Ok(file)
        })
        .await
        .map_err(|_| ProviderError::Auth("Could not lock OAuth credential refresh".into()))?;

        // Re-read disk under lock: a sibling process may have already refreshed.
        let provider = self.provider.clone();
        let latest = crate::base::blocking::blocking_io("reload oauth credential", move |_| {
            load_oauth_credential(&provider)
        })
        .await
        .map_err(|e| ProviderError::Auth(format!("Could not read OAuth credentials: {e}")))?
        .ok_or_else(|| ProviderError::Auth(SIGN_IN_AGAIN.into()))?;

        let now = evot_engine::now_ms() as i64;
        if !needs_refresh(&latest, now) && (!force_refresh || latest.access != previous_access) {
            return Ok(latest.access);
        }

        let expected_refresh = latest.refresh.clone();
        let updated = self
            .refresher
            .refresh(&latest)
            .await
            .map_err(|e| ProviderError::Auth(e.to_string()))?;

        let provider = self.provider.clone();
        let saved =
            crate::base::blocking::blocking_io("save refreshed oauth credential", move |_| {
                save_refreshed_credential(&provider, &expected_refresh, updated)
            })
            .await
            .map_err(|e| {
                ProviderError::Auth(format!("Could not save refreshed OAuth credentials: {e}"))
            })?
            .ok_or_else(|| ProviderError::Auth(SIGN_IN_AGAIN.into()))?;

        Ok(saved.access)
    }
}

fn needs_refresh(credential: &OAuthCredential, now_ms: i64) -> bool {
    credential.access.trim().is_empty()
        || now_ms.saturating_add(REFRESH_LEEWAY_MS) >= credential.expires
}

#[async_trait::async_trait]
impl StreamProvider for OAuthRefreshingProvider {
    async fn stream(
        &self,
        mut config: StreamConfig,
        tx: mpsc::Sender<StreamEvent>,
        cancel: CancellationToken,
    ) -> Result<StreamOutcome, ProviderError> {
        let (access_token, refreshed_proactively) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
            res = self.resolve_access_token(false) => res?,
        };
        config.api_key = access_token;

        let result = self
            .inner
            .stream(config.clone(), tx.clone(), cancel.clone())
            .await;

        if !refreshed_proactively && is_refreshable_auth_error(&result) {
            let (fresh_token, _) = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
                res = self.resolve_access_token(true) => res?,
            };
            config.api_key = fresh_token;
            return self.inner.stream(config, tx, cancel).await;
        }
        result
    }
}

fn is_refreshable_auth_error(result: &Result<StreamOutcome, ProviderError>) -> bool {
    matches!(result, Err(ProviderError::Auth(msg)) if msg.starts_with("HTTP 401"))
}
