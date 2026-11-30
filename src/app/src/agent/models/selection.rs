use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;

use evot_engine::ThinkingLevel;
use parking_lot::RwLock;

use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::conf::Config;
use crate::conf::LlmConfig;

/// Where the live model selection landed after a config reload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectionReload {
    /// The live selection is still served, using fresh configuration.
    Kept,
    /// The same model id is now served by a different provider (the catalog
    /// moved it between groups); the selection followed the model.
    Followed,
    /// There was no live model yet; the configured selection took over.
    Switched,
    /// The live model is no longer served. It stays selected, and runs on it
    /// are refused until the user picks another model.
    Unavailable,
    /// No usable model remains configured.
    Unconfigured,
}

impl SelectionReload {
    pub fn has_model(self) -> bool {
        !matches!(self, Self::Unconfigured)
    }
}

/// Error for a run admitted on a model the latest config no longer serves.
pub fn unavailable_model_error(provider: &str, model: &str) -> EvotError {
    let spec = if provider.is_empty() {
        model.to_string()
    } else {
        format!("{provider}:{model}")
    };
    EvotError::Conf(format!(
        "Model '{spec}' is no longer available. Choose another model to continue."
    ))
}

/// Owns the application's live model selection, independently of sessions,
/// storage, execution and transport. Callers supply resolved configuration;
/// this service never loads or persists it.
///
/// Each transition holds one write lock so model metadata and thinking effort
/// are evaluated against the same selection. Snapshots are owned copies: an
/// admitted run or fork does not follow subsequent live model changes.
pub struct ModelSelection {
    llm: RwLock<LlmConfig>,
    /// Set when the latest reload found the live model no longer served.
    /// Written only while holding the `llm` write lock, so it always
    /// describes the selection it sits beside.
    unavailable: AtomicBool,
    /// The selection replaced by the latest provider/model switch. Compaction
    /// uses it to summarize history the previous model produced.
    previous: RwLock<Option<LlmConfig>>,
}

impl ModelSelection {
    pub fn new(llm: LlmConfig) -> Self {
        Self {
            llm: RwLock::new(llm),
            unavailable: AtomicBool::new(false),
            previous: RwLock::new(None),
        }
    }

    /// The live `(provider, model)` when the latest reload found it no longer
    /// served. Runs on it must be refused until another model is chosen.
    pub fn unavailable_model(&self) -> Option<(String, String)> {
        let current = self.llm.read();
        self.unavailable
            .load(Ordering::Acquire)
            .then(|| (current.provider.clone(), current.model.clone()))
    }

    /// Whether `llm` names the live model the latest reload found unserved.
    pub fn refuses(&self, llm: &LlmConfig) -> bool {
        self.unavailable_model()
            .is_some_and(|(provider, model)| provider == llm.provider && model == llm.model)
    }

    fn set_unavailable(&self, unavailable: bool) {
        self.unavailable.store(unavailable, Ordering::Release);
    }

    /// The model selected before the current one, if they differ.
    pub fn previous_llm(&self) -> Option<LlmConfig> {
        self.previous.read().clone()
    }

    pub fn snapshot(&self) -> LlmConfig {
        self.llm.read().clone()
    }

    /// Replace with an already resolved configuration without inheriting effort.
    pub fn replace(&self, llm: LlmConfig) {
        let mut current = self.llm.write();
        self.remember_switch(&current, &llm);
        *current = llm;
        self.set_unavailable(false);
    }

    fn remember_switch(&self, current: &LlmConfig, next: &LlmConfig) {
        if current.provider != next.provider || current.model != next.model {
            *self.previous.write() = Some(current.clone());
        }
    }

    /// Explicit override, preserving the existing Agent setter's semantics.
    pub fn set_thinking_level(&self, level: ThinkingLevel) {
        self.llm.write().thinking_level = level;
    }

    pub fn restore_thinking_level(&self, name: &str) {
        let Ok(level) = crate::conf::thinking_level_from_str(name) else {
            return;
        };
        let mut llm = self.llm.write();
        if Self::supported_thinking_levels_for(&llm).contains(&level) {
            llm.thinking_level = level;
        }
    }

    /// Apply a level the user named explicitly (`--thinking-level`). Unlike
    /// `restore_thinking_level`, an unknown or unsupported level is an error
    /// and leaves the selection untouched.
    pub fn apply_thinking_level(&self, name: &str) -> Result<()> {
        let level = crate::conf::thinking_level_from_str(name)?;
        let mut llm = self.llm.write();
        crate::conf::ensure_thinking_level_supported(&llm, level)?;
        llm.thinking_level = level;
        Ok(())
    }

