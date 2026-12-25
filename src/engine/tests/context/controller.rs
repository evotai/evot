//! Tests for the CompactionController.

use std::sync::Arc;

use evotengine::context::compaction::config::CompactionConfig;
use evotengine::context::compaction::controller::CompactionController;
use evotengine::context::compaction::types::AfterResponseAction;
use evotengine::context::compaction::types::CompactionPhase;
use evotengine::context::compaction::types::ModelId;
use evotengine::context::compaction::types::UsageSnapshot;
use evotengine::context::SummarizerContext;
use evotengine::context::SummarizerMode;
use evotengine::types::*;
use tokio_util::sync::CancellationToken;

use super::fixtures::recording_provider::RecordingProvider;
use super::fixtures::recording_provider::Reply;

fn user_msg(text: &str) -> AgentMessage {
    AgentMessage::Llm(Message::User {
        provenance: None,
        content: vec![Content::Text {
            text: text.to_string(),
        }],
        timestamp: 0,
    })
}

fn assistant_msg(text: &str) -> AgentMessage {
    assistant_msg_with_usage(text, 0, 0)
}

fn assistant_msg_with_usage(text: &str, input: u64, output: u64) -> AgentMessage {
    AgentMessage::Llm(Message::Assistant {
        content: vec![Content::Text {
            text: text.to_string(),
        }],
        stop_reason: evotengine::StopReason::Stop,
        model: "test".into(),
        provider: "test".into(),
        usage: Usage {
            input,
            output,
            cache_read: 0,
            cache_write: 0,
            total_tokens: input + output,
            reasoning_output: 0,
        },
        timestamp: 0,
        error_message: None,
        response_id: None,
    })
}

fn big_text(n: usize) -> String {
    "x".repeat(n)
}

fn tool_result_msg(id: &str, text: &str) -> AgentMessage {
    AgentMessage::Llm(Message::ToolResult {
        tool_call_id: id.to_string(),
        tool_name: "read".to_string(),
        content: vec![Content::Text {
            text: text.to_string(),
        }],
        is_error: false,
        timestamp: 0,
        retention: Retention::default(),
    })
}

fn model_id() -> ModelId {
    ModelId {
        provider: "test".into(),
        model: "test".into(),
    }
}

fn config_small() -> CompactionConfig {
    CompactionConfig {
        context_window: 10_000,
        reserve_tokens: 2_000,
        advertised_context_window: None,
        trigger_tokens: None,
        keep_recent_tokens: 1_000,
        summarizer_mode: SummarizerMode::default(),
        summary_max_bytes: 4000,
    }
}

#[tokio::test]
async fn controller_reports_live_local_phase_order() {
    let phases = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = Arc::clone(&phases);
    let observer: evotengine::CompactionObserver = Arc::new(move |update| {
        if update.activity.is_none() {
            if let Ok(mut phases) = observed.lock() {
                phases.push(update.phase);
            }
        }
    });
    let mut ctrl = CompactionController::new(config_small()).with_observer(observer);
    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }

    let result = ctrl
        .compact_on_estimate(
            &mut messages,
            9_000,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(result.stats.is_some());
    let phases = phases.lock().unwrap_or_else(|error| error.into_inner());
    assert_eq!(phases.as_slice(), [
        CompactionPhase::Planning,
        CompactionPhase::Local,
        CompactionPhase::Complete,
    ]);
}

#[tokio::test]
async fn controller_skips_when_below_threshold() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg("hello"), assistant_msg("hi")];

    let usage = UsageSnapshot {
        input: 500,
        cache_read: 0,
        cache_write: 0,
        output: 100,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Stop,
        error_message: None,
    };

    let cancel = CancellationToken::new();
    let response = ctrl
        .after_response(&mut messages, &usage, &model_id(), None, cancel)
        .await;
    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.stats.is_none());
    assert_eq!(messages.len(), 2); // unchanged
}

#[tokio::test]
async fn controller_compacts_on_threshold() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("recent answer"));

    let original_count = messages.len();

    // Usage that exceeds threshold (10_000 - 2_000 = 8_000)
    let usage = UsageSnapshot {
        input: 8_500,
        cache_read: 0,
        cache_write: 0,
        output: 500,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Stop,
        error_message: None,
    };

    let cancel = CancellationToken::new();
    let response = ctrl
        .after_response(&mut messages, &usage, &model_id(), None, cancel)
        .await;
    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.stats.is_some());
    assert!(messages.len() < original_count);
}

#[tokio::test]
async fn controller_keeps_successful_silent_overflow_and_does_not_retry() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("completed answer"));

    let usage = UsageSnapshot {
        input: 10_100,
        cache_read: 0,
        cache_write: 0,
        output: 100,
        total_tokens: 10_200,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Stop,
        error_message: None,
    };

    let response = ctrl
        .after_response(
            &mut messages,
            &usage,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;

    assert_eq!(response.action, AfterResponseAction::Continue);
    assert_eq!(
        response.reason,
        Some(evotengine::context::CompactReason::Overflow)
    );
    assert!(response.stats.is_some());
    assert!(messages.iter().any(|message| matches!(
        message,
        AgentMessage::Llm(Message::Assistant { content, .. })
            if content.iter().any(|block| matches!(block, Content::Text { text } if text == "completed answer"))
    )));
}

#[tokio::test]
async fn controller_retries_on_overflow() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    // This is the error message that will be removed
    messages.push(assistant_msg("error response"));

    let original_count = messages.len();

    let usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    let cancel = CancellationToken::new();
    let response = ctrl
        .after_response(&mut messages, &usage, &model_id(), None, cancel)
        .await;
    assert_eq!(response.action, AfterResponseAction::Retry);
    // Error message should have been popped
    assert!(messages.len() < original_count);
}

