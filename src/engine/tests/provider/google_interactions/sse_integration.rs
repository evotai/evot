use evotengine::provider::google_interactions::classify_google_interactions_error;
use evotengine::provider::ApiProtocol;
use evotengine::provider::GoogleInteractionsProvider;
use evotengine::provider::ProviderError;
use evotengine::provider::StreamConfig;
use evotengine::provider::StreamEvent;
use evotengine::provider::StreamProvider;
use evotengine::retry::should_retry;
use evotengine::types::*;
use reqwest::header::HeaderMap;
use reqwest::header::HeaderValue;
use serde_json::json;
use tokio_util::sync::CancellationToken;
use wiremock::matchers::header;
use wiremock::matchers::method;
use wiremock::matchers::path;
use wiremock::Mock;
use wiremock::MockServer;
use wiremock::ResponseTemplate;

use super::super::fixtures::stream_config::*;

fn ultra_stream_config(base_url: &str, model: &str) -> StreamConfig {
    let model_config = resolved_model_config(
        ApiProtocol::GoogleInteractions,
        "google-ai-ultra",
        model,
        base_url,
        None,
        Default::default(),
        Default::default(),
    );
    StreamConfigBuilder::new()
        .model(model)
        .api_key("ya29.test-access-token")
        .model_config(model_config)
        .thinking(ThinkingLevel::High)
        .messages(vec![Message::user("check repo")])
        .build()
}

#[tokio::test]
async fn streams_thought_signature_text_tool_call_and_usage(
) -> Result<(), Box<dyn std::error::Error>> {
    let server = MockServer::start().await;
    let sse = concat!(
        "data: {\"event_type\":\"step.start\",\"index\":0,\"step\":{\"type\":\"thought\"}}\n\n",
        "data: {\"event_type\":\"step.delta\",\"index\":0,\"delta\":{\"type\":\"thought_summary\",\"content\":{\"type\":\"text\",\"text\":\"Checking git status\"}}}\n\n",
        "data: {\"event_type\":\"step.delta\",\"index\":0,\"delta\":{\"type\":\"thought_signature\",\"signature\":\"ErEC_part1\"}}\n\n",
        "data: {\"event_type\":\"step.delta\",\"index\":0,\"delta\":{\"type\":\"thought_signature\",\"signature\":\"_part2\"}}\n\n",
        "data: {\"event_type\":\"step.stop\",\"index\":0}\n\n",
        "data: {\"event_type\":\"step.start\",\"index\":1,\"step\":{\"type\":\"model_output\"}}\n\n",
        "data: {\"event_type\":\"step.delta\",\"index\":1,\"delta\":{\"type\":\"text\",\"text\":\"Running command\"}}\n\n",
        "data: {\"event_type\":\"step.stop\",\"index\":1}\n\n",
        "data: {\"event_type\":\"step.start\",\"index\":2,\"step\":{\"type\":\"function_call\",\"id\":\"call_99\",\"name\":\"bash\"}}\n\n",
        "data: {\"event_type\":\"step.delta\",\"index\":2,\"delta\":{\"type\":\"arguments_delta\",\"arguments\":\"{\\\"command\\\":\"}}\n\n",
        "data: {\"event_type\":\"step.delta\",\"index\":2,\"delta\":{\"type\":\"arguments_delta\",\"arguments\":\"\\\"git status\\\"}\"}}\n\n",
        "data: {\"event_type\":\"step.stop\",\"index\":2}\n\n",
        "data: {\"event_type\":\"interaction.completed\",\"interaction\":{\"id\":\"int_123\",\"status\":\"requires_action\",\"usage\":{\"total_input_tokens\":1000,\"total_cached_tokens\":400,\"total_output_tokens\":50,\"total_thought_tokens\":30,\"total_tokens\":1080}}}\n\n",
        "data: [DONE]\n\n",
    );

    Mock::given(method("POST"))
        .and(path("/interactions:createPerUserQuota"))
        .and(header("authorization", "Bearer ya29.test-access-token"))
        .and(header("accept", "text/event-stream"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_raw(sse, "text/event-stream"),
        )
        .mount(&server)
        .await;

    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let outcome = GoogleInteractionsProvider
        .stream(
            ultra_stream_config(&server.uri(), "gemini-4-neon"),
            tx,
            CancellationToken::new(),
        )
        .await?;

    let mut events = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        events.push(ev);
    }

    assert!(events.iter().any(
        |e| matches!(e, StreamEvent::ThinkingDelta { delta, .. } if delta == "Checking git status")
    ));
    assert!(events
        .iter()
        .any(|e| matches!(e, StreamEvent::TextDelta { delta, .. } if delta == "Running command")));
    assert!(events
        .iter()
        .any(|e| matches!(e, StreamEvent::ToolCallEnd { id, name, arguments, .. } if id == "call_99" && name == "bash" && *arguments == json!({"command": "git status"}))));

    let Message::Assistant {
        content,
        stop_reason,
        usage,
        response_id,
        ..
    } = outcome.into_message()
    else {
        panic!("expected assistant message");
    };

    assert_eq!(stop_reason, StopReason::ToolUse);
    assert_eq!(response_id.as_deref(), Some("int_123"));
    assert_eq!(usage.input, 600);
    assert_eq!(usage.cache_read, 400);
    assert_eq!(usage.output, 80);
    assert_eq!(usage.reasoning_output, 30);
    assert_eq!(usage.total_tokens, 1080);

    assert!(matches!(
        &content[0],
        Content::Thinking {
            thinking,
            metadata: Some(ThinkingMetadata::GoogleInteractions { signature })
        } if thinking == "Checking git status" && signature == "ErEC_part1_part2"
    ));
    Ok(())
}

