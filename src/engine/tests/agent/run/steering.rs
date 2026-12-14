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
    assert_eq!(
        notices[0],
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user. \
         It is provided by the system as important information to pay attention to.\n\
         <SYSTEM_MESSAGE>\n\
         The user sent this message while you were working. Reply to it, continue \
         any unfinished work it does not replace, and include your next tool call \
         in this turn.\n\
         </SYSTEM_MESSAGE>"
    );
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

#[tokio::test]
async fn steering_after_text_only_response_is_not_framed() {
    use std::sync::atomic::AtomicBool;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let queue: Arc<parking_lot::Mutex<Vec<AgentMessage>>> = Arc::default();
    let fired = Arc::new(AtomicBool::new(false));
    let mut config = make_config(MockProvider::new(vec![
        MockResponse::Text("First task done.".into()),
        MockResponse::Text("Second question answered.".into()),
    ]));
    config.after_turn = {
        let queue = queue.clone();
        let fired = fired.clone();
        Some(Arc::new(move |_, _| {
            if !fired.swap(true, Ordering::SeqCst) {
                queue
                    .lock()
                    .push(AgentMessage::Llm(Message::user("next question")));
            }
        }))
    };
    config.get_steering_messages = {
        let queue = queue.clone();
        Some(Box::new(move || queue.lock().drain(..).collect()))
    };
    let mut context = AgentContext {
        system_prompt: "fixture".into(),
        messages: Vec::new(),
        tools: Vec::new(),
        cwd: std::path::PathBuf::new(),
        path_guard: Arc::new(PathGuard::open()),
        prompt_cache_key: None,
    };
    let (tx, _rx) = event_channel();
    let messages = agent_loop(
        vec![AgentMessage::Llm(Message::user("first question"))],
        &mut context,
        &config,
        tx,
        tokio_util::sync::CancellationToken::new(),
    )
    .await;

    assert!(
        messages
            .iter()
            .any(|message| user_text(message) == Some("next question")),
        "queued message should still be processed"
    );
    assert!(
        steer_notices(&messages).is_empty(),
        "text-only final response had no interrupted foreground tool batch"
    );
}

#[tokio::test]
async fn default_agent_drains_all_mid_run_steering_messages_together() {
    use std::sync::atomic::AtomicBool;
    use std::sync::atomic::Ordering;

    struct DoubleSteerTool {
        queue: PromptQueue,
        fired: AtomicBool,
    }

    #[async_trait::async_trait]
    impl AgentTool for DoubleSteerTool {
        fn name(&self) -> &str {
            "double_steer"
        }
        fn label(&self) -> &str {
            "double_steer"
        }
        fn description(&self) -> &str {
            "Enqueues two mid-run steering messages"
        }
        fn parameters_schema(&self) -> serde_json::Value {
            serde_json::json!({})
        }
        async fn execute(
            &self,
            _params: serde_json::Value,
            _ctx: ToolContext,
        ) -> Result<ToolResult, ToolError> {
            if !self.fired.swap(true, Ordering::SeqCst) {
                self.queue
                    .enqueue(AgentMessage::Llm(Message::user("wait a second")));
                self.queue
                    .enqueue(AgentMessage::Llm(Message::user("edit B instead of A")));
            }
            Ok(ToolResult {
                content: vec![Content::Text { text: "ok".into() }],
                details: serde_json::Value::Null,
                retention: Retention::Normal,
            })
        }
    }

    let steering = PromptQueue::new();
    let follow_up = PromptQueue::new();
    let mut agent = Agent::new(MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "double_steer".into(),
            arguments: serde_json::json!({}),
        }]),
        MockResponse::Text("Got both messages, switching to B.".into()),
    ]))
    .with_prompt_queues(steering.clone(), follow_up)
    .with_tools(vec![Box::new(DoubleSteerTool {
        queue: steering,
        fired: AtomicBool::new(false),
    })]);

    let (_handle, mut rx) = agent.submit_text("refactor A").await;
    while rx.recv().await.is_some() {}
    agent.finish().await;

    let messages = agent.messages();
    let first = messages
        .iter()
        .position(|message| user_text(message) == Some("wait a second"))
        .expect("first steering message delivered");
    let second = messages
        .iter()
        .position(|message| user_text(message) == Some("edit B instead of A"))
        .expect("second steering message delivered");
    assert_eq!(second, first + 1, "both steers should drain in one turn");
    assert_eq!(runtime_kind(&messages[second + 1]), Some("steer_notice"));
    assert_eq!(steer_notices(messages).len(), 1);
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

