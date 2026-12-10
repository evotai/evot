//! Steering behavior: user messages injected mid-run and their accounting
//! in `LlmCallStart`.

use evotengine::agent::QueueMode;
use evotengine::provider::mock::*;
use evotengine::types::AgentContext;
use evotengine::*;

use super::common::ProgressTool;
use crate::fixtures::agent_harness::event_channel;
use crate::fixtures::agent_harness::make_config;
use crate::fixtures::agent_harness::TestHarness;

#[tokio::test]
async fn follow_ups_wait_for_all_tools_and_enter_context_one_at_a_time() {
    use std::sync::Arc;
    let tool = || {
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "progress_tool".into(),
            arguments: serde_json::json!({}),
        }])
    };
    let mut config = make_config(MockProvider::new(vec![
        tool(),
        tool(),
        MockResponse::Text("A complete".into()),
        MockResponse::Text("B complete".into()),
        MockResponse::Text("C complete".into()),
    ]));
    let queue = PromptQueue::new();
    queue.enqueue(AgentMessage::Llm(Message::user("queue-B")));
    queue.enqueue(AgentMessage::Llm(Message::user("queue-C")));
    config.get_follow_up_messages = Some(Box::new(move || {
        queue.drain_messages(QueueMode::OneAtATime)
    }));
    let requests = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let recorded = requests.clone();
    config.before_turn = Some(Arc::new(move |messages, _| {
        recorded.lock().push(
            messages
                .iter()
                .filter_map(|message| match message {
                    AgentMessage::Llm(Message::User { content, .. }) => Some(
                        content
                            .iter()
                            .filter_map(|part| match part {
                                Content::Text { text } => Some(text.as_str()),
                                _ => None,
                            })
                            .collect::<Vec<_>>()
                            .join("\n"),
                    ),
                    _ => None,
                })
                .collect::<Vec<_>>(),
        );
        true
    }));
    let mut context = AgentContext {
        system_prompt: "fixture".into(),
        messages: Vec::new(),
        tools: vec![Box::new(ProgressTool)],
        cwd: std::path::PathBuf::new(),
        path_guard: Arc::new(PathGuard::open()),
        prompt_cache_key: None,
    };
    let (tx, _rx) = event_channel();
    agent_loop(
        vec![AgentMessage::Llm(Message::user("queue-A"))],
        &mut context,
        &config,
        tx,
        tokio_util::sync::CancellationToken::new(),
    )
    .await;
    assert_eq!(*requests.lock(), vec![
        vec!["queue-A"],
        vec!["queue-A"],
        vec!["queue-A"],
        vec!["queue-A", "queue-B"],
        vec!["queue-A", "queue-B", "queue-C"],
    ]);
}

// ---------------------------------------------------------------------------
// Steering tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_steering_messages_injected_into_context() {
    let output = TestHarness::new()
        .responses(vec![MockResponse::Text("I see your steering.".into())])
        .steering(vec![AgentMessage::Llm(Message::user("change direction"))])
        .run("Hi")
        .await;

    output.assert_completed();

    // Context should contain: steering msg + user prompt + assistant response
    let user_msgs: Vec<_> = output
        .context_messages
        .iter()
        .filter(|m| m.role() == "user")
        .collect();
    assert_eq!(
        user_msgs.len(),
        2,
        "Expected steering + prompt user messages"
    );
}

#[tokio::test]
async fn test_steering_count_reported_in_llm_call_start() {
    let output = TestHarness::new()
        .responses(vec![MockResponse::Text("Got it.".into())])
        .steering(vec![
            AgentMessage::Llm(Message::user("steer 1")),
            AgentMessage::Llm(Message::user("steer 2")),
        ])
        .run("Hi")
        .await;

    output.assert_completed();

    let counts = output.injected_counts();
    assert!(!counts.is_empty(), "Expected at least one LlmCallStart");
    assert_eq!(counts[0], 2, "Expected 2 injected messages");
}

#[tokio::test]
async fn test_no_steering_reports_zero() {
    let output = TestHarness::new()
        .responses(vec![MockResponse::Text("Hello.".into())])
        .run("Hi")
        .await;

    output.assert_completed();

    let counts = output.injected_counts();
    assert!(!counts.is_empty());
    assert_eq!(counts[0], 0, "Expected 0 injected messages");
}

// ---------------------------------------------------------------------------
// Mid-run steering framing
// ---------------------------------------------------------------------------

/// Queues one steering message the first time it runs, as a user typing
/// during that tool call would.
struct SteerOnceTool {
    queue: std::sync::Arc<parking_lot::Mutex<Vec<AgentMessage>>>,
    fired: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl AgentTool for SteerOnceTool {
    fn name(&self) -> &str {
        "steer_once"
    }
    fn label(&self) -> &str {
        "steer_once"
    }
    fn description(&self) -> &str {
        "Queues a steering message while executing"
    }
    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({})
    }
    async fn execute(
        &self,
        _params: serde_json::Value,
        _ctx: ToolContext,
    ) -> Result<ToolResult, ToolError> {
        if !self.fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
            self.queue
                .lock()
                .push(AgentMessage::Llm(Message::user("also add a test")));
        }
        Ok(ToolResult {
            content: vec![Content::Text { text: "ok".into() }],
            details: serde_json::Value::Null,
            retention: Retention::Normal,
        })
    }
}