#[tokio::test]
async fn premature_eof_before_interaction_completed_is_protocol_incomplete(
) -> Result<(), Box<dyn std::error::Error>> {
    let server = MockServer::start().await;
    let sse = "data: {\"event_type\":\"step.start\",\"index\":0,\"step\":{\"type\":\"model_output\"}}\n\n\
               data: {\"event_type\":\"step.delta\",\"index\":0,\"delta\":{\"type\":\"text\",\"text\":\"partial\"}}\n\n";
    Mock::given(method("POST"))
        .and(path("/interactions:createPerUserQuota"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_raw(sse, "text/event-stream"),
        )
        .mount(&server)
        .await;

    let (tx, _rx) = tokio::sync::mpsc::channel(16);
    let err = GoogleInteractionsProvider
        .stream(
            ultra_stream_config(&server.uri(), "gemini-4-neon"),
            tx,
            CancellationToken::new(),
        )
        .await
        .expect_err("expected incomplete error");
    assert!(matches!(err, ProviderError::ProtocolIncomplete(_)));
    Ok(())
}

#[test]
fn classifies_429_per_minute_allowance_and_not_on_plan_correctly() {
    // Per-minute 429 is retryable.
    let per_minute = classify_google_interactions_error(
        429,
        &HeaderMap::new(),
        r#"{"error":{"message":"Resource has been exhausted (e.g. check quota)."}}"#,
        "gemini-4-neon",
    );
    assert!(matches!(per_minute, ProviderError::RateLimited { .. }));
    assert!(should_retry(&per_minute));

    // Monthly allowance 429 with long Retry-After is non-retryable and formats duration.
    let mut headers = HeaderMap::new();
    headers.insert("retry-after", HeaderValue::from_static("36000"));
    let allowance = classify_google_interactions_error(
        429,
        &headers,
        r#"{"error":{"message":"You've reached your monthly Google AI Ultra allowance in third-party apps."}}"#,
        "gemini-4-neon",
    );
    assert!(!should_retry(&allowance));
    let msg = allowance.to_string();
    assert!(msg.contains("Resets in 10h 0m."), "{msg}");
    assert!(msg.contains("https://ai.dev/connect"), "{msg}");

    // Not on plan (quotaValue == 0) is non-retryable.
    let not_on_plan = classify_google_interactions_error(
        429,
        &HeaderMap::new(),
        r#"{"error":{"message":"Quota exceeded","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateContentPerMonth","quotaValue":"0"}]}]}}"#,
        "gemini-4-argon",
    );
    assert!(!should_retry(&not_on_plan));
    assert!(
        not_on_plan
            .to_string()
            .contains("gemini-4-argon is not available on the Google AI Ultra plan"),
        "{not_on_plan}"
    );
}

#[test]
fn classifies_array_401_and_sse_error_403_bodies() {
    let array_401 = classify_google_interactions_error(
        401,
        &HeaderMap::new(),
        r#"[{"error":{"code":401,"message":"Request had invalid authentication credentials."}}]"#,
        "gemini-4-neon",
    );
    assert!(matches!(array_401, ProviderError::Auth(_)));
    assert!(array_401.to_string().contains("/login google-ai-ultra"));

    let sse_403 = classify_google_interactions_error(
        403,
        &HeaderMap::new(),
        "event: error\ndata: {\"error\":{\"message\":\"OAuth client is not authorized\",\"details\":[{\"@type\":\"type.googleapis.com/google.rpc.ErrorInfo\",\"reason\":\"SERVICE_DISABLED\"}]}}\n\n",
        "gemini-4-neon",
    );
    assert!(matches!(sse_403, ProviderError::Auth(_)));
    assert!(sse_403
        .to_string()
        .contains("currently unavailable in Evot"));
}