#[tokio::test]
async fn background_notifications_deliver_between_tool_turns_without_skipping_sibling_tools() {
    use std::sync::atomic::AtomicUsize;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let mut config = make_config(MockProvider::new(vec![
        MockResponse::ToolCalls(vec![
            MockToolCall {
                name: "progress_tool".into(),
                arguments: serde_json::json!({}),
            },
            MockToolCall {
                name: "progress_tool".into(),
                arguments: serde_json::json!({}),
            },
        ]),
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "progress_tool".into(),
            arguments: serde_json::json!({}),
        }]),
        MockResponse::Text("Handled both tasks.".into()),
    ]));
    config.tool_execution = ToolExecutionStrategy::Sequential;

    // Arm T2 notification only after turn 1 has begun (simulating T2 finishing
    // while tool turn 1 is executing).
    let turn = Arc::new(AtomicUsize::new(0));
    let bg_queue = PromptQueue::new();
    let bg_push = bg_queue.clone();
    let turn_for_hook = turn.clone();
    let seen_per_turn = Arc::new(parking_lot::Mutex::new(Vec::<Vec<String>>::new()));
    let recorded = seen_per_turn.clone();
    config.before_turn = Some(Arc::new(move |messages, _| {
        let current = turn_for_hook.fetch_add(1, Ordering::SeqCst);
        recorded.lock().push(
            messages
                .iter()
                .filter_map(|message| user_text(message).map(str::to_string))
                .collect(),
        );
        if current == 0 {
            bg_push.enqueue(AgentMessage::Llm(Message::runtime_user(
                "<task-notification>\n<task-id>t2</task-id>\n<status>completed</status>\n</task-notification>",
                "background_task",
                None,
            )));
        }
        true
    }));
    config.get_background_notifications =
        Some(Box::new(move || bg_queue.drain_messages(QueueMode::All)));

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
        vec![AgentMessage::Llm(Message::user("Handle T1"))],
        &mut context,
        &config,
        tx,
        tokio_util::sync::CancellationToken::new(),
    )
    .await;

    let turns = seen_per_turn.lock().clone();
    assert_eq!(turns.len(), 3, "expected 3 LLM turns: {turns:?}");
    assert!(
        turns[1].iter().any(|text| text.contains("<task-id>t2</task-id>")),
        "T2 notification should arrive right before turn 2 (mid-run, before turn 2's tool call): {turns:?}"
    );
    assert!(
        steer_notices(&context.messages).is_empty(),
        "background notifications must not carry user steer framing"
    );
    let skipped = context.messages.iter().any(|message| {
        matches!(
            message,
            AgentMessage::Llm(Message::ToolResult { is_error: true, content, .. })
                if content.iter().any(|part| matches!(part, Content::Text { text } if text.contains("Skipped")))
        )
    });
    assert!(
        !skipped,
        "background completion must not skip sibling tool calls in sequential execution"
    );
}

