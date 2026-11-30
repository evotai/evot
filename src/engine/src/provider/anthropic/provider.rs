//! Anthropic Claude provider (Messages API with streaming + JSON fallback).

use async_trait::async_trait;
use tokio::sync::mpsc;
use tracing::debug;

use super::json_fallback;
use super::request;
use super::sse_decode;
use crate::provider::error::*;
use crate::provider::stream::http::StreamResponseKind;
use crate::provider::stream::http::{self};
use crate::provider::stream::sink::StreamSink;
use crate::provider::traits::*;

const API_VERSION: &str = "2023-06-01";

pub struct AnthropicProvider;

#[async_trait]
impl StreamProvider for AnthropicProvider {
    async fn stream(
        &self,
        config: StreamConfig,
        tx: mpsc::Sender<StreamEvent>,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<StreamOutcome, ProviderError> {
        let sink = StreamSink::new(tx, cancel.clone());
        self.stream_sink(config, sink, cancel).await
    }
}

impl AnthropicProvider {
    async fn stream_sink(
        &self,
        config: StreamConfig,
        tx: StreamSink,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<StreamOutcome, ProviderError> {
        let is_oauth = config.api_key.contains("sk-ant-oat");

        let base_url = config
            .model_config
            .as_ref()
            .map(|mc| mc.base_url().trim_end_matches('/').to_string())
            .filter(|url: &String| !url.is_empty())
            .unwrap_or_else(|| "https://api.anthropic.com".into());

        let is_custom = base_url != "https://api.anthropic.com";
        let url = request::build_messages_url(&base_url);

        let body = request::build_request_body(&config, is_oauth);
        debug!(
            "Anthropic request: model={}, oauth={}, url={}",
            config.model, is_oauth, url
        );

        let client = config.http_client()?;
        let mut builder = client.post(&url).header("content-type", "application/json");

        // Session identity for observability. Claude CLI carries this inside
        // body metadata.user_id; we use a transport header instead so the
        // request body stays identical across providers. Unknown headers are
        // ignored by Anthropic-compatible endpoints, while proxies (llmproxy)
        // read x-session-id to group requests into conversations.
        if let Some(session_id) = config.prompt_cache_key.as_deref() {
            if !session_id.is_empty() {
                builder = builder.header("x-session-id", session_id);
            }
        }

        if is_custom {
            // Custom endpoint — Bearer auth, no Anthropic-specific headers
            builder = builder.header("authorization", format!("Bearer {}", config.api_key));
        } else if is_oauth {
            // Official endpoint, OAuth token
            builder = builder
                .header("authorization", format!("Bearer {}", config.api_key))
                .header("anthropic-beta", "claude-code-20250219,oauth-2025-04-20")
                .header("anthropic-dangerous-direct-browser-access", "true")
                .header("user-agent", "claude-cli/2.1.2 (external, cli)")
                .header("x-app", "cli");
        } else {
            // Official endpoint, API key
            builder = builder
                .header("anthropic-version", API_VERSION)
                .header("x-api-key", &config.api_key);
        }

        // Extra headers from model config (e.g. custom auth overrides)
        if let Some(mc) = &config.model_config {
            for (k, v) in mc.headers() {
                builder = builder.header(k, v);
            }
        }

        // Send request (gzipped where the endpoint has said it accepts it) and check HTTP status
        let response = http::send_json_stream_request(builder, &url, body).await?;
        let response = http::check_error_status(response).await?;

        // Classify response by content-type
        let kind = http::classify_response(&response);
        debug!("Anthropic response kind: {kind:?}");

        match kind {
            StreamResponseKind::Streaming => {
                sse_decode::decode_sse_stream(response, tx, cancel, &config).await
            }
            StreamResponseKind::Json => json_fallback::handle_json_response(response, tx, &config)
                .await
                .map(StreamOutcome::complete),
            StreamResponseKind::Other(ct) => Err(ProviderError::Api(format!(
                "Unexpected content type from Anthropic: {ct}"
            ))),
        }
    }
}
