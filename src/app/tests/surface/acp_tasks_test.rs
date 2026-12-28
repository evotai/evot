use evot::agent::ToolMode;
use evot_engine::provider::MockProvider;
use evot_engine::provider::MockResponse;
use evot_engine::provider::MockToolCall;
use serde_json::json;
use serde_json::Value;
use tempfile::TempDir;

use super::acp_test::text_prompt;
use super::acp_test::Client;
use super::acp_test::TestResult;

const TASKS: &str = "_evot/background_tasks";
const STOP: &str = "_evot/background_tasks/stop";

fn tool_then_text(name: &str, arguments: Value) -> MockProvider {
    MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: name.into(),
            arguments,
        }]),
        MockResponse::Text("started".into()),
    ])
}

/// The first listed task matching `matches`, searching `seen` and then
/// frames as they arrive.
async fn listed_task(
    client: &mut Client,
    seen: &mut Vec<Value>,
    session_id: &str,
    matches: impl Fn(&Value) -> bool,
) -> Result<Value, Box<dyn std::error::Error>> {
    loop {
        for frame in seen.drain(..) {
            if frame["method"] != TASKS {
                continue;
            }
            assert_eq!(frame["params"]["sessionId"], session_id, "{frame}");
            let tasks = frame["params"]["tasks"].as_array().ok_or("tasks")?;
            if let Some(task) = tasks.iter().find(|task| matches(task)) {
                return Ok(task.clone());
            }
        }
        seen.push(client.frame().await?);
    }
}

/// The response to request `id`, searching `seen` and then frames as they
/// arrive. Other frames stay in `seen`.
async fn response_to(
    client: &mut Client,
    seen: &mut Vec<Value>,
    id: &str,
) -> Result<Value, Box<dyn std::error::Error>> {
    let is_response = |frame: &Value| frame.get("method").is_none() && frame["id"] == id;
    if let Some(index) = seen.iter().position(is_response) {
        return Ok(seen.remove(index));
    }
    loop {
        let frame = client.frame().await?;
        if is_response(&frame) {
            return Ok(frame);
        }
        seen.push(frame);
    }
}

#[tokio::test]
async fn initialize_advertises_background_tasks() -> TestResult {
    let tmp = TempDir::new()?;
    let (mut client, _) = Client::start(&tmp, ToolMode::Chat, MockProvider::text("ok"))?;
    let (response, _) = client
        .request(
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {}}),
        )
        .await?;
    let meta = &response["result"]["agentCapabilities"]["_meta"]["evot/backgroundTasks"];
    assert_eq!(meta["notification"], TASKS, "{response}");
    assert_eq!(meta["stop"], STOP, "{response}");
    client.close().await
}

#[tokio::test]
async fn background_shell_is_listed_until_it_ends() -> TestResult {
    let tmp = TempDir::new()?;
    let provider = tool_then_text(
        "bash",
        json!({"command": "sleep 2; echo finished", "description": "slow build", "run_in_background": true}),
    );
    let (mut client, _) = Client::start(&tmp, ToolMode::Interactive, provider)?;
    let session_id = client.new_session(tmp.path()).await?;
    let (response, mut seen) = client
        .request("session/prompt", text_prompt(&session_id, "build"))
        .await?;
    assert_eq!(response["result"]["stopReason"], "end_turn", "{response}");

    let running = listed_task(&mut client, &mut seen, &session_id, |task| {
        task["status"] == "running"
    })
    .await?;
    assert_eq!(running["kind"], "shell", "{running}");
    assert_eq!(running["label"], "slow build", "{running}");
    assert_eq!(running["origin"], "agent", "{running}");
    assert!(running["outputPath"].is_string(), "{running}");
    let task_id = running["taskId"].as_str().ok_or("taskId")?.to_string();

    let ended = listed_task(&mut client, &mut seen, &session_id, |task| {
        task["taskId"] == task_id.as_str() && task["status"] != "running"
    })
    .await?;
    assert_eq!(ended["status"], "completed", "{ended}");
    assert_eq!(ended["exitCode"], 0, "{ended}");
    client.close().await
}