#[tokio::test]
async fn overflow_falls_back_to_emergency_when_summarizer_fails() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config.clone());
    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("overflow error"));
    let original_count = messages.len();

    // The summarize request goes to the same provider that just rejected the
    // oversized payload and fails the same way.
    let provider = Arc::new(RecordingProvider::new(vec![
        Reply::error("HTTP 413: request too large"),
        Reply::error("HTTP 413: request too large"),
    ]));
    let captured = provider.captured();
    let ctx = SummarizerContext {
        provider,
        model: "test".into(),
        api_key: "key".into(),
        thinking_level: ThinkingLevel::Off,
        system_prompt: big_text(2_400),
        tools: vec![],
        max_tokens: Some(1024),
        cache_config: CacheConfig::default(),
        prompt_cache_key: None,
        model_config: None,
    };

    let usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: evotengine::time::now_ms() + 60_000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    let planning_messages = messages[..messages.len() - 1].to_vec();
    let overhead = evotengine::context::estimate_tokens(&ctx.system_prompt);
    let expected_plan = evotengine::context::plan_messages(
        &planning_messages,
        config.retained_tail_budget(overhead),
    );
    let expected_evicted = expected_plan.map(|plan| plan.first_kept);

    let response = ctrl
        .after_response(
            &mut messages,
            &usage,
            &model_id(),
            Some(&ctx),
            CancellationToken::new(),
        )
        .await;

    assert_eq!(response.action, AfterResponseAction::Retry);
    assert!(response.stats.is_some());
    assert_eq!(
        response.stats.as_ref().map(|stats| stats.messages_evicted),
        expected_evicted,
        "emergency degradation must preserve the active request overhead budget"
    );
    assert!(!response.overflow_recovery_failed);
    assert!(messages.len() < original_count);
    assert!(
        !captured.lock().is_empty(),
        "the LLM summarizer must be attempted before the emergency fallback"
    );
}

#[tokio::test]
async fn cancelled_summarizer_does_not_fall_back_or_compact() {
    let mut ctrl = CompactionController::new(config_small());
    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("overflow error"));

    let provider = Arc::new(RecordingProvider::new(vec![Reply::Cancel]));
    let captured = provider.captured();
    let ctx = SummarizerContext {
        provider,
        model: "test".into(),
        api_key: "key".into(),
        thinking_level: ThinkingLevel::Off,
        system_prompt: String::new(),
        tools: vec![],
        max_tokens: Some(1024),
        cache_config: CacheConfig::default(),
        prompt_cache_key: None,
        model_config: None,
    };
    let usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: evotengine::time::now_ms() + 60_000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };
    let cancel = CancellationToken::new();

    let response = ctrl
        .after_response(
            &mut messages,
            &usage,
            &model_id(),
            Some(&ctx),
            cancel.clone(),
        )
        .await;

    assert!(cancel.is_cancelled());
    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.stats.is_none());
    assert!(!response.overflow_recovery_failed);
    assert_eq!(
        captured.lock().len(),
        1,
        "must not issue a fallback request"
    );
    assert!(matches!(
        messages.last(),
        Some(AgentMessage::Llm(Message::User { content, .. }))
            if matches!(content.first(), Some(Content::Text { text }) if text == "recent")
    ));
}

#[tokio::test]
async fn overflow_recovery_compacts_unsplittable_tool_result_tail() {
    let mut ctrl = CompactionController::new(config_small());
    let mut messages = vec![
        user_msg("generate the presentation"),
        AgentMessage::Llm(Message::Assistant {
            content: vec![Content::ToolCall {
                id: "call-read".into(),
                name: "read".into(),
                arguments: serde_json::json!({"path": "slides.md"}),
                metadata: None,
            }],
            stop_reason: StopReason::ToolUse,
            model: "test".into(),
            provider: "test".into(),
            usage: Usage::default(),
            timestamp: 0,
            error_message: None,
            response_id: None,
        }),
        tool_result_msg("call-read", &big_text(50_000)),
        assistant_msg("overflow response"),
    ];
    let usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    let response = ctrl
        .after_response(
            &mut messages,
            &usage,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;

    assert_eq!(response.action, AfterResponseAction::Retry);
    assert!(!response.overflow_recovery_failed);
    let stats = match response.stats {
        Some(stats) => stats,
        None => panic!("overflow fallback should compact the oversized active turn"),
    };
    assert_eq!(stats.messages_evicted, 3);
    assert_eq!(messages.len(), 1);
    assert!(matches!(
        messages.first(),
        Some(AgentMessage::Llm(Message::User { .. }))
    ));
}

#[tokio::test]
async fn controller_does_not_retry_when_overflow_cannot_be_compacted() {
    let mut ctrl = CompactionController::new(config_small());
    let mut messages = vec![user_msg("recent"), assistant_msg("overflow")];
    let usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    let response = ctrl
        .after_response(
            &mut messages,
            &usage,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;

    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.stats.is_none());
    assert!(!response.overflow_exhausted);
    assert!(
        response.overflow_recovery_failed,
        "an unrecoverable overflow must be surfaced, not silently dropped"
    );
}

#[tokio::test]
async fn restored_state_suppresses_pre_compaction_overflow() {
    let seeded = evotengine::CompactionState {
        timestamp: 1000,
        generation: 1,
        ..Default::default()
    };
    let mut ctrl = CompactionController::new(config_small()).with_state(seeded);
    let mut messages = vec![user_msg("recent"), assistant_msg("stale overflow")];
    let stale_usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    let response = ctrl
        .after_response(
            &mut messages,
            &stale_usage,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;

    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.stats.is_none());
    assert_eq!(messages.len(), 2);
}

#[tokio::test]
async fn controller_does_not_retry_twice() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("error"));

    let usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    // First overflow triggers retry
    let cancel = CancellationToken::new();
    let response = ctrl
        .after_response(&mut messages, &usage, &model_id(), None, cancel)
        .await;
    assert_eq!(response.action, AfterResponseAction::Retry);

    // Add another error message
    messages.push(assistant_msg("error again"));
    let usage2 = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: 2000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    // Second overflow should NOT retry
    let cancel2 = CancellationToken::new();
    let response2 = ctrl
        .after_response(&mut messages, &usage2, &model_id(), None, cancel2)
        .await;
    assert_eq!(response2.action, AfterResponseAction::Continue);
    assert!(response2.stats.is_none());
}

