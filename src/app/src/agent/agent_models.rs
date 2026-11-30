//! Model and thinking-level selection on the agent.

use super::agent::Agent;
use crate::agent::models::SelectionReload;
use crate::base::error::Result;
use crate::conf::Config;
use crate::conf::LlmConfig;

impl Agent {
    pub fn set_llm(&self, llm: LlmConfig) {
        self.selection.replace(llm);
    }

    /// Set the active thinking level for the current provider.
    pub fn set_thinking_level(&self, level: evot_engine::ThinkingLevel) {
        self.selection.set_thinking_level(level);
    }

    /// Apply a named thinking level when supported by the active model.
    /// Kept as a public API for callers that explicitly manage live state;
    /// session resume intentionally reloads the current configured value instead.
    pub fn restore_thinking_level(&self, name: &str) {
        self.selection.restore_thinking_level(name);
    }

    /// Apply an explicitly requested level to the live selection without
    /// persisting it. Unknown or unsupported levels are errors.
    pub fn apply_thinking_level(&self, name: &str) -> Result<()> {
        self.selection.apply_thinking_level(name)
    }

    /// Thinking levels the current model can cycle through, in ascending order
    /// of effort. Empty when the model does not honor a reasoning effort (e.g.
    /// an OpenAI-compatible provider without the reasoning-effort capability).
    pub fn supported_thinking_levels(&self) -> Vec<evot_engine::ThinkingLevel> {
        self.selection.supported_thinking_levels()
    }

    /// The active model's resolved context window in tokens, after applying
    /// explicit overrides. Used to size and validate compaction so the retained
    /// context fits what the model actually accepts.
    pub fn resolved_context_window(&self) -> u32 {
        self.selection.resolved_context_window()
    }

    /// Advance the thinking level to the next supported tier, wrapping around.
    /// Returns the new level, or `None` when the model has no selectable levels.
    pub fn cycle_thinking_level(&self) -> Option<evot_engine::ThinkingLevel> {
        self.selection.cycle_thinking_level()
    }

    /// Set the active model by spec (e.g. "deepseek-chat" or "openrouter:google/gemini-2.5-pro").
    ///
    /// Resolution and provider config errors are returned before mutating the
    /// active LLM. Explicit `provider:model` remains the escape hatch for model
    /// ids not listed in config, as long as the provider itself exists.
    pub fn set_model_by_spec(&self, config: &Config, spec: &str) -> Result<()> {
        self.selection.select_by_spec(config, spec)?;
        self.refresh_model_catalog(config);
        Ok(())
    }

    /// Select a model from the configured directory and return the exact
    /// snapshot to pin to a run. This does not persist configuration.
    pub fn select_configured_model(
        &self,
        config: &Config,
        provider: &str,
        model: &str,
        thinking_level: Option<&str>,
    ) -> Result<LlmConfig> {
        let llm = self
            .selection
            .select_configured(config, provider, model, thinking_level)?;
        self.refresh_model_catalog(config);
        Ok(llm)
    }

    /// Re-resolve the live selection against a reloaded config, after login,
    /// logout, key recovery, or a settings write.
    ///
    /// The live (provider, model) is authoritative whenever the new config still
    /// serves it: re-minting a scoped key must not move a running session onto
    /// the catalog's landing model. Its thinking level rides along, clamped to
    /// what the model supports. A live model the config no longer serves stays
    /// selected and is marked unavailable, so runs on it are refused until the
    /// user picks another. Only with no live model (first login) does the
    /// config's own active selection take over; a config with no usable model
    /// leaves no model at all.
    ///
    /// Total by construction: every config maps to one landing, so callers
    /// never have to invent a recovery of their own.
    pub fn reload_selection(&self, config: &Config) -> SelectionReload {
        self.refresh_model_catalog(config);
        self.selection.reload_selection(config)
    }

    /// The live `(provider, model)` when the latest reload found it no longer
    /// served; runs on it are refused until another model is chosen.
    pub fn unavailable_model(&self) -> Option<(String, String)> {
        self.selection.unavailable_model()
    }

    /// Restore a resumed session's saved provider/model. A saved model that is
    /// no longer served is restored marked unavailable rather than replaced.
    /// Only a config with no usable model falls back to re-resolving the live
    /// selection. Returns whether the saved selection was restored as served.
    pub fn reload_provider_for_resume(&self, config: &Config, spec: &str) -> Result<bool> {
        self.refresh_model_catalog(config);
        self.selection.reload_provider_for_resume(config, spec)
    }

    /// Refresh the active cloud model's context capacity for future runs.
    pub fn refresh_cloud_context_window(&self, config: &Config) {
        self.selection.refresh_cloud_context_window(config);
    }

    /// Refresh the available handoff targets without changing the active model.
    pub fn refresh_model_catalog(&self, config: &Config) {
        *self.model_catalog_config.write() = std::sync::Arc::new(config.clone());
    }
}
