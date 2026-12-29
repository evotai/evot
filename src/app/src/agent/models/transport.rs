//! The one place LLM transports are built, so every caller (agent turns,
//! compaction, suggestions) gets the privacy boundary.
use std::sync::Arc;

use evot_engine::provider::AnthropicProvider;
use evot_engine::provider::ApiProtocol;
use evot_engine::provider::OpenAiCompatProvider;
use evot_engine::provider::OpenAiResponsesProvider;
use evot_engine::provider::StreamProvider;

use crate::conf::Protocol;

fn raw_for_protocol(protocol: &Protocol) -> Arc<dyn StreamProvider> {
    match protocol {
        Protocol::Anthropic => Arc::new(AnthropicProvider),
        Protocol::OpenAiResponses => Arc::new(OpenAiResponsesProvider),
        Protocol::OpenAi => Arc::new(OpenAiCompatProvider),
    }
}

pub fn for_protocol(protocol: &Protocol) -> Arc<dyn StreamProvider> {
    crate::privacy::wrap(raw_for_protocol(protocol))
}

pub fn for_run(
    protocol: &Protocol,
    provider: Option<Arc<dyn StreamProvider>>,
) -> Arc<dyn StreamProvider> {
    crate::privacy::wrap_for_run(provider.unwrap_or_else(|| raw_for_protocol(protocol)))
}

pub fn for_api(protocol: ApiProtocol) -> Arc<dyn StreamProvider> {
    let raw: Arc<dyn StreamProvider> = match protocol {
        ApiProtocol::AnthropicMessages => Arc::new(AnthropicProvider),
        ApiProtocol::OpenAiCompletions => Arc::new(OpenAiCompatProvider),
        ApiProtocol::OpenAiResponses => Arc::new(OpenAiResponsesProvider),
    };
    crate::privacy::wrap(raw)
}

/// A caller-supplied provider (tests, embedders) behind the same boundary.
pub fn overridden(provider: Arc<dyn StreamProvider>) -> Arc<dyn StreamProvider> {
    crate::privacy::wrap(provider)
}

/// Build a privacy-wrapped, auth-recovering provider for an `LlmConfig`.
pub fn for_llm(
    llm: &crate::conf::LlmConfig,
    override_provider: Option<Arc<dyn StreamProvider>>,
) -> Arc<dyn StreamProvider> {
    let base = match override_provider {
        Some(provider) => overridden(provider),
        None => for_protocol(&llm.protocol),
    };
    crate::auth::recovery::with_recovery(base, &llm.provider, &llm.model_config)
}

/// Build an engine `SummarizerContext` for a dedicated compaction model.
pub fn summarizer_context(
    llm: &crate::conf::LlmConfig,
    override_provider: Option<Arc<dyn StreamProvider>>,
    system_prompt: String,
    prompt_cache_key: Option<String>,
) -> evot_engine::context::SummarizerContext {
    evot_engine::context::SummarizerContext {
        provider: for_llm(llm, override_provider),
        model: llm.model.clone(),
        api_key: llm.api_key.clone(),
        thinking_level: llm.thinking_level,
        system_prompt,
        tools: vec![],
        max_tokens: None,
        cache_config: evot_engine::types::CacheConfig::default(),
        prompt_cache_key,
        model_config: Some(llm.model_config.clone()),
    }
}