    pub(crate) fn thinking_level(&self) -> ThinkingLevel {
        self.llm.read().thinking_level
    }

    /// Only effort can follow the live selection, and only on the same route.
    pub(crate) fn thinking_level_for(&self, pinned: &LlmConfig) -> ThinkingLevel {
        let live = self.llm.read();
        if live.provider == pinned.provider
            && live.model == pinned.model
            && live.protocol == pinned.protocol
            && Self::supported_thinking_levels_for(pinned).contains(&live.thinking_level)
        {
            live.thinking_level
        } else {
            pinned.thinking_level
        }
    }

    pub fn supported_thinking_levels(&self) -> Vec<ThinkingLevel> {
        Self::supported_thinking_levels_for(&self.llm.read())
    }

    pub fn supported_thinking_levels_for(llm: &LlmConfig) -> Vec<ThinkingLevel> {
        if llm.model_config.reasoning() {
            llm.model_config.supported_thinking_levels()
        } else {
            Vec::new()
        }
    }

    /// Abstract effort label for clients; omit the indicator for models with
    /// no selectable reasoning. Do not translate through provider effort maps.
    pub fn display_thinking_level_for(llm: &LlmConfig) -> String {
        if Self::supported_thinking_levels_for(llm).is_empty() {
            return String::new();
        }
        llm.thinking_level.as_str().to_string()
    }

    /// Session resume restores this snapshot over configured effort, so only
    /// retain a level the selected model actually supports.
    pub(crate) fn persisted_thinking_level_for(llm: &LlmConfig) -> Option<String> {
        let level = llm.thinking_level;
        Self::supported_thinking_levels_for(llm)
            .contains(&level)
            .then(|| level.as_str().to_string())
    }

    pub fn resolved_context_window(&self) -> u32 {
        self.llm.read().model_config.context_window()
    }

    pub fn cycle_thinking_level(&self) -> Option<ThinkingLevel> {
        let mut llm = self.llm.write();
        let levels = Self::supported_thinking_levels_for(&llm);
        if levels.is_empty() {
            return None;
        }
        let next_index = levels
            .iter()
            .position(|level| *level == llm.thinking_level)
            .map(|index| (index + 1) % levels.len())
            .unwrap_or(0);
        let next = levels[next_index];
        llm.thinking_level = next;
        Some(next)
    }

    /// Interactive model/provider switches share resolution and effort policy.
    /// Resolve before mutation; unknown explicit model ids remain supported
    /// when their provider is configured. Cloud defaults override live effort.
    pub fn select_by_spec(&self, config: &Config, spec: &str) -> Result<()> {
        let (provider, model) = config.resolve_model_spec(spec)?;
        let mut current = self.llm.write();
        let next =
            Self::resolve_interactive_switch(config, &provider, model, current.thinking_level)?;
        self.remember_switch(&current, &next);
        *current = next;
        self.set_unavailable(false);
        Ok(())
    }

    pub(crate) fn resolve_interactive_switch(
        config: &Config,
        provider: &str,
        model: Option<String>,
        current_level: ThinkingLevel,
    ) -> Result<LlmConfig> {
        let mut next = config.build_llm(provider, model)?;
        if !config.cloud_thinking_levels.contains_key(&next.model) {
            next.thinking_level = next.model_config.effective_thinking_level(current_level);
        }
        Ok(next)
    }

    /// Select from the configured model directory, applying configured effort
    /// unless explicitly overridden. Unlike `select_by_spec`, arbitrary BYOK
    /// model ids are rejected and the previous live effort is not inherited.
    /// Validation must finish before publication. The returned owned snapshot
    /// pins the caller's next run even if the live selection changes afterward.
    pub fn select_configured(
        &self,
        config: &Config,
        provider: &str,
        model: &str,
        thinking_level: Option<&str>,
    ) -> Result<LlmConfig> {
        let profile = config
            .providers
            .get(provider)
            .ok_or_else(|| EvotError::Conf(format!("provider '{provider}' is not configured")))?;
        if !profile.models.iter().any(|configured| configured == model) {
            return Err(EvotError::Conf(format!(
                "model '{model}' is not configured for provider '{provider}'"
            )));
        }
        let mut next = config.build_llm(provider, Some(model.to_string()))?;
        if let Some(name) = thinking_level {
            let level = crate::conf::thinking_level_from_str(name)?;
            crate::conf::ensure_thinking_level_supported(&next, level)?;
            next.thinking_level = level;
        }
        self.replace(next.clone());
        Ok(next)
    }