async fn run_with_mid_run_steer(
    responses: Vec<MockResponse>,
    strategy: ToolExecutionStrategy,
) -> Vec<AgentMessage> {
    use std::sync::Arc;
    let queue: Arc<parking_lot::Mutex<Vec<AgentMessage>>> = Arc::default();
    let mut config = make_config(MockProvider::new(responses));
    config.tool_execution = strategy;
    config.get_steering_messages = {
        let queue = queue.clone();
        Some(Box::new(move || queue.lock().drain(..).collect()))
    };
    let mut context = AgentContext {
        system_prompt: "fixture".into(),
        messages: Vec::new(),
        tools: vec![Box::new(SteerOnceTool {
            queue,
            fired: Default::default(),
        })],
        cwd: std::path::PathBuf::new(),
        path_guard: Arc::new(PathGuard::open()),
        prompt_cache_key: None,
    };
    let (tx, _rx) = event_channel();
    agent_loop(
        vec![AgentMessage::Llm(Message::user("refactor the module"))],
        &mut context,
        &config,
        tx,
        tokio_util::sync::CancellationToken::new(),
    )
    .await
}

fn steer_call() -> MockToolCall {
    MockToolCall {
        name: "steer_once".into(),
        arguments: serde_json::json!({}),
    }
}

fn steer_notices(messages: &[AgentMessage]) -> Vec<String> {
    messages
        .iter()
        .filter(|message| runtime_kind(message) == Some("steer_notice"))
        .filter_map(user_text)
        .map(str::to_string)
        .collect()
}

/// Kind of a runtime-only user message that has no visible display text.
fn runtime_kind(message: &AgentMessage) -> Option<&str> {
    match message {
        AgentMessage::Llm(Message::User {
            provenance: Some(provenance),
            ..
        }) => match provenance.sources.as_slice() {
            [InputSource::Runtime {
                kind,
                display: None,
            }] => Some(kind.as_str()),
            _ => None,
        },
        _ => None,
    }
}

fn user_text(message: &AgentMessage) -> Option<&str> {
    match message {
        AgentMessage::Llm(Message::User { content, .. }) => match content.as_slice() {
            [Content::Text { text }] => Some(text.as_str()),
            _ => None,
        },
        _ => None,
    }
}

#[tokio::test]
async fn mid_run_steering_is_followed_by_a_hidden_notice() {
    let messages = run_with_mid_run_steer(
        vec![
            MockResponse::ToolCalls(vec![steer_call()]),
            MockResponse::Text("Will add the test too.".into()),
        ],
        ToolExecutionStrategy::Parallel,
    )
    .await;

    let notices = steer_notices(&messages);
    assert_eq!(notices.len(), 1, "messages: {messages:?}");
    assert!(notices[0].contains("while you were working"));
    assert!(notices[0].contains("include your next tool call"));
    assert!(!notices[0].contains("were skipped"));

    // The notice sits right after the steering message it describes.
    let steer_at = messages
        .iter()
        .position(|message| user_text(message) == Some("also add a test"))
        .expect("steering message reached the transcript");
    assert_eq!(runtime_kind(&messages[steer_at + 1]), Some("steer_notice"));
}

#[tokio::test]
async fn skipped_tool_calls_are_named_in_the_result_and_the_notice() {
    let messages = run_with_mid_run_steer(
        vec![
            MockResponse::ToolCalls(vec![steer_call(), steer_call()]),
            MockResponse::Text("Read it; continuing.".into()),
        ],
        ToolExecutionStrategy::Sequential,
    )
    .await;

    let skipped: Vec<_> = messages
        .iter()
        .filter_map(|message| match message {
            AgentMessage::Llm(Message::ToolResult {
                content, is_error, ..
            }) => match content.as_slice() {
                [Content::Text { text }] if text.starts_with("Not run:") => Some(*is_error),
                _ => None,
            },
            _ => None,
        })
        .collect();
    assert_eq!(skipped, vec![true], "messages: {messages:?}");

    let notices = steer_notices(&messages);
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains("were skipped"));
}

#[tokio::test]
async fn steering_queued_before_the_first_response_is_not_framed() {
    let output = TestHarness::new()
        .responses(vec![MockResponse::Text("Ok.".into())])
        .steering(vec![AgentMessage::Llm(Message::user("and be brief"))])
        .run("Hi")
        .await;

    output.assert_completed();
    assert!(steer_notices(&output.context_messages).is_empty());
}

// ---------------------------------------------------------------------------
// Follow-up delivery — the path background completion notices travel
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_follow_up_message_is_answered_inside_the_same_run() {
    // Completion notices for background tasks are appended to whatever the
    // follow-up queue returns, so this is the path they travel. It fires after
    // the model stops calling tools but before the run settles, which is what
    // makes "carry on, the result will reach you" true: the notice continues the
    // current run rather than waiting for a new one.
    //
    // Two responses, one prompt: a second provider call only happens if the
    // follow-up reopened the run.
    let output = TestHarness::new()
        .responses(vec![
            MockResponse::Text("Started the build.".into()),
            MockResponse::Text("Build finished, carrying on.".into()),
        ])
        .follow_up(vec![AgentMessage::Llm(Message::user(
            "<task-notification><task-id>abc</task-id><status>completed</status></task-notification>",
        ))])
        .run("Run the build")
        .await;

    output.assert_completed();

    let user_texts: Vec<String> = output
        .context_messages
        .iter()
        .filter(|m| m.role() == "user")
        .map(|m| format!("{m:?}"))
        .collect();
    assert!(
        user_texts
            .iter()
            .any(|text| text.contains("task-notification")),
        "notice never reached the context: {user_texts:?}"
    );

    // The model answered after receiving it, rather than the run ending first.
    let assistant_count = output
        .context_messages
        .iter()
        .filter(|m| m.role() == "assistant")
        .count();
    assert_eq!(
        assistant_count, 2,
        "expected a second turn prompted by the follow-up"
    );
}
