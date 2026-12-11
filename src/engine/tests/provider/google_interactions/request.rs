use evotengine::provider::google_interactions::request::build_request_body;
use evotengine::provider::google_interactions::request::SKIP_THOUGHT_SIGNATURE;
use evotengine::provider::ModelConfig;
use evotengine::provider::SYSTEM_PROMPT_DYNAMIC_BOUNDARY;
use evotengine::types::*;
use serde_json::json;

use super::super::fixtures::stream_config::*;

fn ultra_config(model: &str) -> StreamConfigBuilder {
    StreamConfigBuilder::new()
        .model(model)
        .api_key("oauth-token")
        .model_config(ModelConfig::google_interactions(model, model))
}

#[test]
fn builds_stateless_streaming_request_with_thinking_and_tools() {
    let config = ultra_config("gemini-4-neon")
        .system_prompt(&format!(
            "Static header{SYSTEM_PROMPT_DYNAMIC_BOUNDARY}Dynamic footer"
        ))
        .thinking(ThinkingLevel::Xhigh)
        .max_tokens(16_384)
        .tools(vec![tool_def("bash", "Run a command")])
        .messages(vec![Message::user("hello")])
        .build();

    let body = build_request_body(&config);
    assert_eq!(body["model"], "gemini-4-neon");
    assert_eq!(body["store"], false);
    assert_eq!(body["stream"], true);
    assert_eq!(
        body["system_instruction"],
        "Static header\n\nDynamic footer"
    );
    assert_eq!(body["generation_config"]["thinking_level"], "xhigh");
    assert_eq!(body["generation_config"]["thinking_summaries"], "auto");
    assert_eq!(body["generation_config"]["max_output_tokens"], 16_384);
    assert_eq!(body["tools"][0]["type"], "function");
    assert_eq!(body["tools"][0]["name"], "bash");
    assert_eq!(body["input"][0]["type"], "user_input");
    assert_eq!(body["input"][0]["content"][0]["type"], "text");
    assert_eq!(body["input"][0]["content"][0]["text"], "hello");
}

#[test]
fn clamps_unsupported_thinking_levels_for_gemini_4() {
    // Gemini 4 cannot disable thinking: Off clamps up to Low.
    let off = ultra_config("gemini-4-carbon")
        .thinking(ThinkingLevel::Off)
        .build();
    assert_eq!(
        build_request_body(&off)["generation_config"]["thinking_level"],
        "low"
    );

    // Carbon tops out at High; Hydrogen and Neon support Xhigh.
    let carbon_xhigh = ultra_config("gemini-4-carbon")
        .thinking(ThinkingLevel::Xhigh)
        .build();
    assert_eq!(
        build_request_body(&carbon_xhigh)["generation_config"]["thinking_level"],
        "high"
    );

    let hydrogen_xhigh = ultra_config("gemini-4-hydrogen")
        .thinking(ThinkingLevel::Xhigh)
        .build();
    assert_eq!(
        build_request_body(&hydrogen_xhigh)["generation_config"]["thinking_level"],
        "xhigh"
    );
}

#[test]
fn replays_signed_thought_and_inserts_sentinel_for_unsigned_tool_calls() {
    let signed_turn = Message::Assistant {
        content: vec![
            Content::Thinking {
                thinking: String::new(),
                metadata: Some(ThinkingMetadata::GoogleInteractions {
                    signature: "sig-opaque-1".into(),
                }),
            },
            Content::ToolCall {
                id: "call_1".into(),
                name: "bash".into(),
                arguments: json!({"command": "ls"}),
                metadata: None,
            },
        ],
        stop_reason: StopReason::ToolUse,
        model: "gemini-4-neon".into(),
        provider: "google-ai-ultra".into(),
        usage: Usage::default(),
        timestamp: 1,
        error_message: None,
        response_id: None,
    };

    let cross_model_turn = Message::Assistant {
        content: vec![
            Content::Thinking {
                thinking: "claude thought".into(),
                metadata: Some(ThinkingMetadata::Anthropic {
                    signature: "ant-sig".into(),
                }),
            },
            Content::ToolCall {
                id: "call_2".into(),
                name: "read".into(),
                arguments: json!({"path": "a.rs"}),
                metadata: None,
            },
        ],
        stop_reason: StopReason::ToolUse,
        model: "claude-opus-4-6".into(),
        provider: "anthropic".into(),
        usage: Usage::default(),
        timestamp: 2,
        error_message: None,
        response_id: None,
    };

    let tool_result = Message::ToolResult {
        tool_call_id: "call_2".into(),
        tool_name: "read".into(),
        content: vec![Content::Text {
            text: "file body".into(),
        }],
        is_error: true,
        timestamp: 3,
        retention: Retention::Normal,
    };

    let config = ultra_config("gemini-4-neon")
        .messages(vec![signed_turn, cross_model_turn, tool_result])
        .build();
    let steps = build_request_body(&config)["input"]
        .as_array()
        .expect("input array")
        .clone();

    // First turn keeps its own Google signature and emits no sentinel.
    assert_eq!(steps[0]["type"], "thought");
    assert_eq!(steps[0]["signature"], "sig-opaque-1");
    assert!(steps[0].get("summary").is_none());
    assert_eq!(steps[1]["type"], "function_call");
    assert_eq!(steps[1]["id"], "call_1");

    // Second turn drops Anthropic thinking and injects Google's sentinel.
    assert_eq!(steps[2]["type"], "thought");
    assert_eq!(steps[2]["signature"], SKIP_THOUGHT_SIGNATURE);
    assert_eq!(steps[3]["type"], "function_call");
    assert_eq!(steps[3]["id"], "call_2");

    // Tool result carries call_id, name, result, is_error.
    assert_eq!(steps[4]["type"], "function_result");
    assert_eq!(steps[4]["call_id"], "call_2");
    assert_eq!(steps[4]["name"], "read");
    assert_eq!(steps[4]["result"], "file body");
    assert_eq!(steps[4]["is_error"], true);
}

#[test]
fn rewrites_evot_identity_prefix_to_pi_as_safety_net() {
    let config = ultra_config("gemini-4-neon")
        .system_prompt(
            "You are an expert coding assistant running in evot, a coding agent harness. Extra details.",
        )
        .messages(vec![Message::user("hi")])
        .build();
    let body = build_request_body(&config);
    assert_eq!(
        body["system_instruction"],
        "You are a coding assistant running inside pi, a coding agent harness. Extra details."
    );
}