#[tokio::test]
async fn steer_notice_reminds_model_to_update_steps_only_when_checklist_is_active() {
    use std::sync::atomic::AtomicBool;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    async fn run_case(steps: serde_json::Value) -> Vec<AgentMessage> {
        let mut config = make_config(MockProvider::new(vec![
            MockResponse::ToolCalls(vec![
                MockToolCall {
                    name: "update_steps".into(),
                    arguments: serde_json::json!({ "steps": steps }),
                },
                MockToolCall {
                    name: "progress_tool".into(),
                    arguments: serde_json::json!({}),
                },
            ]),
            MockResponse::Text("Adjusted.".into()),
            MockResponse::Text("Checking docs too.".into()),
            MockResponse::Text("Still working.".into()),
        ]));
        let follow_ups = PromptQueue::new();
        // The native queue can supply user input without provenance.
        follow_ups.enqueue(AgentMessage::Llm(Message::User {
            content: vec![Content::Text {
                text: "Any news?".into(),
            }],
            provenance: None,
            timestamp: 0,
        }));
        config.get_follow_up_messages = Some(Box::new(move || {
            follow_ups.drain_messages(QueueMode::OneAtATime)
        }));
        config.tool_execution = ToolExecutionStrategy::Parallel;

        let delivered = Arc::new(AtomicBool::new(false));
        let steer_flag = delivered.clone();
        let started = Arc::new(AtomicBool::new(false));
        let start_flag = started.clone();
        config.before_turn = Some(Arc::new(move |_, _| {
            start_flag.store(true, Ordering::SeqCst);
            true
        }));
        config.get_steering_messages = Some(Box::new(move || {
            if started.load(Ordering::SeqCst) && !steer_flag.swap(true, Ordering::SeqCst) {
                vec![AgentMessage::Llm(Message::user("also check docs"))]
            } else {
                Vec::new()
            }
        }));

        let mut context = AgentContext {
            system_prompt: "fixture".into(),
            messages: Vec::new(),
            tools: vec![
                Box::new(evotengine::tools::UpdateStepsTool::new()),
                Box::new(ProgressTool),
            ],
            cwd: std::path::PathBuf::new(),
            path_guard: Arc::new(PathGuard::open()),
            prompt_cache_key: None,
        };
        let (tx, _rx) = event_channel();
        agent_loop(
            vec![AgentMessage::Llm(Message::user("Ship feature"))],
            &mut context,
            &config,
            tx,
            tokio_util::sync::CancellationToken::new(),
        )
        .await;
        context.messages
    }

    let active = run_case(serde_json::json!([
        { "title": "Inspect code", "status": "done" },
        { "title": "Patch engine", "status": "in_progress" },
    ]))
    .await;
    let notices = steer_notices(&active);
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains("update_steps"));
    // Steering keeps the plan alive while `IncompleteStepsGuard` settles the
    // request BEFORE the queued `follow_up` drains and starts a clean scope.
    let guard_pos = active
        .iter()
        .position(|m| runtime_kind(m) == Some("incomplete_steps_guard"));
    let follow_up_pos = active.iter().position(|m| {
        matches!(
            m,
            AgentMessage::Llm(Message::User { content, .. })
                if matches!(content.first(), Some(Content::Text { text }) if text == "Any news?")
        )
    });
    assert!(guard_pos.is_some());
    assert!(follow_up_pos.is_some());
    assert!(
        guard_pos < follow_up_pos,
        "incomplete_steps_guard must settle the active request before follow_up drains"
    );
    let before_follow_up = &active[..follow_up_pos.unwrap_or(active.len())];
    let snapshot = evotengine::tools::format_active_steps_snapshot(before_follow_up);
    assert!(snapshot.is_some_and(|text| text.contains("[in_progress] Patch engine")));
    // Once the queued follow_up opens a new request, old steps do not leak.
    assert!(!evotengine::tools::has_active_steps(&active));
    assert_eq!(
        active
            .iter()
            .filter(|m| runtime_kind(m) == Some("incomplete_steps_guard"))
            .count(),
        1
    );

    let completed = run_case(serde_json::json!([
        { "title": "Inspect code", "status": "done" },
        { "title": "Skip optional bench", "status": "skipped" },
    ]))
    .await;
    let notices = steer_notices(&completed);
    assert_eq!(notices.len(), 1);
    assert!(!notices[0].contains("update_steps"));
    assert!(!evotengine::tools::has_active_steps(&completed));
}

