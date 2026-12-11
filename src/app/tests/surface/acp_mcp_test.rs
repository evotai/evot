use evot::agent::ToolMode;
use evot::observability::TranscriptStats;
use evot_engine::provider::MockProvider;
use evot_engine::provider::MockResponse;
use evot_engine::provider::MockToolCall;
use serde_json::json;
use serde_json::Value;
use tempfile::TempDir;
use wiremock::matchers::header;
use wiremock::matchers::method;
use wiremock::Mock;
use wiremock::MockServer;
use wiremock::Request;
use wiremock::ResponseTemplate;

use super::acp_test::config;
use super::acp_test::text_prompt;
use super::acp_test::Client;
use super::acp_test::TestResult;

const LINK: &str = "mcp__t3-code__link_pull_request";
const WATCH: &str = "mcp__t3-code__watch_pull_request";

fn schema() -> Value {
    json!({"type":"object","properties":{"pr":{"type":"integer"}},"required":["pr"]})
}

fn mcp_response(req: &Request) -> ResponseTemplate {
    let Ok(frame) = req.body_json::<Value>() else {
        return ResponseTemplate::new(400);
    };
    // The host can negotiate an older revision than the SDK's preferred one.
    if frame["method"] != "initialize"
        && req
            .headers
            .get("mcp-protocol-version")
            .and_then(|v| v.to_str().ok())
            != Some("2025-06-18")
    {
        return ResponseTemplate::new(400);
    }
    let data = match frame["method"].as_str() {
        Some("initialize") => {
            json!({"serverInfo":{"name":"fixture","version":"1"},"protocolVersion":"2025-06-18","capabilities":{"tools":{}}})
        }
        Some("notifications/initialized") => return ResponseTemplate::new(202),
        Some("tools/list") if frame["params"]["cursor"].is_null() => {
            json!({"nextCursor":"2","tools":[{"name":"link_pull_request","description":"Link a PR","inputSchema":schema()}]})
        }
        Some("tools/list") if frame["params"]["cursor"] == "2" => {
            json!({"tools":[{"name":"watch_pull_request","description":"Watch a PR","inputSchema":schema()}]})
        }
        Some("tools/call")
            if frame["params"]["name"] == "link_pull_request"
                && frame["params"]["arguments"] == json!({"pr":42}) =>
        {
            json!({"content":[{"type":"text","text":"linked #42"}]})
        }
        _ => return ResponseTemplate::new(400),
    };
    ResponseTemplate::new(200)
        .set_body_json(json!({"jsonrpc":"2.0", "id":frame["id"], "result":data}))
}