#[tokio::test]
async fn controller_state_carries_across_compactions_and_seed() {
    use evotengine::context::CompactionState;

    // Seed: as if restored from a persisted session that compacted 3 times.
    let mut seeded = CompactionState {
        generation: 3,
        last_summary: Some("PREVIOUS SUMMARY".into()),
        context_summary_message: Some("RESTORED SUMMARY MESSAGE".into()),
        ..Default::default()
    };
    seeded.file_ops.read.insert("src/seeded.rs".to_string());

    let mut ctrl = CompactionController::new(config_small()).with_state(seeded);

    let mut messages = vec![
        user_msg("RESTORED SUMMARY MESSAGE"),
        user_msg(&big_text(200)),
        assistant_msg(&big_text(200)),
    ];
    // A tool call in the evict zone so file-op accumulation is observable.
    messages.push(AgentMessage::Llm(Message::Assistant {
        content: vec![Content::ToolCall {
            id: "call-read".into(),
            name: "read".into(),
            arguments: serde_json::json!({ "path": "src/evicted.rs" }),
            metadata: None,
        }],
        stop_reason: evotengine::StopReason::Stop,
        model: "test".into(),
        provider: "test".into(),
        usage: Usage::default(),
        timestamp: 0,
        error_message: None,
        response_id: None,
    }));
    messages.push(AgentMessage::Llm(Message::ToolResult {
        tool_call_id: "call-read".into(),
        tool_name: "read".into(),
        content: vec![Content::Text {
            text: "contents".into(),
        }],
        is_error: false,
        timestamp: 0,
        retention: Default::default(),
    }));
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("recent answer"));

    let stats = ctrl
        .force_compact(&mut messages, None, CancellationToken::new())
        .await;
    assert!(stats.is_some());

    let state = ctrl.state();
    // Generation continues from the seed instead of restarting at 1.
    assert_eq!(state.generation, 4);
    // File ops accumulate: seeded entry + the newly evicted read.
    assert!(state.file_ops.read.contains("src/seeded.rs"));
    assert!(state.file_ops.read.contains("src/evicted.rs"));
    // The new summary replaces the seeded one for the next round. The restored
    // summary message is removed before planning, while its semantic content is
    // merged exactly once through `previous_summary`.
    let summary = state.last_summary.as_deref().unwrap_or_default();
    assert_eq!(summary.matches("PREVIOUS SUMMARY").count(), 1);
    assert!(!summary.contains("RESTORED SUMMARY MESSAGE"));
    assert_eq!(
        state.context_summary_message.as_deref(),
        Some(evotengine::context::compact_summary_text(summary).as_str())
    );
    assert!(!messages.iter().any(
        |message| matches!(message, AgentMessage::Llm(Message::User { content, .. })
            if matches!(content.as_slice(), [Content::Text { text }] if text == "RESTORED SUMMARY MESSAGE"))
    ));
}

#[tokio::test]
async fn controller_restores_seeded_summary_when_there_is_no_plan() {
    use evotengine::context::CompactionState;

    let seeded = CompactionState {
        last_summary: Some("previous".into()),
        context_summary_message: Some("summary message".into()),
        ..Default::default()
    };
    let mut ctrl = CompactionController::new(config_small()).with_state(seeded);
    let mut messages = vec![user_msg("summary message"), user_msg("recent")];

    let stats = ctrl
        .force_compact(&mut messages, None, CancellationToken::new())
        .await;

    assert!(stats.is_none());
    assert_eq!(messages.len(), 2);
    assert!(
        matches!(&messages[0], AgentMessage::Llm(Message::User { content, .. })
        if matches!(content.as_slice(), [Content::Text { text }] if text == "summary message"))
    );
}

#[tokio::test]
async fn controller_allows_multiple_stateless_compactions() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("recent answer"));

    let first = ctrl
        .force_compact(&mut messages, None, CancellationToken::new())
        .await;
    assert!(first.is_some());

    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }

    let second = ctrl
        .force_compact(&mut messages, None, CancellationToken::new())
        .await;
    assert!(second.is_some());
}