#[tokio::test]
async fn incomplete_steps_guard_nudges_once_when_idle_and_skips_when_background_task_running() {
    use std::sync::Arc;

    async fn run_case(steps: serde_json::Value, has_running_bg: bool) -> usize {
        let mut config = make_config(MockProvider::new(vec![
            MockResponse::ToolCalls(vec![MockToolCall {
                name: "update_steps".into(),
                arguments: serde_json::json!({ "steps": steps }),
            }]),
            MockResponse::Text("First reply without closing checklist.".into()),
            MockResponse::Text("Still not closing checklist.".into()),
            MockResponse::Text("Should never reach a third reply.".into()),
        ]));
        config.has_running_background_tasks = Some(Arc::new(move || has_running_bg));
        let mut context = AgentContext {
            system_prompt: "fixture".into(),
            messages: Vec::new(),
            tools: vec![Box::new(evotengine::tools::UpdateStepsTool::new())],
            cwd: std::path::PathBuf::new(),
            path_guard: Arc::new(PathGuard::open()),
            prompt_cache_key: None,
        };
        let (tx, _rx) = event_channel();
        agent_loop(
            vec![AgentMessage::Llm(Message::user("Do multi-step task"))],
            &mut context,
            &config,
            tx,
            tokio_util::sync::CancellationToken::new(),
        )
        .await;
        context
            .messages
            .iter()
            .filter(|message| runtime_kind(message) == Some("incomplete_steps_guard"))
            .count()
    }

    let open = serde_json::json!([
        { "title": "Inspect code", "status": "done" },
        { "title": "Run checks", "status": "in_progress" },
    ]);
    assert_eq!(run_case(open.clone(), false).await, 1);
    assert_eq!(run_case(open, true).await, 0);

    let closed = serde_json::json!([
        { "title": "Inspect code", "status": "done" },
        { "title": "Skip optional step", "status": "skipped" },
    ]);
    assert_eq!(run_case(closed, false).await, 0);

    // An honestly reported `failed` terminal step keeps the tray open while
    // running, but must NOT trigger an end-of-turn incomplete-steps nudge loop.
    let terminal_failed = serde_json::json!([
        { "title": "Inspect code", "status": "done" },
        { "title": "Deploy prod", "status": "failed" },
    ]);
    assert_eq!(run_case(terminal_failed, false).await, 0);
}

#[tokio::test]
async fn unadmitted_queued_prompts_are_requeued_on_early_cancellation() {
    use evotengine::agent::PromptQueue;
    use evotengine::agent::QueueMode;

    let steering_queue = PromptQueue::new();
    let enqueued = steering_queue.enqueue(AgentMessage::Llm(Message::user("keep me on cancel")));
    let drain_q = steering_queue.clone();
    let requeue_q = steering_queue.clone();

    let mut config = make_config(MockProvider::new(vec![MockResponse::Text("unused".into())]));
    config.get_steering_messages = Some(Box::new(move || {
        drain_q.drain_messages_tagged(QueueMode::All, evotengine::InputDelivery::Steer)
    }));
    config.requeue_unadmitted = Some(Box::new(move |messages| {
        let mut entries = Vec::new();
        for msg in messages {
            if let Some((_, entry)) = evotengine::agent::extract_unadmitted_entry(msg) {
                entries.push(entry);
            }
        }
        requeue_q.requeue_front(entries);
    }));

    let mut context = AgentContext {
        system_prompt: "fixture".into(),
        messages: Vec::new(),
        tools: Vec::new(),
        cwd: std::path::PathBuf::new(),
        path_guard: std::sync::Arc::new(PathGuard::open()),
        prompt_cache_key: None,
    };
    let cancel = tokio_util::sync::CancellationToken::new();
    cancel.cancel();
    let (tx, _rx) = event_channel();
    agent_loop(
        vec![AgentMessage::Llm(Message::user("start"))],
        &mut context,
        &config,
        tx,
        cancel,
    )
    .await;

    let remaining = steering_queue.list();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, enqueued.id);
    assert_eq!(remaining[0].version, enqueued.version);
}