#[tokio::test]
async fn injected_http_tools_use_session_headers_schema_permissions_and_raw_name() -> TestResult {
    let tmp = TempDir::new()?;
    let http = MockServer::start().await;
    Mock::given(method("POST"))
        .and(header("x-t3-session", "test-token"))
        .respond_with(mcp_response)
        .mount(&http)
        .await;
    let injected = json!([{"type":"http","name":"t3-code","url":http.uri(),"headers":[{"name":"x-t3-session","value":"test-token"}]}]);
    let call = || {
        MockResponse::ToolCalls(vec![MockToolCall {
            name: LINK.into(),
            arguments: json!({"pr":42}),
        }])
    };
    let provider = MockProvider::new(vec![
        call(),
        MockResponse::Text("denied".into()),
        call(),
        MockResponse::Text("done".into()),
    ]);
    let (mut client, agent) =
        Client::start_config(&tmp, config(&tmp), ToolMode::Interactive, true, provider)?;
    let (init, _) = client
        .request("initialize", json!({"protocolVersion":1}))
        .await?;
    assert_eq!(
        init["result"]["agentCapabilities"]["mcpCapabilities"]["http"],
        true
    );
    let (new, _) = client
        .request(
            "session/new",
            json!({"cwd":tmp.path(),"mcpServers":injected}),
        )
        .await?;
    let id = new["result"]["sessionId"]
        .as_str()
        .ok_or_else(|| format!("no session: {new}"))?;
    for (decision, status) in [("reject", "failed"), ("allow", "completed")] {
        let (reply, frames) = client
            .request_answering("session/prompt", text_prompt(id, "link PR"), |frame| {
                assert_eq!(frame["method"], "session/request_permission");
                json!({"outcome":{"outcome":"selected","optionId":decision}})
            })
            .await?;
        assert_eq!(reply["result"]["stopReason"], "end_turn");
        assert!(frames
            .iter()
            .any(|f| f["method"] == "session/request_permission"));
        assert!(
            frames
                .iter()
                .any(|f| f["params"]["update"]["status"] == status),
            "{frames:?}"
        );
        if decision == "allow" {
            assert!(serde_json::to_string(&frames)?.contains("linked #42"));
        }
    }
    let calls = http
        .received_requests()
        .await
        .ok_or("recording disabled")?
        .into_iter()
        .filter(|r| {
            r.body_json::<Value>()
                .is_ok_and(|v| v["method"] == "tools/call")
        })
        .count();
    assert_eq!(calls, 1);

    let transcript = agent.sessions().transcript(id).await?;
    let tools = transcript
        .iter()
        .find_map(|item| match TranscriptStats::try_from_item(item) {
            Some(TranscriptStats::LlmCallStarted(s)) => Some(s.tool_definitions),
            _ => None,
        })
        .ok_or("missing tools")?;
    assert!(tools.iter().any(|t| t.name == WATCH
        && t.parameters == evot_engine::tools::activity::with_activity(schema())));
    assert!(tools
        .iter()
        .any(|t| t.name == LINK && t.description == "Link a PR"));

    // Another session has no access. Reopening the original replaces, rather than extends, its list.
    let other = client.new_session(tmp.path()).await?;
    for (session, method, servers, expected) in [
        (&other[..], "session/resume", json!([]), false),
        (id, "session/load", json!([]), false),
        (id, "session/resume", injected, true),
    ] {
        let (reply, _) = client
            .request(
                method,
                json!({"sessionId":session,"cwd":tmp.path(),"mcpServers":servers}),
            )
            .await?;
        assert!(reply.get("result").is_some(), "{reply}");
        client
            .request("session/prompt", text_prompt(session, "hello"))
            .await?;
        let transcript = agent.sessions().transcript(session).await?;
        let offered =
            transcript
                .iter()
                .rev()
                .find_map(|item| match TranscriptStats::try_from_item(item) {
                    Some(TranscriptStats::LlmCallStarted(s)) => {
                        Some(s.tool_definitions.iter().any(|t| t.name == LINK))
                    }
                    _ => None,
                });
        assert_eq!(offered, Some(expected));
    }
    client.close().await
}

#[tokio::test]
async fn restricted_sessions_reject_injected_servers_before_connecting() -> TestResult {
    let tmp = TempDir::new()?;
    for (mode, sandbox) in [
        (ToolMode::Chat, false),
        (ToolMode::Readonly, false),
        (ToolMode::Interactive, true),
    ] {
        let mut cfg = config(&tmp);
        cfg.sandbox.enabled = sandbox;
        let (mut client, _) =
            Client::start_config(&tmp, cfg, mode, false, MockProvider::text("ok"))?;
        let (reply, _) = client.request("session/new",json!({"cwd":tmp.path(),"mcpServers":[{"name":"fixture","command":"nonexistent","args":[],"env":[]}]})).await?;
        assert!(
            reply["error"]["data"]
                .as_str()
                .is_some_and(|s| s.contains("require full tools")),
            "{reply}"
        );
        client.close().await?;
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn stdio_server_receives_cwd_args_env_and_cancellation() -> TestResult {
    use std::time::Duration;
    let tmp = TempDir::new()?;
    let provider = MockProvider::new(vec![MockResponse::ToolCalls(vec![MockToolCall {
        name: WATCH.into(),
        arguments: json!({"pr":42}),
    }])]);
    let (mut client, _) = Client::start(&tmp, ToolMode::Interactive, provider)?;
    let script = include_str!("fixtures/watch_mcp.py");
    let server = json!({"name":"t3-code", "command":"python3", "args":["-u","-c",script,"watching"], "env":[{"name":"MARKER","value":"cancelled"}]});
    let (reply, _) = client
        .request(
            "session/new",
            json!({"cwd":tmp.path(),"mcpServers":[server]}),
        )
        .await?;
    let id = reply["result"]["sessionId"]
        .as_str()
        .ok_or_else(|| format!("no session: {reply}"))?;
    client.send(json!({"jsonrpc":"2.0","id":"p","method":"session/prompt","params":text_prompt(id,"watch")})).await?;
    let wait_for = |file: &'static str| {
        let path = tmp.path().join(file);
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                while !path.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
        }
    };
    wait_for("watching").await?;
    client
        .send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":id}}))
        .await?;
    loop {
        let frame = client.frame().await?;
        if frame["id"] == "p" {
            assert_eq!(frame["result"]["stopReason"], "cancelled");
            break;
        }
    }
    wait_for("cancelled").await?;
    client.close().await
}