#[tokio::test]
async fn overflow_exhausted_signals_after_second_overflow() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("error"));

    // The first overflow's compaction records last_compaction_ts = now_ms().
    // The second usage must carry a timestamp after that, otherwise it would
    // be skipped as stale rather than treated as overflow-exhausted.
    let future_ts = evotengine::time::now_ms() + 60_000;
    let overflow_usage = |ts: u64| UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: ts,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };

    // First overflow triggers a compact-and-retry.
    let first = ctrl
        .after_response(
            &mut messages,
            &overflow_usage(future_ts),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(first.action, AfterResponseAction::Retry);
    assert!(!first.overflow_exhausted);

    // Second overflow this turn: recovery is exhausted. Do not retry, and
    // signal the loop to surface a user-visible message.
    messages.push(assistant_msg("error again"));
    let second = ctrl
        .after_response(
            &mut messages,
            &overflow_usage(future_ts + 1),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(second.action, AfterResponseAction::Continue);
    assert!(second.overflow_exhausted);
    assert!(second.stats.is_none());
}

#[tokio::test]
async fn estimate_compaction_does_not_reset_overflow_recovery() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);
    let overflow_usage = UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: evotengine::time::now_ms() + 60_000,
        stop_reason: StopReason::Error,
        error_message: Some("prompt is too long: 50000 tokens > 10000 maximum".into()),
    };
    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(assistant_msg("first overflow"));

    let first = ctrl
        .after_response(
            &mut messages,
            &overflow_usage,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(first.action, AfterResponseAction::Retry);

    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    let _ = ctrl
        .compact_on_estimate(
            &mut messages,
            9_000,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    messages.push(assistant_msg("second overflow"));

    let second = ctrl
        .after_response(
            &mut messages,
            &UsageSnapshot {
                timestamp: overflow_usage.timestamp + 1,
                ..overflow_usage
            },
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(second.action, AfterResponseAction::Continue);
    assert!(second.overflow_exhausted);
}

#[tokio::test]
async fn compact_on_estimate_compacts_when_over_threshold() {
    // Mirrors the post-response fallback for a non-overflow error: no usable
    // usage, so the controller compacts purely on the supplied estimate.
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("recent answer"));
    let original_count = messages.len();

    // Estimate over the 8_000 threshold (window 10_000 - reserve 2_000).
    let response = ctrl
        .compact_on_estimate(
            &mut messages,
            9_000,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;

    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.stats.is_some());
    assert!(!response.overflow_exhausted);
    assert!(messages.len() < original_count);
}

#[tokio::test]
async fn compact_on_estimate_skips_below_threshold() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config);

    let mut messages = vec![user_msg("hello"), assistant_msg("hi")];
    let original_count = messages.len();

    let response = ctrl
        .compact_on_estimate(
            &mut messages,
            1_000,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;

    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.stats.is_none());
    assert_eq!(messages.len(), original_count);
}