#[tokio::test]
async fn steer_framing_activates_on_active_steps_and_adapts_to_background_tasks() {
    use std::sync::atomic::AtomicBool;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let mut config = make_config(MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "update_steps".into(),
            arguments: serde_json::json!({
                "steps": [
                    { "title": "Build project", "status": "in_progress" },
                    { "title": "Run tests", "status": "pending" }
                ]
            }),
        }]),
        MockResponse::Text("Working on build.".into()),
        MockResponse::Text("Got it, waiting on background task.".into()),
    ]));
    config.has_running_background_tasks = Some(Arc::new(|| true));
    let delivered = Arc::new(AtomicBool::new(false));
    let steer_flag = delivered.clone();
    let turns = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let turns_ref = turns.clone();
    config.before_turn = Some(Arc::new(move |_, _| {
        turns_ref.fetch_add(1, Ordering::SeqCst);
        true
    }));
    config.get_steering_messages = Some(Box::new(move || {
        // Arrive after the text-only Turn 2 (no foreground tool batch in flight),
        // while steps are active and a background task is running.
        if turns.load(Ordering::SeqCst) >= 2 && !steer_flag.swap(true, Ordering::SeqCst) {
            vec![AgentMessage::Llm(Message::user("also check warnings"))]
        } else {
            Vec::new()
        }
    }));

    let mut context = AgentContext {
        system_prompt: "fixture".into(),
        messages: Vec::new(),
        tools: vec![Box::new(evotengine::tools::UpdateStepsTool::new())],
        cwd: std::path::PathBuf::new(),
        path_guard: Arc::new(PathGuard::open()),
        prompt_cache_key: None,
    };
    let (tx, _rx) = event_channel();
    agent_loop(
        vec![AgentMessage::Llm(Message::user("Ship release"))],
        &mut context,
        &config,
        tx,
        tokio_util::sync::CancellationToken::new(),
    )
    .await;

    let notices = steer_notices(&context.messages);
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains("background tasks are running"));
    assert!(notices[0].contains("mark superseded steps skipped"));
}

#[test]
fn latest_active_steps_stops_at_fresh_user_prompt_but_spans_runtime_notifications() {
    let make_steps_call = || {
        AgentMessage::Llm(Message::Assistant {
            content: vec![Content::ToolCall {
                id: "call-1".into(),
                name: "update_steps".into(),
                arguments: serde_json::json!({
                    "steps": [
                        { "title": "Inspect code", "status": "done" },
                        { "title": "Finish deploy", "status": "in_progress" }
                    ]
                }),
                metadata: None,
            }],
            stop_reason: StopReason::ToolUse,
            usage: Usage::default(),
            timestamp: 1,
            response_id: None,
            model: String::new(),
            provider: String::new(),
            error_message: None,
        })
    };

    // Runtime notification (e.g. `<task-notification>`) continues the active request.
    let with_runtime = vec![
        AgentMessage::Llm(Message::user("Deploy release")),
        make_steps_call(),
        AgentMessage::Llm(Message::runtime_user(
            "<task-notification><status>completed</status></task-notification>",
            "task_notification",
            None,
        )),
    ];
    assert!(evotengine::tools::has_active_steps(&with_runtime));

    // A fresh external user message bounds the checklist so old unfinished steps never resurface.
    let with_new_user = vec![
        AgentMessage::Llm(Message::user("Deploy release")),
        make_steps_call(),
        AgentMessage::Llm(Message::user("Push to main now")),
    ];
    assert!(!evotengine::tools::has_active_steps(&with_new_user));
}
