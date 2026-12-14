use std::time::Duration;

use tokio::time::Instant;

use super::traits::MessageSink;
use crate::agent::Run;
use crate::base::error::Result;
use crate::session::conversation::RunEventPayload;
use crate::types::AssistantBlock;

pub struct StreamDeliveryConfig {
    /// Minimum chars before sending the first message.
    pub min_initial_chars: usize,
    /// Minimum interval between edits.
    pub throttle: Duration,
    /// Show tool execution progress in the message.
    pub show_tool_progress: bool,
}

impl Default for StreamDeliveryConfig {
    fn default() -> Self {
        Self {
            min_initial_chars: 80,
            throttle: Duration::from_millis(1000),
            show_tool_progress: true,
        }
    }
}

/// Deliver a Run progressively through a MessageSink.
///
/// If the sink supports editing, sends an initial message then edits it
/// as new content arrives. Otherwise, waits for the stream to finish
/// and sends the final text in one shot.
pub async fn deliver(
    sink: &dyn MessageSink,
    chat_id: &str,
    run: &mut Run,
    config: &StreamDeliveryConfig,
) -> Result<String> {
    let caps = sink.capabilities();

    if caps.can_edit {
        deliver_progressive(
            sink,
            chat_id,
            run,
            config,
            caps.max_message_len,
            caps.max_edits_per_message,
        )
        .await
    } else {
        deliver_final(sink, chat_id, run, caps.max_message_len).await
    }
}

struct ProgressiveState<'a> {
    sink: &'a dyn MessageSink,
    chat_id: &'a str,
    max_len: usize,
    max_edits: usize,
    text_buf: String,
    tool_status: String,
    msg_id: Option<String>,
    last_edit: Instant,
    edit_count: usize,
    text_offset: usize,
    last_sent_end: usize,
    continuation: bool,
    /// True while streaming the turn immediately following a mid-run injected
    /// message (e.g. a user steer). When that turn also emits tool calls to
    /// continue unfinished work, sealing its text on `AssistantCompleted`
    /// separates the steer reply from the original task's final answer.
    in_steered_reply: bool,
}

impl<'a> ProgressiveState<'a> {
    fn new(sink: &'a dyn MessageSink, chat_id: &'a str, max_len: usize, max_edits: usize) -> Self {
        Self {
            sink,
            chat_id,
            max_len,
            max_edits,
            text_buf: String::new(),
            tool_status: String::new(),
            msg_id: None,
            last_edit: Instant::now(),
            edit_count: 0,
            text_offset: 0,
            last_sent_end: 0,
            continuation: false,
            in_steered_reply: false,
        }
    }

    async fn flush_or_rollover(&mut self) {
        let Some(id) = self.msg_id.as_deref() else {
            return;
        };
        let visible = &self.text_buf[self.text_offset..];
        let keep = if self.max_edits > 0 && self.edit_count >= self.max_edits.saturating_sub(1) {
            let final_text = truncate_safe(visible, self.max_len);
            let _ = self.sink.edit_text(self.chat_id, id, &final_text).await;
            self.last_sent_end = self.text_buf.len();
            false
        } else {
            let display = compose_display(visible, &self.tool_status, self.max_len);
            match self.sink.edit_text(self.chat_id, id, &display).await {
                Ok(()) => {
                    self.edit_count += 1;
                    self.last_edit = Instant::now();
                    self.last_sent_end = self.text_buf.len();
                    true
                }
                Err(e) => {
                    tracing::warn!(error = %e, "delivery: edit failed");
                    false
                }
            }
        };
        if !keep {
            self.text_offset = self.last_sent_end;
            self.msg_id = None;
            self.continuation = true;
        }
    }

