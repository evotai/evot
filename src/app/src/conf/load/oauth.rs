use evot_engine::provider::CompatCaps;
use evot_engine::provider::RouteCapabilityOverrides;

use crate::auth::oauth::load_oauth_store;
use crate::auth::oauth::GOOGLE_AI_ULTRA_BASE_URL;
use crate::auth::oauth::GOOGLE_AI_ULTRA_MAX_OUTPUT_TOKENS;
use crate::auth::oauth::GOOGLE_AI_ULTRA_MODELS;
use crate::auth::oauth::GOOGLE_AI_ULTRA_PROVIDER_ID;
use crate::base::error::Result;
use crate::conf::Config;
use crate::conf::Protocol;
use crate::conf::ProviderProfile;

/// Register locally connected third-party OAuth subscription providers from
/// `provider-auth.json`. Cached-only: no network I/O at config load time;
/// access tokens are refreshed lazily at stream time by `OAuthRefreshingProvider`.
pub(super) fn apply_oauth_providers(config: &mut Config) -> Result<()> {
    let store = load_oauth_store()?;
    let Some(cred) = store.providers.get(GOOGLE_AI_ULTRA_PROVIDER_ID) else {
        return Ok(());
    };
    if cred.refresh.trim().is_empty() && cred.access.trim().is_empty() {
        return Ok(());
    }

    let name = GOOGLE_AI_ULTRA_PROVIDER_ID.to_string();
    if config.providers.contains_key(&name) {
        tracing::warn!(
            provider = %name,
            "OAuth subscription provider collides with existing configured provider; keeping existing config"
        );
        return Ok(());
    }

    let models = GOOGLE_AI_ULTRA_MODELS
        .iter()
        .map(|(id, _)| (*id).to_string())
        .collect();

    config.providers.insert(name.clone(), ProviderProfile {
        protocol: Protocol::GoogleInteractions,
        api_key: cred.access.clone(),
        base_url: GOOGLE_AI_ULTRA_BASE_URL.to_string(),
        models,
        compat_caps: CompatCaps::default(),
        route_capabilities: RouteCapabilityOverrides::default(),
        thinking_level: None,
        context_window: None,
        max_tokens: Some(GOOGLE_AI_ULTRA_MAX_OUTPUT_TOKENS),
        supports_image: Some(true),
    });
    config.oauth_providers.insert(name.clone());
    if let Some(email) = cred
        .email
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
    {
        config.oauth_accounts.insert(name, email.to_string());
    }
    Ok(())
}