    /// Adopt a new window for the same listed cloud model. A catalog poll
    /// must not switch models. Runs already own their previous snapshot.
    pub(crate) fn refresh_cloud_context_window(&self, config: &Config) {
        let mut current = self.llm.write();
        if !config.cloud_providers.contains(&current.provider)
            || !config.serves(&current.provider, &current.model)
        {
            return;
        }
        let Some(next) = Self::rebuild_with_effort(config, &current.provider, &current) else {
            return;
        };
        if current.model_config.context_window() != next.model_config.context_window()
            || current.model_config.advertised_context_window()
                != next.model_config.advertised_context_window()
        {
            *current = next;
        }
    }

    /// Keep a still-served live selection on fresh configuration, inheriting
    /// and clamping effort. The model id is what the user chose: if the
    /// catalog moved that id to another provider (free → premium), follow it
    /// there. A selection that is no longer served stays selected and is
    /// marked unavailable; only the user picks its replacement. With no live
    /// model yet (first login) the configured default lands, and a config
    /// with no usable model clears the selection. This is distinct from an
    /// interactive model switch.
    pub fn reload_selection(&self, config: &Config) -> SelectionReload {
        let mut current = self.llm.write();
        if config.serves(&current.provider, &current.model) {
            if let Some(next) = Self::rebuild_with_effort(config, &current.provider, &current) {
                *current = next;
                self.set_unavailable(false);
                return SelectionReload::Kept;
            }
        }
        if let Some(provider) = config.provider_listing_model(&current.model, &current.provider) {
            if let Some(next) = Self::rebuild_with_effort(config, &provider, &current) {
                *current = next;
                self.set_unavailable(false);
                return SelectionReload::Followed;
            }
        }
        let has_live_model = !current.provider.is_empty() && !current.model.is_empty();
        match config.active_llm() {
            Ok(_) if has_live_model => {
                self.set_unavailable(true);
                SelectionReload::Unavailable
            }
            Ok(next) => {
                *current = next;
                self.set_unavailable(false);
                SelectionReload::Switched
            }
            Err(_) => {
                *current = LlmConfig::unconfigured();
                self.set_unavailable(false);
                SelectionReload::Unconfigured
            }
        }
    }

    /// Rebuild `current.model` under `provider`, inheriting and clamping the
    /// live thinking effort. `None` when the provider cannot build it.
    fn rebuild_with_effort(
        config: &Config,
        provider: &str,
        current: &LlmConfig,
    ) -> Option<LlmConfig> {
        let mut next = config
            .build_llm(provider, Some(current.model.clone()))
            .ok()?;
        next.thinking_level = next
            .model_config
            .effective_thinking_level(current.thinking_level);
        Some(next)
    }

    /// Restore the saved model using current configured effort. The spec is
    /// persisted state, so it follows the model id when the catalog regrouped
    /// it. A saved model that is no longer served is still restored, marked
    /// unavailable, so the session never silently continues on another
    /// model. Only a config with no usable model at all falls back to
    /// refreshing the live selection; failure leaves the state intact.
    pub fn reload_provider_for_resume(&self, config: &Config, spec: &str) -> Result<bool> {
        let mut current = self.llm.write();
        match config.resolve_persisted_model_spec(spec) {
            Ok((provider, model)) => {
                let next = config.build_llm(&provider, Some(model))?;
                *current = next;
                self.set_unavailable(false);
                Ok(true)
            }
            Err(_) if config.active_llm().is_ok() => {
                let (provider, model) = spec.split_once(':').unwrap_or(("", spec));
                let next = config
                    .build_llm(provider, Some(model.to_string()))
                    .unwrap_or_else(|_| LlmConfig {
                        provider: provider.to_string(),
                        model: model.to_string(),
                        ..LlmConfig::unconfigured()
                    });
                *current = next;
                self.set_unavailable(true);
                Ok(false)
            }
            Err(saved_error) => {
                let current_spec = format!("{}:{}", current.provider, current.model);
                let (provider, model) = config
                    .resolve_persisted_model_spec(&current_spec)
                    .map_err(|_| saved_error)?;
                let next = config.build_llm(&provider, Some(model))?;
                *current = next;
                self.set_unavailable(false);
                Ok(false)
            }
        }
    }
}