    /// Finalize the current message (removing trailing progress indicators) and
    /// start a fresh message slot for subsequent replies.
    async fn seal_current_message(&mut self) {
        let visible = &self.text_buf[self.text_offset..];
        let final_text = truncate_safe(visible, self.max_len);
        if !final_text.trim().is_empty() {
            match self.msg_id.take() {
                Some(ref id) if self.max_edits == 0 || self.edit_count < self.max_edits => {
                    if let Err(e) = self.sink.edit_text(self.chat_id, id, &final_text).await {
                        tracing::warn!(error = %e, "delivery: seal edit failed, sending new message");
                        let _ = self.sink.send_text(self.chat_id, &final_text).await;
                    }
                }
                _ => {
                    let _ = self.sink.send_text(self.chat_id, &final_text).await;
                }
            }
        } else {
            self.msg_id = None;
        }
        self.text_offset = self.text_buf.len();
        self.last_sent_end = self.text_buf.len();
        self.tool_status.clear();
        self.edit_count = 0;
        self.continuation = false;
    }
}

/// Progressive delivery: send first, then edit in-place.
async fn deliver_progressive(
    sink: &dyn MessageSink,
    chat_id: &str,
    run: &mut Run,
    config: &StreamDeliveryConfig,
    max_len: usize,
    max_edits: usize,
) -> Result<String> {
    let mut state = ProgressiveState::new(sink, chat_id, max_len, max_edits);
    let mut pending_user_steer = false;

    while let Some(event) = run.next().await {
        match &event.payload {
            RunEventPayload::QueuedPromptAdmitted { .. } => {
                pending_user_steer = true;
            }

            RunEventPayload::LlmCallStarted {
                turn,
                attempt: 0,
                injected_count,
                user_injected_count,
                ..
            } if *turn > 1 => {
                let authored_steer = std::mem::take(&mut pending_user_steer)
                    || user_injected_count.unwrap_or(*injected_count) > 0;
                if authored_steer {
                    state.seal_current_message().await;
                    state.in_steered_reply = true;
                }
            }

            RunEventPayload::AssistantCompleted { content, .. } => {
                if state.in_steered_reply {
                    let has_text = content.iter().any(|block| {
                        matches!(block, AssistantBlock::Text { text } if !text.trim().is_empty())
                    });
                    let has_tool_calls = content
                        .iter()
                        .any(|block| matches!(block, AssistantBlock::ToolCall { .. }));
                    if has_text && has_tool_calls {
                        state.seal_current_message().await;
                    }
                    state.in_steered_reply = false;
                }
            }

            RunEventPayload::AssistantDelta {
                content_type,
                delta,
                ..
            } if matches!(
                content_type,
                crate::session::conversation::AssistantContentType::Text
            ) && !delta.is_empty() =>
            {
                state.text_buf.push_str(delta);
                let visible = &state.text_buf[state.text_offset..];
                let threshold = if state.continuation {
                    1
                } else {
                    config.min_initial_chars
                };

                if state.msg_id.is_none() && visible.len() >= threshold {
                    let display = compose_display(visible, &state.tool_status, state.max_len);
                    match state.sink.send_text(state.chat_id, &display).await {
                        Ok(id) => {
                            state.msg_id = Some(id);
                            state.edit_count = 0;
                            state.continuation = false;
                            state.last_edit = Instant::now();
                            state.last_sent_end = state.text_buf.len();
                        }
                        Err(e) => {
                            tracing::warn!(error = %e, "delivery: send initial failed");
                        }
                    }
                } else if state.msg_id.is_some() && state.last_edit.elapsed() >= config.throttle {
                    state.flush_or_rollover().await;
                }
            }

            RunEventPayload::ToolStarted { tool_name, .. }
                if config.show_tool_progress && !is_progress_meta_tool(tool_name) =>
            {
                state.tool_status = format!("\u{1f527} {tool_name}...");
                state.flush_or_rollover().await;
            }

            RunEventPayload::ToolFinished {
                tool_name,
                is_error,
                ..
            } if config.show_tool_progress && !is_progress_meta_tool(tool_name) => {
                let icon = if *is_error { "\u{274c}" } else { "\u{2705}" };
                state.tool_status = format!("{icon} {tool_name}");
                state.flush_or_rollover().await;
            }

            RunEventPayload::ToolProgress { text, .. }
                if config.show_tool_progress && !text.is_empty() =>
            {
                state.tool_status = format!("\u{23f3} {text}");
                state.flush_or_rollover().await;
            }

            _ => {}
        }
    }

    // Final delivery — only the visible portion for the current message
    let visible = &state.text_buf[state.text_offset..];
    let final_text = truncate_safe(visible, state.max_len);
    if final_text.is_empty() {
        return Ok(state.text_buf);
    }

    match state.msg_id {
        Some(ref id) if state.max_edits == 0 || state.edit_count < state.max_edits => {
            if let Err(e) = state.sink.edit_text(state.chat_id, id, &final_text).await {
                tracing::warn!(error = %e, "delivery: final edit failed, sending new message");
                let _ = state.sink.send_text(state.chat_id, &final_text).await;
            }
        }
        _ => {
            let _ = state.sink.send_text(state.chat_id, &final_text).await;
        }
    }

    Ok(state.text_buf)
}