#[tokio::test]
async fn timer_is_listed_and_can_be_stopped() -> TestResult {
    let tmp = TempDir::new()?;
    let provider = tool_then_text(
        "schedule",
        json!({"duration_seconds": 600, "prompt": "check the build"}),
    );
    let (mut client, _) = Client::start(&tmp, ToolMode::Interactive, provider)?;
    let session_id = client.new_session(tmp.path()).await?;
    // A pending one-shot timer keeps the prompt open until it fires or stops.
    client
        .send(json!({"jsonrpc": "2.0", "id": "p", "method": "session/prompt", "params": text_prompt(&session_id, "remind me")}))
        .await?;
    let mut seen = Vec::new();

    let timer = listed_task(&mut client, &mut seen, &session_id, |task| {
        task["kind"] == "timer"
    })
    .await?;
    assert_eq!(timer["status"], "running", "{timer}");
    assert_eq!(timer["label"], "10m timer · check the build", "{timer}");
    assert_eq!(timer["prompt"], "check the build", "{timer}");
    assert!(timer["nextFireAtMs"].is_u64(), "{timer}");
    let task_id = timer["taskId"].as_str().ok_or("taskId")?.to_string();

    let (response, _) = client
        .request(STOP, json!({"sessionId": session_id}))
        .await?;
    assert_eq!(response["error"]["code"], -32602, "{response}");
    let (response, _) = client
        .request(STOP, json!({"sessionId": "elsewhere", "taskId": task_id}))
        .await?;
    assert_eq!(response["error"]["code"], -32002, "{response}");

    let (response, mut seen) = client
        .request(STOP, json!({"sessionId": session_id, "taskId": task_id}))
        .await?;
    assert_eq!(response["result"]["stopped"], true, "{response}");
    // With nothing left to report back, the open prompt ends promptly.
    let prompt = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        response_to(&mut client, &mut seen, "p"),
    )
    .await??;
    assert_eq!(prompt["result"]["stopReason"], "end_turn", "{prompt}");
    let stopped = listed_task(&mut client, &mut seen, &session_id, |task| {
        task["taskId"] == task_id.as_str() && task["status"] != "running"
    })
    .await?;
    assert_eq!(stopped["status"], "killed", "{stopped}");

    let (response, _) = client
        .request(STOP, json!({"sessionId": session_id, "taskId": task_id}))
        .await?;
    assert_eq!(response["result"]["stopped"], false, "{response}");
    client.close().await
}

fn message_of(frames: &[Value]) -> Result<String, Box<dyn std::error::Error>> {
    let frames: Vec<Value> = frames
        .iter()
        .filter(|frame| frame["method"] == "session/update")
        .cloned()
        .collect();
    Ok(super::acp_test::message_text(&super::acp_test::updates(
        &frames,
    )?))
}

#[tokio::test]
async fn prompt_continues_once_background_shell_reports_back() -> TestResult {
    let tmp = TempDir::new()?;
    let provider = MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "bash".into(),
            arguments: json!({"command": "sleep 1; echo finished", "run_in_background": true}),
        }]),
        MockResponse::Text("started.".into()),
        MockResponse::Text("saw the result.".into()),
    ]);
    let (mut client, _) = Client::start(&tmp, ToolMode::Interactive, provider)?;
    let session_id = client.new_session(tmp.path()).await?;
    let (response, seen) = client
        .request("session/prompt", text_prompt(&session_id, "build"))
        .await?;
    assert_eq!(response["result"]["stopReason"], "end_turn", "{response}");
    // The continuation ran inside the same prompt, not on the next one.
    assert_eq!(message_of(&seen)?, "started.saw the result.");
    client.close().await
}

#[tokio::test]
async fn recurring_cron_does_not_hold_the_prompt() -> TestResult {
    let tmp = TempDir::new()?;
    let provider = tool_then_text(
        "schedule",
        json!({"cron": "*/30 * * * *", "prompt": "check the build"}),
    );
    let (mut client, _) = Client::start(&tmp, ToolMode::Interactive, provider)?;
    let session_id = client.new_session(tmp.path()).await?;
    let (response, seen) = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        client.request("session/prompt", text_prompt(&session_id, "watch it")),
    )
    .await??;
    assert_eq!(response["result"]["stopReason"], "end_turn", "{response}");
    assert_eq!(message_of(&seen)?, "started");
    client.close().await
}