#[tokio::test]
async fn threshold_suppression_skips_repeat_until_usage_recovers() {
    // droid-style suppression: a threshold compaction that cannot bring usage
    // back under the limit must not repeat every turn.
    let mut ctrl = CompactionController::new(config_small());
    let big_messages = || {
        let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
        for _ in 0..20 {
            messages.push(user_msg(&big_text(300)));
            messages.push(assistant_msg(&big_text(300)));
        }
        messages.push(user_msg("recent"));
        messages.push(assistant_msg("recent answer"));
        messages
    };
    let over_threshold = |ts: u64| UsageSnapshot {
        input: 9_000,
        cache_read: 0,
        cache_write: 0,
        output: 100,
        total_tokens: 0,
        model: model_id(),
        timestamp: ts,
        stop_reason: StopReason::Stop,
        error_message: None,
    };
    let base_ts = evotengine::time::now_ms() + 60_000;

    // First over-threshold usage compacts and arms the suppression.
    let mut messages = big_messages();
    let first = ctrl
        .after_response(
            &mut messages,
            &over_threshold(base_ts),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(first.stats.is_some());

    // Usage still over the threshold: suppressed, no second compaction.
    let mut messages = big_messages();
    let second = ctrl
        .after_response(
            &mut messages,
            &over_threshold(base_ts + 1),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(second.stats.is_none());
    assert!(
        second.reason.is_none(),
        "suppressed threshold must be a skip"
    );

    // Usage recovered below the threshold: suppression clears...
    let recovered = UsageSnapshot {
        input: 500,
        output: 100,
        timestamp: base_ts + 2,
        ..over_threshold(0)
    };
    let mut small = vec![user_msg("hello"), assistant_msg("hi")];
    let third = ctrl
        .after_response(
            &mut small,
            &recovered,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(third.stats.is_none());

    // ...so the next over-threshold usage compacts again.
    let mut messages = big_messages();
    let fourth = ctrl
        .after_response(
            &mut messages,
            &over_threshold(base_ts + 3),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(fourth.stats.is_some());
}

#[tokio::test]
async fn threshold_suppression_is_scoped_to_the_model() {
    let mut ctrl = CompactionController::new(config_small());
    let big_messages = || {
        let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
        for _ in 0..20 {
            messages.push(user_msg(&big_text(300)));
            messages.push(assistant_msg(&big_text(300)));
        }
        messages
    };
    let base_ts = evotengine::time::now_ms() + 60_000;

    let mut messages = big_messages();
    let first = ctrl
        .compact_on_estimate(
            &mut messages,
            9_000,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(first.stats.is_some());

    // Same model, still over: suppressed.
    let mut messages = big_messages();
    let second = ctrl
        .compact_on_estimate(
            &mut messages,
            9_000,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(second.stats.is_none());

    // A different model has its own boundary: not suppressed.
    let other = ModelId {
        provider: "test".into(),
        model: "other".into(),
    };
    let mut messages = big_messages();
    let third = ctrl
        .compact_on_estimate(&mut messages, 9_000, &other, None, CancellationToken::new())
        .await;
    assert!(third.stats.is_some(), "suppression must be per-model");
    let _ = base_ts;
}

fn tool_call_msg(id: &str) -> AgentMessage {
    AgentMessage::Llm(Message::Assistant {
        content: vec![Content::ToolCall {
            id: id.to_string(),
            name: "read".to_string(),
            arguments: serde_json::json!({"path": "big.log"}),
            metadata: None,
        }],
        stop_reason: evotengine::StopReason::ToolUse,
        model: "test".into(),
        provider: "test".into(),
        usage: Usage::default(),
        timestamp: 0,
        error_message: None,
        response_id: None,
    })
}

/// A provider rejection is authoritative even when the local estimate fits.
#[tokio::test]
async fn overflow_summarizes_even_when_local_estimate_fits() {
    for summarizer_fails in [false, true] {
        let config = config_small();
        let mut ctrl = CompactionController::new(config.clone());
        let mut messages = vec![
            user_msg(&big_text(8_000)),
            tool_call_msg("c1"),
            tool_result_msg("c1", &big_text(12_000)),
        ];
        for _ in 0..6 {
            messages.push(assistant_msg("done"));
        }
        messages.push(user_msg("continue the task"));
        assert!(evotengine::context::total_tokens(&messages) < config.trigger_threshold());
        messages.push(assistant_msg("overflow error"));

        let replies = if summarizer_fails {
            vec![Reply::error("HTTP 413: request too large"); 2]
        } else {
            vec![Reply::text("Preserve the task and continue investigating."); 2]
        };
        let provider = Arc::new(RecordingProvider::new(replies));
        let captured = provider.captured();
        let ctx = SummarizerContext {
            provider,
            model: "test".into(),
            api_key: "key".into(),
            thinking_level: ThinkingLevel::Off,
            system_prompt: String::new(),
            tools: vec![],
            max_tokens: Some(1024),
            cache_config: CacheConfig::default(),
            prompt_cache_key: None,
            model_config: None,
        };
        let usage = UsageSnapshot {
            input: 0,
            cache_read: 0,
            cache_write: 0,
            output: 0,
            total_tokens: 0,
            model: model_id(),
            timestamp: evotengine::time::now_ms() + 60_000,
            stop_reason: StopReason::Error,
            error_message: Some("HTTP 413: request too large".into()),
        };
        let response = ctrl
            .after_response(
                &mut messages,
                &usage,
                &model_id(),
                Some(&ctx),
                CancellationToken::new(),
            )
            .await;

        assert_eq!(response.action, AfterResponseAction::Retry);
        assert!(!response.overflow_recovery_failed);
        let stats = match response.stats {
            Some(stats) => stats,
            None => panic!("overflow recovery must compact before retrying"),
        };
        assert!(stats.summary.is_some(), "overflow requires a real summary");
        assert!(matches!(
            stats.method,
            Some(
                evotengine::CompactionMethod::Local
                    | evotengine::CompactionMethod::RemoteFailedLocal
            )
        ));
        assert!(stats.after_tokens < stats.before_tokens);
        assert!(!captured.lock().is_empty(), "attempt the LLM summary first");
        assert!(messages.iter().any(|message| matches!(
            message,
            AgentMessage::Llm(Message::User { content, .. })
                if content.iter().any(|block| matches!(block, Content::Text { text } if text == "continue the task"))
        )), "retain the active task for the automatic retry");
    }
}

/// Below the summary threshold, context stays unchanged and no side model is called.
#[tokio::test]
async fn below_summary_threshold_leaves_history_unchanged() {
    let config = config_small();
    let mut ctrl = CompactionController::new(config.clone());
    let mut messages = vec![
        user_msg("read the log"),
        tool_call_msg("c1"),
        tool_result_msg("c1", &big_text(3_000)),
        assistant_msg("done"),
    ];
    let original = messages.clone();
    let usage = UsageSnapshot {
        input: config.trigger_threshold() - 100,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Stop,
        error_message: None,
    };
    let response = ctrl
        .after_response(
            &mut messages,
            &usage,
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert!(response.stats.is_none());
    assert_eq!(messages, original);
}

fn refusal_usage(ts: u64) -> UsageSnapshot {
    UsageSnapshot {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        total_tokens: 0,
        model: model_id(),
        timestamp: ts,
        stop_reason: StopReason::Error,
        error_message: Some(evotengine::provider::error::refusal_message("refusal")),
    }
}

#[tokio::test]
async fn refusal_compacts_and_retries_then_exhausts() {
    let mut ctrl = CompactionController::new(config_small());
    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    messages.push(user_msg("recent"));
    messages.push(assistant_msg("refused"));
    let original = messages.len();
    let future_ts = evotengine::time::now_ms() + 60_000;

    let first = ctrl
        .after_response(
            &mut messages,
            &refusal_usage(future_ts),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(first.action, AfterResponseAction::Retry);
    assert_eq!(
        first.reason,
        Some(evotengine::context::CompactReason::Refusal)
    );
    assert!(first.stats.is_some());
    assert!(messages.len() < original);
    // The refused response must not be resent.
    assert!(messages.iter().all(|message| !matches!(
        message,
        AgentMessage::Llm(Message::Assistant { content, .. })
            if content.iter().any(|block| matches!(block, Content::Text { text } if text == "refused"))
    )));

    messages.push(assistant_msg("refused again"));
    let second = ctrl
        .after_response(
            &mut messages,
            &refusal_usage(future_ts + 1),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(second.action, AfterResponseAction::Continue);
    assert!(second.overflow_exhausted);
    assert_eq!(
        second.reason,
        Some(evotengine::context::CompactReason::Refusal)
    );
}

// Exercise both the LLM summary and refusal -> deterministic fallback paths.
// Evicted thinking must not enter a summary; retained thinking must not become
// text when resuming with Carbon or switching the compacted session to Fable.
#[tokio::test]
async fn compacted_carbon_history_switches_models_without_replaying_thinking(
) -> Result<(), Box<dyn std::error::Error>> {
    use evotengine::context::transform_messages_for_model;
    use evotengine::provider::anthropic::request::build_request_body;
    use evotengine::provider::ApiProtocol;

    use super::fixtures::stream_config::StreamConfigBuilder;

    let private = "PRIVATE_CARBON_THOUGHT";
    let signature = "opaque-carbon-replay-signature";
    let carbon = |content| {
        AgentMessage::Llm(Message::Assistant {
            content,
            stop_reason: StopReason::ToolUse,
            model: "gemini-4-carbon".into(),
            provider: "anthropic".into(),
            usage: Usage::default(),
            timestamp: 0,
            error_message: None,
            response_id: None,
        })
    };
    for summarizer_refuses in [false, true] {
        let mut messages = Vec::new();
        for _ in 0..20 {
            messages.push(user_msg(&big_text(300)));
            messages.push(carbon(vec![
                Content::Thinking {
                    thinking: private.repeat(40),
                    metadata: None,
                },
                Content::Thinking {
                    thinking: format!("{private} signed"),
                    metadata: Some(ThinkingMetadata::Anthropic {
                        signature: signature.into(),
                    }),
                },
                Content::Text {
                    text: big_text(300),
                },
            ]));
        }
        messages.extend([
            user_msg("inspect the file and continue"),
            carbon(vec![
                Content::Thinking {
                    thinking: private.into(),
                    metadata: None,
                },
                Content::Text {
                    text: "Reading the file now.".into(),
                },
                Content::Thinking {
                    thinking: String::new(),
                    metadata: Some(ThinkingMetadata::Anthropic {
                        signature: signature.into(),
                    }),
                },
                Content::ToolCall {
                    id: "recent_read".into(),
                    name: "read".into(),
                    arguments: serde_json::json!({"path": "big.log"}),
                    metadata: None,
                },
            ]),
            tool_result_msg(
                "recent_read",
                "The file contains the literal heading Thinking Process:",
            ),
            assistant_msg("refused"),
        ]);
        let reply = if summarizer_refuses {
            Reply::error(evotengine::provider::error::refusal_message("refusal"))
        } else {
            Reply::text("Keep investigating the file. Earlier checks are complete.")
        };
        // Both the evicted history and the split-turn prefix are summarized.
        let provider = Arc::new(RecordingProvider::new(vec![reply; 2]));
        let captured = provider.captured();
        let ctx = SummarizerContext {
            provider,
            model: "gemini-4-carbon".into(),
            api_key: "key".into(),
            thinking_level: ThinkingLevel::Off,
            system_prompt: String::new(),
            tools: vec![],
            max_tokens: Some(1024),
            cache_config: CacheConfig::default(),
            prompt_cache_key: None,
            model_config: None,
        };
        let mut ctrl = CompactionController::new(config_small());
        let response = ctrl
            .after_response(
                &mut messages,
                &refusal_usage(evotengine::time::now_ms() + 60_000),
                &model_id(),
                Some(&ctx),
                CancellationToken::new(),
            )
            .await;
        assert_eq!(response.action, AfterResponseAction::Retry);
        let Some(stats) = response.stats else {
            panic!("expected compaction")
        };
        let Some(summary) = stats.summary else {
            panic!("expected summary")
        };
        assert!(!summary.contains(private));
        assert!(!summary.contains(signature));
        assert!(!summary.contains("[Assistant thinking]"));
        assert_eq!(
            captured.lock().len(),
            if summarizer_refuses { 1 } else { 2 }
        );
        for request in captured.lock().iter() {
            let prompt = serde_json::to_string(&request.messages)?;
            assert!(!prompt.contains(private));
            assert!(!prompt.contains(signature));
            assert!(!prompt.contains("[Assistant thinking]"));
        }
        // Confirm this test really retains the signed tool turn, rather than
        // passing just because compaction evicted every assistant message.
        assert!(messages.iter().any(|message| matches!(message,
            AgentMessage::Llm(Message::Assistant { content, .. })
                if content.iter().any(|block| matches!(block, Content::Thinking { thinking, .. } if thinking == private))
        )));
        let restored: Vec<AgentMessage> = serde_json::from_slice(&serde_json::to_vec(&messages)?)?;
        let history: Vec<Message> = restored
            .into_iter()
            .filter_map(|message| match message {
                AgentMessage::Llm(message) => Some(message),
                AgentMessage::Extension(_) => None,
            })
            .collect();
        let continued = transform_messages_for_model(
            history,
            "anthropic",
            "gemini-4-carbon",
            ApiProtocol::AnthropicMessages,
        );
        for model in ["gemini-4-carbon", "claude-fable-5.2"] {
            let transformed = transform_messages_for_model(
                continued.clone(),
                "anthropic",
                model,
                ApiProtocol::AnthropicMessages,
            );
            let body = build_request_body(
                &StreamConfigBuilder::anthropic()
                    .model(model)
                    .messages(transformed)
                    .cache_disabled()
                    .build(),
                false,
            );
            let wire = body.to_string();
            if model == "claude-fable-5.2" {
                assert!(!wire.contains(private));
            }
            assert_eq!(wire.contains(signature), model == "gemini-4-carbon");
            assert!(wire.contains("Reading the file now."));
            assert!(wire.contains("The file contains the literal heading Thinking Process:"));
            let Some(wire_messages) = body["messages"].as_array() else {
                panic!("expected messages")
            };
            // Carbon may still replay signed thoughts, but no thought may be
            // promoted to a visible text block on either model.
            assert!(wire_messages
                .iter()
                .flat_map(|m| m["content"].as_array().into_iter().flatten())
                .filter_map(|block| block.get("text").and_then(|text| text.as_str()))
                .all(|text| !text.contains(private)));
            let calls = wire_messages
                .iter()
                .flat_map(|m| m["content"].as_array().into_iter().flatten())
                .filter(|block| block["type"] == "tool_use" && block["id"] == "recent_read")
                .count();
            let results = wire_messages
                .iter()
                .flat_map(|m| m["content"].as_array().into_iter().flatten())
                .filter(|block| {
                    block["type"] == "tool_result" && block["tool_use_id"] == "recent_read"
                })
                .count();
            assert_eq!((calls, results), (1, 1));
        }
    }
    Ok(())
}

#[tokio::test]
async fn refusal_on_single_tool_turn_summarizes_the_whole_turn() {
    let mut ctrl = CompactionController::new(config_small());
    let mut messages = vec![
        user_msg("inspect the project"),
        AgentMessage::Llm(Message::Assistant {
            content: vec![Content::ToolCall {
                id: "call_1".into(),
                name: "bash".into(),
                arguments: serde_json::json!({"command": "ls"}),
                metadata: None,
            }],
            stop_reason: StopReason::ToolUse,
            model: "test".into(),
            provider: "test".into(),
            usage: Usage::default(),
            timestamp: 0,
            error_message: None,
            response_id: None,
        }),
        AgentMessage::Llm(Message::ToolResult {
            tool_call_id: "call_1".into(),
            tool_name: "bash".into(),
            content: vec![Content::Text {
                text: "refused output".into(),
            }],
            is_error: false,
            timestamp: 0,
            retention: Default::default(),
        }),
        assistant_msg("refused"),
    ];

    let response = ctrl
        .after_response(
            &mut messages,
            &refusal_usage(evotengine::time::now_ms() + 60_000),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(response.action, AfterResponseAction::Retry);
    assert!(messages
        .iter()
        .all(|message| !matches!(message, AgentMessage::Llm(Message::ToolResult { .. }))));
}

#[tokio::test]
async fn refusal_after_compaction_with_trailing_user_and_steer_evicts_prior_turns() {
    let mut ctrl = CompactionController::new(config_small());
    // Seed a prior compaction summary so the retained tail fits comfortably
    // inside `retained_tail_budget`, mirroring a refusal right after threshold
    // compaction when the latest message is a user steer + ephemeral guard.
    let mut initial = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..10 {
        initial.push(user_msg(&big_text(300)));
        initial.push(assistant_msg(&big_text(300)));
    }
    assert!(ctrl
        .force_compact(&mut initial, None, CancellationToken::new())
        .await
        .is_some());
    let summary_msg = initial[0].clone();

    let steer_notice = AgentMessage::Llm(Message::User {
        content: vec![Content::Text {
            text: "<SYSTEM_MESSAGE>steer notice</SYSTEM_MESSAGE>".into(),
        }],
        timestamp: 0,
        provenance: Some(evotengine::InputProvenance::runtime(
            1,
            "steer_notice",
            None,
        )),
    });
    let mut messages = vec![
        summary_msg,
        user_msg("earlier request with refused web results"),
        AgentMessage::Llm(Message::Assistant {
            content: vec![Content::ToolCall {
                id: "call_web".into(),
                name: "web_fetch".into(),
                arguments: serde_json::json!({"url": "https://example.test"}),
                metadata: None,
            }],
            stop_reason: StopReason::ToolUse,
            model: "test".into(),
            provider: "test".into(),
            usage: Usage::default(),
            timestamp: 0,
            error_message: None,
            response_id: None,
        }),
        tool_result_msg("call_web", "fetched page that triggers refusal"),
        user_msg("follow-up hint"),
        steer_notice,
        assistant_msg("refused"),
    ];

    let response = ctrl
        .after_response(
            &mut messages,
            &refusal_usage(evotengine::time::now_ms() + 60_000),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(response.action, AfterResponseAction::Retry);
    assert!(!response.overflow_recovery_failed);
    assert!(response.stats.is_some());
    // Tool results and earlier turns were evicted; summary + latest user + steer notice stay.
    assert!(messages
        .iter()
        .all(|message| !matches!(message, AgentMessage::Llm(Message::ToolResult { .. }))));
    assert_eq!(messages.len(), 3);
    let kept_user_text: Vec<&str> = messages
        .iter()
        .filter_map(|message| match message {
            AgentMessage::Llm(Message::User { content, .. }) => content.iter().find_map(|c| {
                if let Content::Text { text } = c {
                    Some(text.as_str())
                } else {
                    None
                }
            }),
            _ => None,
        })
        .collect();
    assert!(kept_user_text.contains(&"follow-up hint"));
    assert!(kept_user_text.contains(&"<SYSTEM_MESSAGE>steer notice</SYSTEM_MESSAGE>"));
}

#[tokio::test]
async fn refusal_on_sole_user_message_reports_recovery_failed() {
    let mut ctrl = CompactionController::new(config_small());
    let mut messages = vec![user_msg("sole prompt"), assistant_msg("refused")];

    let response = ctrl
        .after_response(
            &mut messages,
            &refusal_usage(evotengine::time::now_ms() + 60_000),
            &model_id(),
            None,
            CancellationToken::new(),
        )
        .await;
    assert_eq!(response.action, AfterResponseAction::Continue);
    assert!(response.overflow_recovery_failed);
    assert!(response.stats.is_none());
}

#[tokio::test]
async fn run_end_summarizes_above_post_turn_threshold_but_mid_run_waits() {
    use evotengine::context::compaction::summary::SummaryContexts;
    use evotengine::context::compaction::Checkpoint;

    // Thresholds must differ for the comparison: 90k mid-run vs 80k run-end.
    let config = CompactionConfig {
        context_window: 100_000,
        reserve_tokens: 10_000,
        ..config_small()
    };
    assert_eq!(config.trigger_threshold(), 90_000);
    assert_eq!(config.post_turn_trigger_threshold(), 80_000);

    let mut messages = vec![user_msg(&big_text(200)), assistant_msg(&big_text(200))];
    for _ in 0..20 {
        messages.push(user_msg(&big_text(300)));
        messages.push(assistant_msg(&big_text(300)));
    }
    let usage = UsageSnapshot {
        input: 85_000,
        cache_read: 0,
        cache_write: 0,
        output: 100,
        total_tokens: 0,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Stop,
        error_message: None,
    };

    let mut ctrl = CompactionController::new(config.clone());
    let mid_run = ctrl
        .after_response_with_contexts(
            &mut messages.clone(),
            &usage,
            &model_id(),
            SummaryContexts::same(None),
            Checkpoint::MidRun,
            CancellationToken::new(),
        )
        .await;
    assert!(mid_run.stats.is_none(), "85k is below the 90k mid-run line");

    let mut ctrl = CompactionController::new(config);
    let run_end = ctrl
        .after_response_with_contexts(
            &mut messages,
            &usage,
            &model_id(),
            SummaryContexts::same(None),
            Checkpoint::RunEnd,
            CancellationToken::new(),
        )
        .await;
    // Without an LLM context the required summary aborts, but the decision to
    // summarize at run end is what this test pins.
    assert_eq!(
        run_end.reason,
        Some(evotengine::context::CompactReason::Threshold)
    );
}

#[tokio::test]
async fn auxiliary_snapshot_is_appended_without_polluting_last_summary_and_survives_chained_compaction(
) -> Result<(), Box<dyn std::error::Error>> {
    let provider = Arc::new(RecordingProvider::new(vec![
        Reply::text("Summary pass 1"),
        Reply::text("Summary pass 2"),
    ]));
    let sctx = SummarizerContext {
        provider,
        model: "test".into(),
        api_key: String::new(),
        thinking_level: ThinkingLevel::Off,
        system_prompt: String::new(),
        tools: Vec::new(),
        max_tokens: None,
        cache_config: CacheConfig::default(),
        prompt_cache_key: None,
        model_config: None,
    };
    let running_label = Arc::new(parking_lot::Mutex::new(Some(
        "# Running Background Tasks\n\n- {\"task_id\":\"t2\",\"status\":\"running\"}".to_string(),
    )));
    let running_ref = Arc::clone(&running_label);
    let aux: evotengine::context::AuxiliarySnapshotFn = Arc::new(move |msgs| {
        evotengine::context::combine_auxiliary_sections([
            running_ref.lock().clone(),
            evotengine::tools::format_active_steps_snapshot(msgs),
        ])
    });

    let mut ctrl = CompactionController::new(config_small()).with_auxiliary_snapshot(aux);
    let mut messages = vec![
        user_msg(&big_text(200)),
        AgentMessage::Llm(Message::Assistant {
            content: vec![Content::ToolCall {
                id: "call_steps_1".into(),
                name: "update_steps".into(),
                arguments: serde_json::json!({
                    "steps": [
                        { "title": "1. Inspect code", "status": "done" },
                        { "title": "2. Run benchmarks", "status": "in_progress" },
                        { "title": "3. Verify checks", "status": "pending" },
                    ]
                }),
                metadata: None,
            }],
            stop_reason: evotengine::StopReason::ToolUse,
            model: "test".into(),
            provider: "test".into(),
            usage: Usage::default(),
            timestamp: 0,
            error_message: None,
            response_id: None,
        }),
        AgentMessage::Llm(Message::ToolResult {
            tool_call_id: "call_steps_1".into(),
            tool_name: "update_steps".into(),
            content: vec![Content::Text { text: "OK".into() }],
            is_error: false,
            timestamp: 0,
            retention: Retention::Normal,
        }),
    ];
    for _ in 0..20 {
        messages.push(AgentMessage::Llm(Message::runtime_user(
            big_text(300),
            "task_notification",
            None,
        )));
        messages.push(assistant_msg(&big_text(300)));
    }
    let usage = UsageSnapshot {
        input: 9_000,
        output: 200,
        cache_read: 0,
        cache_write: 0,
        total_tokens: 9_200,
        model: model_id(),
        timestamp: 1000,
        stop_reason: StopReason::Stop,
        error_message: None,
    };

    let first = ctrl
        .after_response_with_contexts(
            &mut messages,
            &usage,
            &model_id(),
            evotengine::context::SummaryContexts::same(Some(&sctx)),
            evotengine::context::compaction::Checkpoint::MidRun,
            CancellationToken::new(),
        )
        .await;
    let first_summary = first.stats.and_then(|s| s.summary).ok_or("compacted")?;
    assert!(first_summary.contains("Summary pass 1"), "{first_summary}");
    assert!(
        first_summary.contains("# Running Background Tasks"),
        "{first_summary}"
    );
    assert!(
        first_summary.contains("\"task_id\":\"t2\""),
        "{first_summary}"
    );
    assert!(first_summary.contains("# Active Steps"), "{first_summary}");
    assert!(
        first_summary.contains("- [in_progress] Run benchmarks"),
        "{first_summary}"
    );
    // Cross-compaction `last_summary` remains plain so stale running tasks are not chained.
    assert_eq!(ctrl.state().last_summary.as_deref(), Some("Summary pass 1"));

    // Simulate a normal post-compaction low-usage response to re-arm threshold
    // compaction, and mark T2 finished before a second compaction with no newer
    // `update_steps` call.
    *running_label.lock() = None;
    let recovered_usage = UsageSnapshot {
        input: 2_000,
        output: 100,
        total_tokens: 2_100,
        timestamp: ctrl.state().timestamp + 500,
        ..usage.clone()
    };
    let _ = ctrl
        .after_response_with_contexts(
            &mut messages,
            &recovered_usage,
            &model_id(),
            evotengine::context::SummaryContexts::same(Some(&sctx)),
            evotengine::context::compaction::Checkpoint::MidRun,
            CancellationToken::new(),
        )
        .await;
    for _ in 0..20 {
        messages.push(AgentMessage::Llm(Message::runtime_user(
            big_text(300),
            "task_notification",
            None,
        )));
        messages.push(assistant_msg(&big_text(300)));
    }
    let second_usage = UsageSnapshot {
        timestamp: ctrl.state().timestamp + 1000,
        ..usage
    };
    let second = ctrl
        .after_response_with_contexts(
            &mut messages,
            &second_usage,
            &model_id(),
            evotengine::context::SummaryContexts::same(Some(&sctx)),
            evotengine::context::compaction::Checkpoint::MidRun,
            CancellationToken::new(),
        )
        .await;
    let second_summary = second.stats.and_then(|s| s.summary).ok_or("re-compacted")?;
    assert!(
        !second_summary.contains("# Running Background Tasks"),
        "finished task snapshot must not linger on second compaction: {second_summary}"
    );
    assert!(
        second_summary.contains("- [in_progress] Run benchmarks"),
        "active steps must carry forward across chained compaction: {second_summary}"
    );
    Ok(())
}
