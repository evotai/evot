//! SSE stream decoder for Google Interactions (`step.start`, `step.delta`,
//! `step.stop`, `interaction.completed`, `error`).

use std::collections::HashMap;

use serde_json::json;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::provider::error::classify_stream_error;
use crate::provider::error::ProviderError;
use crate::provider::json_repair::try_repair_json;
use crate::provider::stream::sink::StreamSink;
use crate::provider::stream::sse::finish_assistant_stream;
use crate::provider::stream::sse::AssembledAssistant;
use crate::provider::stream::sse::SseReader;
use crate::provider::traits::StreamConfig;
use crate::provider::traits::StreamEvent;
use crate::provider::traits::StreamOutcome;
use crate::types::Content;
use crate::types::StopReason;
use crate::types::ThinkingMetadata;
use crate::types::Usage;

#[derive(Debug)]
enum OpenStep {
    Thinking {
        content_index: usize,
    },
    Text {
        content_index: usize,
    },
    Tool {
        content_index: usize,
        id: String,
        name: String,
        arguments: String,
    },
}

#[derive(Default)]
struct InteractionsSseState {
    content: Vec<Content>,
    open_steps: HashMap<usize, OpenStep>,
    usage: Usage,
    response_id: Option<String>,
    status: Option<String>,
}

pub(crate) async fn decode_sse_stream(
    response: reqwest::Response,
    tx: StreamSink,
    cancel: CancellationToken,
    config: &StreamConfig,
) -> Result<StreamOutcome, ProviderError> {
    let mut reader = SseReader::start(response, &tx).await;
    let mut state = InteractionsSseState::default();

    while let Some(event) = reader.next_cancellable(&cancel).await? {
        let data = event.data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let payload: Value = serde_json::from_str(data).map_err(|error| {
            ProviderError::Api(format!(
                "Failed to parse Google Interactions SSE event: {error}"
            ))
        })?;
        handle_event(&payload, &tx, &mut state).await?;
        if state.status.is_some() {
            break;
        }
    }

    if cancel.is_cancelled() {
        return Err(ProviderError::Cancelled);
    }

    let Some(raw_status) = state.status.take() else {
        return Err(ProviderError::ProtocolIncomplete(
            "Google stream ended before interaction.completed".into(),
        ));
    };

    let stop_reason = map_status(&raw_status)?;
    if stop_reason != StopReason::Length {
        flush_open_tools(&tx, &mut state).await;
    }

    finish_assistant_stream(&tx, config, "google-ai-ultra", AssembledAssistant {
        content: state.content,
        stop_reason,
        usage: state.usage,
        error_message: None,
        response_id: state.response_id,
        served_model: None,
    })
    .await
}

async fn handle_event(
    payload: &Value,
    tx: &StreamSink,
    state: &mut InteractionsSseState,
) -> Result<(), ProviderError> {
    let event_type = payload
        .get("event_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    match event_type {
        "step.start" => {
            if let (Some(index), Some(step)) = (
                payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|i| i as usize),
                payload.get("step"),
            ) {
                handle_step_start(index, step, tx, state).await;
            }
        }
        "step.delta" => {
            if let (Some(index), Some(delta)) = (
                payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|i| i as usize),
                payload.get("delta"),
            ) {
                handle_step_delta(index, delta, tx, state).await;
            }
        }
        "step.stop" => {
            if let Some(index) = payload
                .get("index")
                .and_then(Value::as_u64)
                .map(|i| i as usize)
            {
                handle_step_stop(index, tx, state).await;
            }
        }
        "interaction.completed" => {
            if let Some(interaction) = payload.get("interaction") {
                if state.response_id.is_none() {
                    state.response_id = interaction
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty())
                        .map(String::from);
                }
                if let Some(usage) = interaction.get("usage") {
                    state.usage = parse_usage(usage);
                }
                state.status = interaction
                    .get("status")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or_else(|| Some("unknown".to_string()));
            }
        }
        "error" => {
            let message = payload
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("Google stream error");
            return Err(classify_stream_error(message, Some(payload)));
        }
        _ => {}
    }
    Ok(())
}

async fn handle_step_start(
    index: usize,
    step: &Value,
    tx: &StreamSink,
    state: &mut InteractionsSseState,
) {
    let step_type = step.get("type").and_then(Value::as_str).unwrap_or("");
    match step_type {
        "thought" => {
            let metadata = step
                .get("signature")
                .and_then(Value::as_str)
                .filter(|sig| !sig.is_empty())
                .map(|sig| ThinkingMetadata::GoogleInteractions {
                    signature: sig.to_string(),
                });
            let content_index = state.content.len();
            state.content.push(Content::Thinking {
                thinking: String::new(),
                metadata,
            });
            state
                .open_steps
                .insert(index, OpenStep::Thinking { content_index });
        }
        "model_output" => {
            let content_index = state.content.len();
            state.content.push(Content::Text {
                text: String::new(),
            });
            state
                .open_steps
                .insert(index, OpenStep::Text { content_index });
        }
        "function_call" => {
            let id = step
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let name = step
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let content_index = state.content.len();
            state.content.push(Content::ToolCall {
                id: id.clone(),
                name: name.clone(),
                arguments: json!({}),
                metadata: None,
            });
            state.open_steps.insert(index, OpenStep::Tool {
                content_index,
                id: id.clone(),
                name: name.clone(),
                arguments: String::new(),
            });
            let _ = tx
                .send(StreamEvent::ToolCallStart {
                    content_index,
                    id,
                    name,
                })
                .await;
        }
        _ => {}
    }
}

