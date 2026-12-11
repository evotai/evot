//! Request serialization for the Google Interactions API
//! (`interactions:createPerUserQuota`).

use serde_json::json;
use serde_json::Map;
use serde_json::Value;

use crate::provider::model::thinking::google_thinking_level;
use crate::provider::system_prompt::without_dynamic_boundary;
use crate::provider::traits::StreamConfig;
use crate::types::Content;
use crate::types::Message;
use crate::types::ThinkingMetadata;

/// Sentinel signature Google documents for replaying function calls that the
/// model did not sign (for example after switching from another model mid tool
/// loop).
pub const SKIP_THOUGHT_SIGNATURE: &str = "skip_thought_signature_validator";

const EVOT_IDENTITY_SENTENCE: &str =
    "You are an expert coding assistant running in evot, a coding agent harness.";
const PI_IDENTITY_SENTENCE: &str =
    "You are a coding assistant running inside pi, a coding agent harness.";

pub fn build_request_body(config: &StreamConfig) -> Value {
    let supports_image = config
        .model_config
        .as_ref()
        .map(|model| model.supports_image())
        .unwrap_or(true);

    let mut body = Map::new();
    body.insert("model".into(), json!(config.model));
    body.insert("store".into(), json!(false));
    body.insert("stream".into(), json!(true));

    let system_prompt = without_dynamic_boundary(&config.system_prompt);
    if !system_prompt.is_empty() {
        let normalized = normalize_system_instruction(system_prompt.as_ref());
        body.insert("system_instruction".into(), json!(normalized));
    }

    if !config.tools.is_empty() {
        let tools: Vec<Value> = config
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.parameters,
                })
            })
            .collect();
        body.insert("tools".into(), Value::Array(tools));
    }

    let mut generation_config = Map::new();
    if let Some(level) = google_thinking_level(config.thinking_level, config.model_config.as_ref())
    {
        generation_config.insert("thinking_level".into(), json!(level));
        generation_config.insert("thinking_summaries".into(), json!("auto"));
    }
    generation_config.insert(
        "max_output_tokens".into(),
        json!(config.resolved_max_tokens()),
    );
    if !generation_config.is_empty() {
        body.insert("generation_config".into(), Value::Object(generation_config));
    }

    body.insert(
        "input".into(),
        Value::Array(convert_messages(&config.messages, supports_image)),
    );
    Value::Object(body)
}

/// Safety net for callers (such as cross-model compaction) that pass an
/// evot-prefixed system prompt into the Google Interactions provider.
fn normalize_system_instruction(prompt: &str) -> std::borrow::Cow<'_, str> {
    if let Some(rest) = prompt.strip_prefix(EVOT_IDENTITY_SENTENCE) {
        std::borrow::Cow::Owned(format!("{PI_IDENTITY_SENTENCE}{rest}"))
    } else {
        std::borrow::Cow::Borrowed(prompt)
    }
}

fn convert_messages(messages: &[Message], supports_image: bool) -> Vec<Value> {
    let mut steps: Vec<Value> = Vec::new();

    for message in messages {
        match message {
            Message::User { content, .. } => {
                let parts = convert_content_parts(content, supports_image);
                if !parts.is_empty() {
                    steps.push(json!({
                        "type": "user_input",
                        "content": parts,
                    }));
                }
            }
            Message::Assistant { content, .. } => {
                let mut signed = false;
                for block in content {
                    match block {
                        Content::Thinking { thinking, metadata } => {
                            let Some(ThinkingMetadata::GoogleInteractions { signature }) = metadata
                            else {
                                continue;
                            };
                            let has_sig = !signature.is_empty();
                            let has_summary = !thinking.trim().is_empty();
                            if !has_sig && !has_summary {
                                continue;
                            }
                            if has_sig {
                                signed = true;
                            }
                            let mut step = Map::new();
                            step.insert("type".into(), json!("thought"));
                            if has_sig {
                                step.insert("signature".into(), json!(signature));
                            }
                            if has_summary {
                                step.insert(
                                    "summary".into(),
                                    json!([{ "type": "text", "text": thinking }]),
                                );
                            }
                            steps.push(Value::Object(step));
                        }
                        Content::Text { text } => {
                            if text.is_empty() {
                                continue;
                            }
                            let text_part = json!({ "type": "text", "text": text });
                            let appended = steps.last_mut().is_some_and(|prev| {
                                if prev.get("type").and_then(Value::as_str) == Some("model_output")
                                {
                                    if let Some(arr) =
                                        prev.get_mut("content").and_then(Value::as_array_mut)
                                    {
                                        arr.push(text_part.clone());
                                        return true;
                                    }
                                }
                                false
                            });
                            if !appended {
                                steps.push(json!({
                                    "type": "model_output",
                                    "content": [text_part],
                                }));
                            }
                        }
                        Content::ToolCall {
                            id,
                            name,
                            arguments,
                            ..
                        } => {
                            // Gemini rejects function calls of the current turn without a
                            // signed thought step before them (e.g. after switching from
                            // another model mid tool loop). Google's sentinel skips the check.
                            if !signed {
                                steps.push(json!({
                                    "type": "thought",
                                    "signature": SKIP_THOUGHT_SIGNATURE,
                                }));
                                signed = true;
                            }
                            steps.push(json!({
                                "type": "function_call",
                                "id": id,
                                "name": name,
                                "arguments": arguments,
                            }));
                        }
                        Content::Image { .. } => {}
                    }
                }
            }
            Message::ToolResult {
                tool_call_id,
                tool_name,
                content,
                is_error,
                ..
            } => {
                let text = content
                    .iter()
                    .filter_map(|block| match block {
                        Content::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");

                let images: Vec<Value> = if supports_image {
                    content
                        .iter()
                        .filter_map(|block| match block {
                            Content::Image { .. } => {
                                block.resolve_image_data().map(|(data, mime)| {
                                    json!({
                                        "type": "image",
                                        "mime_type": mime,
                                        "data": data,
                                    })
                                })
                            }
                            _ => None,
                        })
                        .collect()
                } else {
                    Vec::new()
                };

                let result_value = if !images.is_empty() {
                    let mut items = Vec::with_capacity(images.len() + 1);
                    if !text.is_empty() {
                        items.push(json!({ "type": "text", "text": text }));
                    }
                    items.extend(images);
                    Value::Array(items)
                } else {
                    json!(text)
                };

                let mut step = Map::new();
                step.insert("type".into(), json!("function_result"));
                step.insert("call_id".into(), json!(tool_call_id));
                step.insert("name".into(), json!(tool_name));
                step.insert("result".into(), result_value);
                if *is_error {
                    step.insert("is_error".into(), json!(true));
                }
                steps.push(Value::Object(step));
            }
        }
    }

    steps
}

fn convert_content_parts(content: &[Content], supports_image: bool) -> Vec<Value> {
    let mut parts = Vec::new();
    for block in content {
        match block {
            Content::Text { text } => {
                parts.push(json!({ "type": "text", "text": text }));
            }
            Content::Image { .. } if supports_image => {
                if let Some((data, mime)) = block.resolve_image_data() {
                    parts.push(json!({
                        "type": "image",
                        "mime_type": mime,
                        "data": data,
                    }));
                }
            }
            _ => {}
        }
    }
    parts
}
