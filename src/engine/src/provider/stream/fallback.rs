//! Shared fallback event emitter and Message builder.
//!
//! When a provider receives a complete JSON response instead of an SSE stream,
//! this module provides a uniform way to emit [`StreamEvent`]s and assemble
//! the final [`Message::Assistant`] — avoiding duplicated logic across providers.

use crate::provider::error::ProviderError;
use crate::provider::stream::sink::StreamSink;
use crate::provider::traits::StreamEvent;
use crate::time::now_ms;
use crate::types::*;

/// Builder that accumulates content blocks, emits [`StreamEvent`]s, and
/// finalises into a [`Message::Assistant`].
pub struct FallbackEmitter {
    events: Vec<StreamEvent>,
    content: Vec<Content>,
    usage: Usage,
    stop_reason: StopReason,
}

impl Default for FallbackEmitter {
    fn default() -> Self {
        Self::new()
    }
}

impl FallbackEmitter {
    /// Create a new emitter whose events begin with [`StreamEvent::Start`].
    pub fn new() -> Self {
        Self {
            events: vec![StreamEvent::Start],
            content: Vec::new(),
            usage: Usage::default(),
            stop_reason: StopReason::Stop,
        }
    }

    /// Emit a text content block.
    pub fn emit_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let idx = self.content.len();
        self.content.push(Content::Text {
            text: text.to_string(),
        });
        self.events.push(StreamEvent::TextDelta {
            content_index: idx,
            delta: text.to_string(),
        });
    }

    /// Emit a thinking content block.
    pub fn emit_thinking(&mut self, thinking: &str, metadata: Option<ThinkingMetadata>) {
        if thinking.is_empty() {
            return;
        }
        let idx = self.content.len();
        self.content.push(Content::Thinking {
            thinking: thinking.to_string(),
            metadata,
        });
        self.events.push(StreamEvent::ThinkingDelta {
            content_index: idx,
            delta: thinking.to_string(),
        });
    }

    /// Record a thinking block that has no visible text but carries opaque
    /// provider state (encrypted reasoning) which must be replayed later.
    /// Nothing is streamed to the UI.
    pub fn emit_replay_only_thinking(&mut self, metadata: ThinkingMetadata) {
        if !metadata.has_replay_payload() {
            return;
        }
        self.content.push(Content::Thinking {
            thinking: String::new(),
            metadata: Some(metadata),
        });
    }

    /// Emit a complete tool call content block.
    pub fn emit_tool_call(&mut self, id: &str, name: &str, arguments: serde_json::Value) {
        let idx = self.content.len();
        self.content.push(Content::ToolCall {
            id: id.to_string(),
            name: name.to_string(),
            arguments: arguments.clone(),
            metadata: None,
        });
        self.events.push(StreamEvent::ToolCallStart {
            content_index: idx,
            id: id.to_string(),
            name: name.to_string(),
        });
        self.events.push(StreamEvent::ToolCallEnd {
            content_index: idx,
            id: id.to_string(),
            name: name.to_string(),
            arguments,
        });
    }

    /// Set the token usage for this response.
    pub fn set_usage(&mut self, usage: Usage) {
        self.usage = usage;
    }

    /// Set the stop reason for this response.
    pub fn set_stop_reason(&mut self, reason: StopReason) {
        self.stop_reason = reason;
    }

    /// Finalise: assemble the [`Message::Assistant`], append
    /// [`StreamEvent::Done`], and return the message with every event in order.
    pub fn finalize(mut self, model: &str, provider: &str) -> (Message, Vec<StreamEvent>) {
        let message = Message::Assistant {
            content: std::mem::take(&mut self.content),
            stop_reason: self.stop_reason,
            model: model.to_string(),
            provider: provider.to_string(),
            usage: self.usage,
            timestamp: now_ms(),
            error_message: None,
            response_id: None,
        };
        self.events.push(StreamEvent::Done {
            message: message.clone(),
        });
        (message, self.events)
    }
}

/// Deliver a finished fallback response's events in order, honouring
/// backpressure and cancellation like a streamed response.
pub(crate) async fn send_all(
    tx: &StreamSink,
    events: Vec<StreamEvent>,
) -> Result<(), ProviderError> {
    for event in events {
        tx.send(event).await.map_err(|_| ProviderError::Cancelled)?;
    }
    Ok(())
}
