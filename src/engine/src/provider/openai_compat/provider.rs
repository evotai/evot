//! OpenAI Chat Completions compatible provider.
//!
//! One implementation covers OpenAI, xAI, Groq, Cerebras, OpenRouter,
//! Mistral, DeepSeek, MiniMax, HuggingFace, Kimi, and any other provider
//! that implements the OpenAI Chat Completions API.
//!
//! Behavioral differences are handled via `OpenAiCompat` flags in ModelConfig.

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

pub struct OpenAiCompatProvider;

#[async_trait]
impl StreamProvider for OpenAiCompatProvider {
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

impl OpenAiCompatProvider {
    async fn stream_sink(
        &self,
        config: StreamConfig,
        tx: StreamSink,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<StreamOutcome, ProviderError> {
        let model_config = config.model_config.as_ref().ok_or_else(|| {
            ProviderError::Other("ModelConfig required for OpenAI provider".into())
        })?;
        let compat = model_config.compat().cloned().unwrap_or_default();

        let base_url = model_config.base_url();
        let url = format!("{}/chat/completions", base_url);

        let body = request::build_request_body(&config, &compat);
        debug!("OpenAI compat request: model={} url={}", config.model, url);

        let client = config.http_client()?;
        let mut builder = client
            .post(&url)
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {}", config.api_key));

        // Session identity is independent of upstream prompt-cache support.
        if let Some(session_id) = config.prompt_cache_key.as_deref() {
            if !session_id.is_empty() {
                builder = builder.header("session-id", session_id);
            }
        }

        // Add any extra headers from model config
        for (k, v) in model_config.headers() {
            builder = builder.header(k, v);
        }

        // Send request (gzipped where the endpoint has said it accepts it) and check HTTP status
        let response = http::send_json_stream_request(builder, &url, body).await?;
        let response = http::check_error_status(response).await?;

        // Classify response by content-type
        let kind = http::classify_response(&response);
        debug!("OpenAI compat response kind: {kind:?}");

        match kind {
            StreamResponseKind::Streaming => {
                sse_decode::decode_sse_stream(response, tx, cancel, &config, &compat).await
            }
            StreamResponseKind::Json => {
                json_fallback::handle_json_response(response, tx, &config, &compat)
                    .await
                    .map(StreamOutcome::complete)
            }
            StreamResponseKind::Other(ct) => Err(ProviderError::Api(format!(
                "Unexpected content type from OpenAI-compatible endpoint: {ct}"
            ))),
        }
    }
}