/// Non-edit delivery: send one message per separated reply boundary, and once at EOF.
async fn deliver_final(
    sink: &dyn MessageSink,
    chat_id: &str,
    run: &mut Run,
    max_len: usize,
) -> Result<String> {
    let mut text_buf = String::new();
    let mut text_offset = 0;
    let mut in_steered_reply = false;
    let mut pending_user_steer = false;
    while let Some(event) = run.next().await {
        match &event.payload {
            RunEventPayload::QueuedPromptAdmitted { .. } => {
                pending_user_steer = true;
            }
            RunEventPayload::LlmCallStarted {
                turn,
                attempt: 0,
                injected_count,
                user_injected_count,
                ..
            } if *turn > 1 => {
                let authored_steer = std::mem::take(&mut pending_user_steer)
                    || user_injected_count.unwrap_or(*injected_count) > 0;
                if authored_steer {
                    let prior = &text_buf[text_offset..];
                    if !prior.trim().is_empty() {
                        let _ = sink
                            .send_text(chat_id, &truncate_safe(prior, max_len))
                            .await;
                    }
                    text_offset = text_buf.len();
                    in_steered_reply = true;
                }
            }
            RunEventPayload::AssistantCompleted { content, .. } if in_steered_reply => {
                let has_text = content.iter().any(|block| {
                    matches!(block, AssistantBlock::Text { text } if !text.trim().is_empty())
                });
                let has_tool_calls = content
                    .iter()
                    .any(|block| matches!(block, AssistantBlock::ToolCall { .. }));
                if has_text && has_tool_calls {
                    let reply = &text_buf[text_offset..];
                    if !reply.trim().is_empty() {
                        let _ = sink
                            .send_text(chat_id, &truncate_safe(reply, max_len))
                            .await;
                    }
                    text_offset = text_buf.len();
                }
                in_steered_reply = false;
            }
            RunEventPayload::AssistantDelta {
                content_type,
                delta,
                ..
            } if matches!(
                content_type,
                crate::session::conversation::AssistantContentType::Text
            ) && !delta.is_empty() =>
            {
                text_buf.push_str(delta);
            }
            _ => {}
        }
    }

    let remaining = &text_buf[text_offset..];
    if !remaining.is_empty() {
        let final_text = truncate_safe(remaining, max_len);
        let _ = sink.send_text(chat_id, &final_text).await;
    }

    Ok(text_buf)
}

// ── Helpers ──

fn is_progress_meta_tool(name: &str) -> bool {
    evot_engine::tools::is_update_steps_name(name)
        || name.eq_ignore_ascii_case("update_focus")
        || name.eq_ignore_ascii_case("updatefocus")
}

fn compose_display(text: &str, tool_status: &str, max_len: usize) -> String {
    let reserve = 80;
    let max = max_len.saturating_sub(reserve);
    let mut display = truncate_safe(text, max);
    if !tool_status.is_empty() {
        display.push_str(&format!("\n\n_{tool_status}_"));
    }
    display.push_str(" \u{2026}");
    display
}

fn truncate_safe(text: &str, max_len: usize) -> String {
    if text.len() <= max_len {
        return text.to_string();
    }
    let boundary = text
        .char_indices()
        .take_while(|(i, _)| *i <= max_len)
        .last()
        .map(|(i, _)| i)
        .unwrap_or(0);
    text[..boundary].to_string()
}
