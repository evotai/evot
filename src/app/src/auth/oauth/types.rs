use std::collections::BTreeMap;

use serde::Deserialize;
use serde::Serialize;

/// RFC 7517 P-256 EC private JWK used for RFC 9449 DPoP proofs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DpopJwk {
    pub kty: String,
    pub crv: String,
    pub x: String,
    pub y: String,
    pub d: String,
}

/// Public client credentials for a Desktop app OAuth client (RFC 8252 §8.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthClientCredentials {
    pub client_id: String,
    pub client_secret: String,
}

/// Persisted OAuth credential for a third-party subscription provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthCredential {
    #[serde(rename = "type")]
    pub kind: String,
    pub access: String,
    pub refresh: String,
    /// Epoch milliseconds when `access` expires.
    pub expires: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dpop_key: Option<DpopJwk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dpop_nonce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// Client credentials used to mint the refresh token so later refreshes
    /// succeed even in shells without the initial env vars set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
}

/// On-disk schema for `~/.evotai/provider-auth.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthStore {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub providers: BTreeMap<String, OAuthCredential>,
}

/// Returned immediately by `start_login` so the CLI/TUI can open the browser
/// and display the authorization URL and compliance notice while waiting.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthStartInfo {
    pub session_id: String,
    pub provider: String,
    pub provider_name: String,
    pub auth_url: String,
    pub redirect_uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice_url: Option<String>,
}

/// Final result returned by `wait_login`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthLoginResult {
    pub provider: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

/// Summary status for `evot whoami` and `/login` checks (never contains tokens).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthProviderStatus {
    pub provider: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub expires: i64,
}