async fn handle_step_delta(
    index: usize,
    delta: &Value,
    tx: &StreamSink,
    state: &mut InteractionsSseState,
) {
    let delta_type = delta.get("type").and_then(Value::as_str).unwrap_or("");
    let Some(open) = state.open_steps.get_mut(&index) else {
        return;
    };
    match (delta_type, open) {
        ("text", OpenStep::Text { content_index }) => {
            let Some(text) = delta.get("text").and_then(Value::as_str) else {
                return;
            };
            if text.is_empty() {
                return;
            }
            if let Some(Content::Text { text: buf }) = state.content.get_mut(*content_index) {
                buf.push_str(text);
            }
            let _ = tx
                .send(StreamEvent::TextDelta {
                    content_index: *content_index,
                    delta: text.to_string(),
                })
                .await;
        }
        ("thought_summary", OpenStep::Thinking { content_index }) => {
            let Some(content_obj) = delta.get("content") else {
                return;
            };
            if content_obj.get("type").and_then(Value::as_str) != Some("text") {
                return;
            }
            let Some(text) = content_obj.get("text").and_then(Value::as_str) else {
                return;
            };
            if text.is_empty() {
                return;
            }
            if let Some(Content::Thinking { thinking, .. }) = state.content.get_mut(*content_index)
            {
                thinking.push_str(text);
            }
            let _ = tx
                .send(StreamEvent::ThinkingDelta {
                    content_index: *content_index,
                    delta: text.to_string(),
                })
                .await;
        }
        ("thought_signature", OpenStep::Thinking { content_index }) => {
            let Some(sig) = delta.get("signature").and_then(Value::as_str) else {
                return;
            };
            if sig.is_empty() {
                return;
            }
            if let Some(Content::Thinking { metadata, .. }) = state.content.get_mut(*content_index)
            {
                match metadata {
                    Some(ThinkingMetadata::GoogleInteractions { signature }) => {
                        signature.push_str(sig);
                    }
                    _ => {
                        *metadata = Some(ThinkingMetadata::GoogleInteractions {
                            signature: sig.to_string(),
                        });
                    }
                }
            }
        }
        (
            "arguments_delta",
            OpenStep::Tool {
                content_index,
                id,
                name,
                arguments,
            },
        ) => {
            let Some(frag) = delta.get("arguments").and_then(Value::as_str) else {
                return;
            };
            if frag.is_empty() {
                return;
            }
            arguments.push_str(frag);
            let _ = tx
                .send(StreamEvent::ToolCallDelta {
                    content_index: *content_index,
                    id: id.clone(),
                    name: name.clone(),
                    delta: frag.to_string(),
                })
                .await;
        }
        _ => {}
    }
}

async fn handle_step_stop(index: usize, tx: &StreamSink, state: &mut InteractionsSseState) {
    let Some(open) = state.open_steps.remove(&index) else {
        return;
    };
    if let OpenStep::Tool {
        content_index,
        id,
        name,
        arguments,
    } = open
    {
        finalize_tool(tx, &mut state.content, content_index, id, name, &arguments).await;
    }
}

async fn flush_open_tools(tx: &StreamSink, state: &mut InteractionsSseState) {
    let mut pending: Vec<(usize, OpenStep)> = state.open_steps.drain().collect();
    pending.sort_by_key(|(idx, _)| *idx);
    for (_, open) in pending {
        if let OpenStep::Tool {
            content_index,
            id,
            name,
            arguments,
        } = open
        {
            finalize_tool(tx, &mut state.content, content_index, id, name, &arguments).await;
        }
    }
}

async fn finalize_tool(
    tx: &StreamSink,
    content: &mut [Content],
    content_index: usize,
    id: String,
    name: String,
    raw_arguments: &str,
) {
    let parsed = parse_tool_arguments(raw_arguments);
    if let Some(Content::ToolCall { arguments, .. }) = content.get_mut(content_index) {
        *arguments = parsed.clone();
    }
    let _ = tx
        .send(StreamEvent::ToolCallEnd {
            content_index,
            id,
            name,
            arguments: parsed,
        })
        .await;
}

fn parse_tool_arguments(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    serde_json::from_str::<Value>(trimmed)
        .or_else(|_| try_repair_json(trimmed))
        .unwrap_or_else(|_| json!({}))
}

fn parse_usage(usage: &Value) -> Usage {
    let total_input = usage
        .get("total_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached = usage
        .get("total_cached_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_visible = usage
        .get("total_output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let thought = usage
        .get("total_thought_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let input = total_input.saturating_sub(cached);
    let output = output_visible.saturating_add(thought);
    let total_tokens = usage
        .get("total_tokens")
        .and_then(Value::as_u64)
        .filter(|t| *t > 0)
        .unwrap_or_else(|| input.saturating_add(output).saturating_add(cached));

    Usage {
        input,
        output,
        cache_read: cached,
        cache_write: 0,
        total_tokens,
        reasoning_output: thought,
    }
}

fn map_status(status: &str) -> Result<StopReason, ProviderError> {
    match status {
        "completed" => Ok(StopReason::Stop),
        "requires_action" => Ok(StopReason::ToolUse),
        "incomplete" => Ok(StopReason::Length),
        other => Err(ProviderError::Api(format!(
            "Interaction ended with status {other}"
        ))),
    }
}