#[tokio::test]
async fn cancel_while_waiting_on_background_work_ends_cancelled() -> TestResult {
    let tmp = TempDir::new()?;
    let provider = tool_then_text(
        "bash",
        json!({"command": "sleep 30", "description": "long build", "run_in_background": true}),
    );
    let (mut client, _) = Client::start(&tmp, ToolMode::Interactive, provider)?;
    let session_id = client.new_session(tmp.path()).await?;
    client
        .send(json!({"jsonrpc": "2.0", "id": "p", "method": "session/prompt", "params": text_prompt(&session_id, "build")}))
        .await?;
    let mut seen = Vec::new();
    let running = listed_task(&mut client, &mut seen, &session_id, |task| {
        task["status"] == "running"
    })
    .await?;
    let task_id = running["taskId"].as_str().ok_or("taskId")?.to_string();
    client
        .send(json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": session_id}}))
        .await?;
    let prompt = response_to(&mut client, &mut seen, "p").await?;
    assert_eq!(prompt["result"]["stopReason"], "cancelled", "{prompt}");
    // Cancelling the prompt ends the wait, not the task.
    let (response, _) = client
        .request(STOP, json!({"sessionId": session_id, "taskId": task_id}))
        .await?;
    assert_eq!(response["result"]["stopped"], true, "{response}");
    client.close().await
}

async fn waiting_prompt(
    tmp: &TempDir,
) -> Result<(Client, std::sync::Arc<evot::agent::Agent>, String, String), Box<dyn std::error::Error>>
{
    let provider = MockProvider::new(vec![
        MockResponse::ToolCalls(vec![MockToolCall {
            name: "schedule".into(),
            arguments: json!({"duration_seconds": 600, "prompt": "check the build"}),
        }]),
        MockResponse::Text("started.".into()),
        MockResponse::Text("answered.".into()),
        MockResponse::Text("saw-bg.".into()),
    ]);
    let (mut client, agent) = Client::start(tmp, ToolMode::Interactive, provider)?;
    let session_id = client.new_session(tmp.path()).await?;
    client
        .send(json!({"jsonrpc": "2.0", "id": "p1", "method": "session/prompt", "params": text_prompt(&session_id, "build")}))
        .await?;
    let mut seen = Vec::new();
    let running = listed_task(&mut client, &mut seen, &session_id, |task| {
        task["status"] == "running"
    })
    .await?;
    let task_id = running["taskId"].as_str().ok_or("taskId")?.to_string();
    // Wait until the first run has finished and the prompt is waiting on the task.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while agent.has_active_run(&session_id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await?;

    Ok((client, agent, session_id, task_id))
}

#[tokio::test]
async fn new_prompt_replies_after_the_previous_turn_and_inherits_its_task() -> TestResult {
    let tmp = TempDir::new()?;
    let (mut client, agent, session_id, task_id) = waiting_prompt(&tmp).await?;
    let mut seen = Vec::new();

    client
        .send(json!({"jsonrpc": "2.0", "id": "p2", "method": "session/prompt", "params": text_prompt(&session_id, "quick question")}))
        .await?;
    let p1 = response_to(&mut client, &mut seen, "p1").await?;
    assert_eq!(p1["result"]["stopReason"], "end_turn", "{p1}");
    assert!(!message_of(&seen)?.contains("answered."));
    seen.clear();
    // Fire the timer only after the new answer, independent of machine speed.
    while !message_of(&seen)?.contains("answered.") {
        seen.push(client.frame().await?);
    }
    agent
        .trigger_background_schedule(&session_id, &task_id)?
        .ok_or("timer lost during handoff")?;
    let p2 = response_to(&mut client, &mut seen, "p2").await?;
    assert_eq!(p2["result"]["stopReason"], "end_turn", "{p2}");
    // The second prompt answers first, then stays open to deliver the task's report.
    assert_eq!(message_of(&seen)?, "answered.saw-bg.");
    client.close().await
}

#[tokio::test]
async fn reopen_during_background_wait_releases_the_wait_cleanly() -> TestResult {
    let tmp = TempDir::new()?;
    let (mut client, _, session_id, _) = waiting_prompt(&tmp).await?;
    let (reopen, frames) = client
        .request(
            "session/resume",
            json!({"sessionId": session_id, "cwd": tmp.path(), "mcpServers": []}),
        )
        .await?;
    assert!(reopen.get("result").is_some(), "{reopen}");
    let p1 = frames
        .iter()
        .find(|frame| frame["id"] == "p1")
        .ok_or("missing reply before resume")?;
    assert_eq!(p1["result"]["stopReason"], "end_turn", "{p1}");
    client.close().await
}

#[tokio::test]
async fn second_prompt_while_model_is_still_running_is_rejected() -> TestResult {
    let tmp = TempDir::new()?;
    let started = tokio_util::sync::CancellationToken::new();
    let provider = super::acp_test::WaitingProvider {
        started: started.clone(),
    };
    let (mut client, _) = Client::start(&tmp, ToolMode::Interactive, provider)?;
    let session_id = client.new_session(tmp.path()).await?;
    client
        .send(json!({"jsonrpc": "2.0", "id": "p1", "method": "session/prompt", "params": text_prompt(&session_id, "first")}))
        .await?;
    tokio::time::timeout(std::time::Duration::from_secs(5), started.cancelled()).await?;

    let (response, _) = client
        .request("session/prompt", text_prompt(&session_id, "second"))
        .await?;
    assert_eq!(response["error"]["code"], -32600, "{response}");

    client
        .send(json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": session_id}}))
        .await?;
    let mut seen = Vec::new();
    let p1 = response_to(&mut client, &mut seen, "p1").await?;
    assert_eq!(p1["result"]["stopReason"], "cancelled", "{p1}");
    client.close().await
}
