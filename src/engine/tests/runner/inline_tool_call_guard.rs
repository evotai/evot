use evotengine::types::Content;
use evotengine::types::Message;
use evotengine::types::StopReason;
use evotengine::types::Usage;
use evotengine::InlineToolCallGuard;

fn assistant(content: Vec<Content>, stop_reason: StopReason) -> Message {
    Message::Assistant {
        content,
        usage: Usage::default(),
        stop_reason,
        model: "test-model".into(),
        provider: "test-provider".into(),
        timestamp: 0,
        error_message: None,
        response_id: None,
    }
}

fn text(s: &str) -> Message {
    assistant(vec![Content::Text { text: s.into() }], StopReason::Stop)
}

const PSEUDO: &str = "Now rewrite section 6.\n\n[Historical tool call] \
    {\"id\":\"call_1\",\"name\":\"edit\",\"input\":{\"path\":\"prd.md\"}}";

#[test]
fn text_shaped_like_a_call_record_triggers_nudge() {
    let mut guard = InlineToolCallGuard::new();
    let nudge = guard.check(&text(PSEUDO)).expect("nudge");
    let Some(Message::User {
        content,
        provenance,
        ..
    }) = nudge.as_llm()
    else {
        panic!("nudge must be a runtime user message");
    };
    assert!(provenance.as_ref().is_some_and(|p| p.is_ephemeral_guard()));
    assert!(matches!(&content[0], Content::Text { text } if text.contains("NOT executed")));
}

#[test]
fn normal_replies_do_not_trigger() {
    let mut guard = InlineToolCallGuard::new();
    assert!(guard.check(&text("Done.")).is_none());
    // Mentioning the marker in prose is not a call record.
    assert!(guard
        .check(&text(
            "The `[Historical tool call]` marker labels earlier tool activity."
        ))
        .is_none());
}

#[test]
fn real_tool_calls_and_unfinished_replies_do_not_trigger() {
    let mut guard = InlineToolCallGuard::new();
    let with_call = assistant(
        vec![
            Content::Text {
                text: PSEUDO.into(),
            },
            Content::ToolCall {
                id: "call_2".into(),
                name: "edit".into(),
                arguments: serde_json::json!({}),
                metadata: None,
            },
        ],
        StopReason::ToolUse,
    );
    assert!(guard.check(&with_call).is_none());
    let truncated = assistant(
        vec![Content::Text {
            text: PSEUDO.into(),
        }],
        StopReason::Length,
    );
    assert!(guard.check(&truncated).is_none());
}

#[test]
fn nudges_are_bounded_and_reset_by_a_real_call() {
    let mut guard = InlineToolCallGuard::new();
    let pseudo = text(PSEUDO);
    assert!(guard.check(&pseudo).is_some());
    assert!(guard.check(&pseudo).is_some());
    assert!(guard.check(&pseudo).is_none());
    assert!(guard.exhausted());

    guard.reset();
    assert!(!guard.exhausted());
    assert!(guard.check(&pseudo).is_some());
}
