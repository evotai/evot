//! Resolving a `provider:model` spec that was written by an earlier run.
//!
//! Sessions and scheduled tasks persist the model they run on. The catalog
//! underneath changes over time: a model moves between tiers, or the server
//! renames how it groups its providers. Prefer the exact id everywhere
//! before considering a version change within a named cloud model line.
//!
//! [`Config::resolve_model_spec`] stays strict so an interactive `--model`
//! still reports a typo. Anything read back from storage comes through here.

use super::Config;
use crate::base::error::EvotError;
use crate::base::error::Result;

/// Named GPT releases use `gpt-<major>.<minor>-<name>`. Keep the name
/// and major version as identity: Sol and Astra are distinct choices.
fn named_gpt_release(id: &str) -> Option<(&str, u32, u32)> {
    let (version, name) = id.strip_prefix("gpt-")?.split_once('-')?;
    let (major, minor) = version.split_once('.')?;
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_lowercase()) {
        return None;
    }
    Some((name, major.parse().ok()?, minor.parse().ok()?))
}

impl Config {
    /// Only follow a removed cloud id to a single newer release on the
    /// same provider. Never infer a replacement from rank or display text.
    fn cloud_model_successor(&self, provider: &str, model: &str) -> Option<&str> {
        if !self.cloud_providers.contains(provider) {
            return None;
        }
        let (name, major, minor) = named_gpt_release(model)?;
        let profile = self.providers.get(provider)?;
        if profile.api_key.trim().is_empty() {
            return None;
        }
        let mut matches = profile.models.iter().filter(|id| {
            named_gpt_release(id).is_some_and(|(line, series, version)| {
                line == name && series == major && version > minor
            })
        });
        let successor = matches.next()?;
        matches.next().is_none().then_some(successor.as_str())
    }

    /// Live refresh and resume must resolve the same choice. Prefer the
    /// original route, then an explicit listing elsewhere, then a rename.
    pub(crate) fn resolve_previous_model(
        &self,
        saved: &str,
        model: &str,
    ) -> Option<(String, String)> {
        if self.serves(saved, model) {
            return Some((saved.to_owned(), model.to_owned()));
        }
        if let Some(provider) = self.provider_listing_model(model, saved) {
            tracing::info!(%saved, %model, %provider, "model now served elsewhere");
            return Some((provider, model.to_owned()));
        }
        let successor = self.cloud_model_successor(saved, model)?;
        Some((saved.to_owned(), successor.to_owned()))
    }

    /// Resolve a persisted spec into a `(provider, model)` pair this config serves.
    pub fn resolve_persisted_model_spec(&self, spec: &str) -> Result<(String, String)> {
        let (saved, model) = spec.split_once(':').unwrap_or(("", spec));
        self.resolve_previous_model(saved, model).ok_or_else(|| {
            EvotError::Conf(format!(
                "model '{model}' is not served by any configured provider (saved as '{spec}')"
            ))
        })
    }
}
