//! Channel configuration types.
//!
//! Defined here (not under `gateway`) so the config layer owns its schema and
//! channel implementations depend on conf — never the reverse.

use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct FeishuChannelConfig {
    pub app_id: String,
    pub app_secret: String,
    #[serde(default = "default_true")]
    pub mention_only: bool,
    #[serde(default)]
    pub allow_from: Vec<String>,
    #[serde(default)]
    pub default_chat_id: String,
}

impl FeishuChannelConfig {
    /// A delivery destination is not an authorization grant. Empty means no
    /// inbound agent runs; only an explicit wildcard trusts all senders.
    pub fn allows_sender(&self, sender_id: &str) -> bool {
        !sender_id.is_empty()
            && self
                .allow_from
                .iter()
                .any(|id| id == "*" || id == sender_id)
    }
}

fn default_true() -> bool {
    true
}
