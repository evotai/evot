//! Google Interactions API provider (`interactions:createPerUserQuota`).

use async_trait::async_trait;
use futures::StreamExt;
use tokio::sync::mpsc;
use tracing::debug;

use super::errors;
use super::request;
use super::sse_decode;
use crate::provider::error::ProviderError;
use crate::provider::model::ModelConfig;
use crate::provider::stream::http;
use crate::provider::stream::sink::StreamSink;
use crate::provider::traits::StreamConfig;
use crate::provider::traits::StreamEvent;
use crate::provider::traits::StreamOutcome;
use crate::provider::traits::StreamProvider;

const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;

pub struct GoogleInteractionsProvider;

#[async_trait]
impl StreamProvider for GoogleInteractionsProvider {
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

impl GoogleInteractionsProvider {
    async fn stream_sink(
        &self,
        config: StreamConfig,
        tx: StreamSink,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<StreamOutcome, ProviderError> {
        let model_config = config.model_config.as_ref().ok_or_else(|| {
            ProviderError::Other("ModelConfig required for Google Interactions provider".into())
        })?;
        if config.api_key.trim().is_empty() {
            return Err(ProviderError::Auth(format!(
                "No credentials for provider: {}. Run /login google-ai-ultra.",
                model_config.provider()
            )));
        }

        let url = format!(
            "{}/interactions:createPerUserQuota",
            model_config.base_url().trim_end_matches('/')
        );
        let body = request::build_request_body(&config);
        debug!(
            "Google Interactions request: model={} url={}",
            config.model, url
        );

        let response = http::send_json_stream_request(
            build_http_request(&url, model_config, &config)?,
            &url,
            body,
        )
        .await?;

        if !response.status().is_success() {
            let status = response.status().as_u16();
            let headers = response.headers().clone();
            let err_body = read_limited_error_body(response).await;
            return Err(errors::classify_google_interactions_error(
                status,
                &headers,
                &err_body,
                &config.model,
            ));
        }

        match http::classify_response(&response) {
            http::StreamResponseKind::Streaming => {
                sse_decode::decode_sse_stream(response, tx, cancel, &config).await
            }
            http::StreamResponseKind::Json => Err(ProviderError::Api(
                "Google Interactions returned JSON for a streaming request".into(),
            )),
            http::StreamResponseKind::Other(content_type) => Err(ProviderError::Api(format!(
                "Unexpected content type from Google Interactions endpoint: {content_type}"
            ))),
        }
    }
}

fn build_http_request(
    url: &str,
    model_config: &ModelConfig,
    config: &StreamConfig,
) -> Result<reqwest::RequestBuilder, ProviderError> {
    let client = config.http_client()?;
    let mut builder = client
        .post(url)
        .header("accept", "text/event-stream")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {}", config.api_key));
    for (key, value) in model_config.headers() {
        builder = builder.header(key, value);
    }
    Ok(builder)
}

async fn read_limited_error_body(response: reqwest::Response) -> String {
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::with_capacity(MAX_ERROR_BODY_BYTES.min(8192));
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            break;
        };
        let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(bytes.len());
        if chunk.len() > remaining {
            bytes.extend_from_slice(&chunk[..remaining]);
            break;
        }
        bytes.extend_from_slice(&chunk);
        if bytes.len() == MAX_ERROR_BODY_BYTES {
            break;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}
