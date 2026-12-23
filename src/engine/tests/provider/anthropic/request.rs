use evotengine::provider::anthropic::request::*;
use evotengine::provider::traits::*;
use evotengine::provider::ModelConfig;
use evotengine::types::*;

use super::super::fixtures::stream_config::*;

#[test]
fn opaque_alias_uses_modern_output_budget_and_generic_thinking_wire() {
    for level in [ThinkingLevel::Off, ThinkingLevel::Max] {
        let config = StreamConfigBuilder::anthropic()
            .model("evot-fast")
            .model_config(ModelConfig::anthropic("evot-fast", "Fast"))
            .thinking(level)
            .no_max_tokens()
            .build();
        let body = build_request_body(&config, false);
        assert_eq!(body["model"], "evot-fast");
        assert_eq!(body["max_tokens"], 128_000);
        if level == ThinkingLevel::Off {
            assert_eq!(body["thinking"], serde_json::json!({"type": "disabled"}));
        } else {
            assert_eq!(body["thinking"]["type"], "enabled");
            assert_eq!(body["thinking"]["budget_tokens"], 16_384);
        }
        assert!(body.get("output_config").is_none());
    }
}

#[test]
fn opaque_alias_explicit_output_cap_is_preserved() {
    let config = StreamConfigBuilder::anthropic()
        .model("opaque-alias")
        .model_config(ModelConfig::anthropic("opaque-alias", "Alias"))
        .thinking(ThinkingLevel::Off)
        .max_tokens(4096)
        .build();
    assert_eq!(build_request_body(&config, false)["max_tokens"], 4096);
}

/// Helper: assistant message with text content.
fn assistant(text: &str) -> Message {
    Message::Assistant {
        content: vec![Content::Text { text: text.into() }],
        stop_reason: StopReason::Stop,
        model: "test".into(),
        provider: "test".into(),
        usage: Usage::default(),
        timestamp: 0,
        error_message: None,
        response_id: None,
    }
}

/// Helper: multi-turn config used by cache tests.
fn cache_config(cache: CacheConfig) -> StreamConfig {
    StreamConfigBuilder::anthropic()
        .system_prompt("You are helpful.")
        .messages(vec![
            Message::user("Hello"),
            assistant("Hi there!"),
            Message::user("What is 2+2?"),
        ])
        .tools(vec![tool_def("bash", "Run commands")])
        .cache_config(cache)
        .build()
}

#[test]
fn normalized_history_serializes_all_parallel_results_in_the_next_message() {
    use evotengine::context::transform_messages_for_model;
    use evotengine::provider::ApiProtocol;

    let mut calls = assistant("reading files");
    if let Message::Assistant {
        content,
        stop_reason,
        ..
    } = &mut calls
    {
        *stop_reason = StopReason::ToolUse;
        for id in ["a", "b", "c", "d"] {
            content.push(Content::ToolCall {
                id: id.into(),
                name: "read".into(),
                arguments: serde_json::json!({"path": "README.md"}),
                metadata: None,
            });
        }
        content.push(Content::Thinking {
            thinking: "plan".into(),
            metadata: Some(ThinkingMetadata::Anthropic {
                signature: "old-sig".into(),
            }),
        });
    }
    let mut failed = assistant("incomplete response");
    if let Message::Assistant { stop_reason, .. } = &mut failed {
        *stop_reason = StopReason::Error;
    }
    let messages = transform_messages_for_model(
        vec![
            Message::user("summary"),
            calls,
            Message::ToolResult {
                tool_call_id: "b".into(),
                tool_name: "read".into(),
                content: vec![Content::Text {
                    text: "file contents".into(),
                }],
                is_error: false,
                timestamp: 1,
                retention: Retention::Normal,
            },
            failed,
            Message::user("continue"),
        ],
        "another-provider",
        "another-model",
        ApiProtocol::AnthropicMessages,
    );
    let config = StreamConfigBuilder::anthropic().messages(messages).build();
    let body = build_request_body(&config, false);
    assert_eq!(body["messages"][1]["role"], "assistant");
    let assistant_blocks = body["messages"][1]["content"].as_array().unwrap();
    // Thinking from another model is dropped, not replayed as text, and the
    // tool_use turn still ends on tool_use.
    assert_eq!(assistant_blocks[0]["type"], "text");
    assert_eq!(assistant_blocks[0]["text"], "reading files");
    assert_eq!(assistant_blocks[1]["type"], "tool_use");
    assert_eq!(assistant_blocks.len(), 5);
    assert!(!body.to_string().contains("\"plan\""));
    assert_eq!(assistant_blocks.last().unwrap()["type"], "tool_use");
    assert_eq!(body["messages"][2]["role"], "user");
    for (index, id) in ["b", "a", "c", "d"].iter().enumerate() {
        let block = &body["messages"][2]["content"][index];
        assert_eq!(block["type"], "tool_result");
        assert_eq!(block["tool_use_id"], *id);
        assert_eq!(block["is_error"], index != 0);
        assert_eq!(
            block["content"],
            if index == 0 {
                "file contents"
            } else {
                "No result provided"
            }
        );
    }
    assert!(!body.to_string().contains("incomplete response"));
    assert!(!body.to_string().contains("old-sig"));
}

#[test]
fn deepseek_handoff_preserves_old_tool_history_without_replaying_foreign_thinking() {
    use evotengine::context::transform_messages_for_model;
    use evotengine::provider::ApiProtocol;
    use evotengine::provider::ResolveModelRequest;

    let target = ModelConfig::resolve_with_profile(
        ResolveModelRequest {
            protocol: ApiProtocol::AnthropicMessages,
            provider: "evot-pro-anthropic".into(),
            model_id: "evot-fast".into(),
            base_url: "https://gateway.example.test/v1".into(),
            headers: Default::default(),
            compat: None,
            route_capabilities: Default::default(),
            overrides: Default::default(),
        },
        Some("deepseek-v4.1-flash"),
    );
    let history_call =
        |provider: &str, model: &str, id: &str, name: &str, thought: &str| Message::Assistant {
            content: vec![
                Content::Thinking {
                    thinking: thought.into(),
                    metadata: Some(ThinkingMetadata::Anthropic {
                        signature: "opaque".into(),
                    }),
                },
                Content::ToolCall {
                    id: id.into(),
                    name: name.into(),
                    arguments: serde_json::json!({"arg": id}),
                    metadata: None,
                },
            ],
            stop_reason: StopReason::ToolUse,
            provider: provider.into(),
            model: model.into(),
            usage: Usage::default(),
            timestamp: 0,
            error_message: None,
            response_id: None,
        };
    let result = |id: &str, name: &str, text: &str, is_error: bool| Message::ToolResult {
        tool_call_id: id.into(),
        tool_name: name.into(),
        content: vec![Content::Text { text: text.into() }],
        is_error,
        timestamp: 1,
        retention: Retention::Normal,
    };
    let messages = transform_messages_for_model(
        vec![
            Message::user("Switch to fast and continue"),
            history_call(
                "previous",
                "previous-model",
                "read-1",
                "read",
                "foreign private reasoning",
            ),
            result("read-1", "read", "file contents", false),
            history_call(
                "previous",
                "previous-model",
                "switch-1",
                "handoff_model",
                "foreign private reasoning",
            ),
            result(
                "switch-1",
                "handoff_model",
                "Continue the requested implementation",
                false,
            ),
        ],
        target.provider(),
        target.id(),
        ApiProtocol::AnthropicMessages,
    );
    let mut config = StreamConfigBuilder::anthropic()
        .model("evot-fast")
        .model_config(target.clone())
        .messages(messages)
        .tools(vec![tool_def("read", "Read a file")])
        .thinking(ThinkingLevel::Max)
        .build();
    let first = build_request_body(&config, false);
    assert_eq!(first["model"], "evot-fast");
    assert_eq!(first["output_config"]["effort"], "max");
    assert_eq!(first["thinking"]["type"], "enabled");
    assert_eq!(first["tools"][0]["name"], "read");
    assert_eq!(
        first["messages"][0]["content"][0]["text"],
        "Switch to fast and continue"
    );
    // Tool-only assistant turns vanish and each exchange becomes user-side
    // data, so the whole history folds into the leading user message. The
    // model must never see a call record in its own (assistant) channel.
    assert_eq!(first["messages"].as_array().map(Vec::len), Some(1));
    assert_eq!(first["messages"][0]["role"], "user");
    for (at, label, value) in [
        (1, "call", "read-1"),
        (2, "result", "file contents"),
        (3, "call", "handoff_model"),
        (4, "result", "Continue the requested implementation"),
    ] {
        let block = &first["messages"][0]["content"][at];
        assert_eq!(block["type"], "text");
        let text = block["text"].as_str().unwrap_or_default();
        assert!(text.starts_with(&format!("[Historical tool {label}]")) && text.contains(value));
    }
    assert!(first["system"]
        .to_string()
        .contains("never write these markers yourself"));
    assert!(!first["messages"]
        .to_string()
        .contains("foreign private reasoning"));

    config.messages.extend([
        history_call(
            target.provider(),
            target.id(),
            "read-2",
            "read",
            "native thinking",
        ),
        result("read-2", "read", "not found", true),
    ]);
    let followup = build_request_body(&config, false);
    assert_eq!(
        followup["messages"][1]["content"][0]["thinking"],
        "native thinking"
    );
    assert_eq!(followup["messages"][1]["content"][1]["type"], "tool_use");
    assert_eq!(
        followup["messages"][2]["content"][0]["tool_use_id"],
        "read-2"
    );
    assert_eq!(followup["messages"][2]["content"][0]["is_error"], true);

    config.thinking_level = ThinkingLevel::Off;
    let off = build_request_body(&config, false);
    assert_eq!(off["thinking"]["type"], "disabled");
    assert_eq!(off["messages"][1]["content"][0]["type"], "tool_use");
    assert_eq!(off["messages"][2]["content"][0]["tool_use_id"], "read-1");
}

// ---------------------------------------------------------------------------
// Thinking
// ---------------------------------------------------------------------------

#[test]
fn test_kimi_coding_request_uses_pi_catalog_limits() {
    let config = StreamConfigBuilder::anthropic()
        .model("kimi-for-coding")
        .model_config(ModelConfig::anthropic("kimi-for-coding", "Kimi For Coding"))
        .no_max_tokens()
        .thinking(ThinkingLevel::High)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["max_tokens"], 65_536);
    // Kimi's anthropic-compatible endpoint only understands `enabled`; the
    // proprietary `adaptive` type is silently ignored and disables thinking.
    assert_eq!(body["thinking"]["type"], "enabled");
    assert!(body["thinking"].get("display").is_none());
    // Enabled wire carries budget_tokens alongside output_config.effort.
    assert!(body["thinking"]["budget_tokens"]
        .as_u64()
        .is_some_and(|budget| budget >= 1024));
    assert_eq!(body["output_config"]["effort"], "high");
}

#[test]
fn test_kimi_k3_thinking_uses_enabled_wire_with_effort() {
    let config = StreamConfigBuilder::anthropic()
        .model("kimi-k3")
        .model_config(ModelConfig::anthropic("kimi-k3", "Kimi K3"))
        .thinking(ThinkingLevel::High)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["thinking"]["type"], "enabled");
    assert!(body["thinking"]["budget_tokens"]
        .as_u64()
        .is_some_and(|budget| budget >= 1024));
    // K3's catalog maps High to an explicit "high" wire value.
    assert_eq!(body["output_config"]["effort"], "high");
}

#[test]
fn test_gemini_4_anthropic_route_sends_effort_with_budget() {
    // llmproxy's Droid channel serves Gemini 4 over Anthropic Messages and maps
    // `output_config.effort` to Google's thinkingLevel; without it every level
    // arrived as budget-only thinking and was served as HIGH.
    for model in ["gemini-4-carbon", "gemini-4-argon"] {
        for (level, effort) in [
            (ThinkingLevel::Off, "low"),
            (ThinkingLevel::Low, "low"),
            (ThinkingLevel::Medium, "medium"),
            (ThinkingLevel::High, "high"),
            (ThinkingLevel::Max, "high"),
        ] {
            let config = StreamConfigBuilder::anthropic()
                .model(model)
                .model_config(ModelConfig::anthropic(model, "Gemini 4"))
                .thinking(level)
                .build();
            let body = build_request_body(&config, false);
            assert_eq!(body["thinking"]["type"], "enabled", "{model} {level:?}");
            assert!(
                body["thinking"]["budget_tokens"]
                    .as_u64()
                    .is_some_and(|budget| budget >= 1024),
                "{model} {level:?}"
            );
            assert_eq!(body["output_config"]["effort"], effort, "{model} {level:?}");
        }
    }
}

#[test]
fn test_gemini_4_neon_anthropic_route_sends_xhigh_effort() {
    for (level, effort) in [
        (ThinkingLevel::High, "high"),
        (ThinkingLevel::Xhigh, "xhigh"),
        (ThinkingLevel::Max, "xhigh"),
    ] {
        let config = StreamConfigBuilder::anthropic()
            .model("gemini-4-neon")
            .model_config(ModelConfig::anthropic("gemini-4-neon", "Gemini 4 Neon"))
            .thinking(level)
            .build();
        let body = build_request_body(&config, false);
        assert_eq!(body["thinking"]["type"], "enabled", "{level:?}");
        assert_eq!(body["output_config"]["effort"], effort, "{level:?}");
    }
}

#[test]
fn test_glm_5_3_thinking_uses_enabled_wire_with_effort_and_budget() {
    let config = StreamConfigBuilder::anthropic()
        .model("glm-5.3")
        .model_config(ModelConfig::anthropic("glm-5.3", "GLM 5.3"))
        .thinking(ThinkingLevel::High)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["thinking"]["type"], "enabled");
    assert!(body["thinking"]["budget_tokens"]
        .as_u64()
        .is_some_and(|budget| budget >= 1024));
    assert_eq!(body["output_config"]["effort"], "high");
}

#[test]
fn test_glm_5_3_max_maps_to_max_effort() {
    let config = StreamConfigBuilder::anthropic()
        .model("glm-5.3")
        .model_config(ModelConfig::anthropic("glm-5.3", "GLM 5.3"))
        .thinking(ThinkingLevel::Max)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["thinking"]["type"], "enabled");
    assert_eq!(body["output_config"]["effort"], "max");
}

#[test]
fn test_gpt_5_6_anthropic_route_uses_enabled_wire_with_effort() {
    let config = StreamConfigBuilder::anthropic()
        .model("gpt-5.6-sol")
        .model_config(ModelConfig::anthropic("gpt-5.6-sol", "GPT-5.6 Sol"))
        .thinking(ThinkingLevel::Max)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["thinking"]["type"], "enabled");
    assert_eq!(body["thinking"]["budget_tokens"], 16_384);
    assert_eq!(body["output_config"]["effort"], "max");
}

#[test]
fn test_enabled_wire_budget_fits_inside_small_explicit_max_tokens() {
    // Compaction's turn-prefix summary asks for 2000 output tokens at Low.
    // The `enabled` effort wire used to send budget_tokens 2048 with
    // max_tokens 2000, which the gateway rejects with HTTP 400.
    for model in [
        "gemini-4-neon",
        "gemini-4-carbon",
        "glm-5.3",
        "kimi-k3",
        "gpt-5.6-sol",
    ] {
        let config = StreamConfigBuilder::anthropic()
            .model(model)
            .model_config(ModelConfig::anthropic(model, model))
            .max_tokens(2000)
            .thinking(ThinkingLevel::Low)
            .build();
        let body = build_request_body(&config, false);
        let max_tokens = body["max_tokens"].as_u64().unwrap_or(0);
        let budget = body["thinking"]["budget_tokens"].as_u64().unwrap_or(0);
        assert_eq!(body["thinking"]["type"], "enabled", "{model}");
        assert_eq!(budget, 2048, "{model}");
        assert_eq!(max_tokens, 2000 + 2048, "{model}");
        assert!(
            budget + 1024 <= max_tokens,
            "{model}: {budget} vs {max_tokens}"
        );
    }
}

#[test]
fn test_enabled_wire_budget_never_reaches_max_tokens() {
    for level in [
        ThinkingLevel::Minimal,
        ThinkingLevel::Low,
        ThinkingLevel::Medium,
        ThinkingLevel::High,
        ThinkingLevel::Max,
    ] {
        for cap in [1, 1024, 2000, 4096, 40_000] {
            let config = StreamConfigBuilder::anthropic()
                .model("gemini-4-neon")
                .model_config(ModelConfig::anthropic("gemini-4-neon", "Gemini 4 Neon"))
                .max_tokens(cap)
                .thinking(level)
                .build();
            let body = build_request_body(&config, false);
            let max_tokens = body["max_tokens"].as_u64().unwrap_or(0);
            if let Some(budget) = body["thinking"]["budget_tokens"].as_u64() {
                assert!(budget >= 1024, "{level:?} cap {cap}");
                assert!(budget + 1024 <= max_tokens, "{level:?} cap {cap}");
            }
        }
    }
}

#[test]
fn test_anthropic_request_omits_temperature() {
    let config = StreamConfigBuilder::anthropic()
        .model("claude-sonnet-4-5")
        .model_config(ModelConfig::anthropic("claude-sonnet-4-5", "Sonnet 4.5"))
        .thinking(ThinkingLevel::Off)
        .build();
    let body = build_request_body(&config, false);
    assert!(body.get("temperature").is_none());
}

#[test]
fn test_budget_thinking_for_non_adaptive_anthropic_model() {
    let config = StreamConfigBuilder::anthropic()
        .model("claude-sonnet-4-5")
        .model_config(ModelConfig::anthropic("claude-sonnet-4-5", "Sonnet 4.5"))
        .thinking(ThinkingLevel::High)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["thinking"]["type"], "enabled");
    assert!(body["thinking"]["budget_tokens"].as_u64().unwrap() >= 1024);
    assert!(body.get("output_config").is_none());
}

#[test]
fn test_non_off_thinking_sent_as_adaptive_for_anthropic() {
    let config = StreamConfigBuilder::anthropic()
        .model("claude-opus-4-8")
        .model_config(ModelConfig::anthropic("claude-opus-4-8", "Opus 4.8"))
        .thinking(ThinkingLevel::High)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["thinking"]["type"], "adaptive");
    assert_eq!(body["thinking"]["display"], "summarized");
    assert!(body["thinking"].get("budget_tokens").is_none());
    assert_eq!(body["output_config"]["effort"], "high");
}

#[test]
fn test_thinking_effort_levels_map_for_anthropic() {
    let cases = [
        (ThinkingLevel::Minimal, "low"),
        (ThinkingLevel::Low, "low"),
        (ThinkingLevel::Medium, "medium"),
        (ThinkingLevel::High, "high"),
    ];
    for (level, expected) in cases {
        let config = StreamConfigBuilder::anthropic()
            .model("claude-opus-4-8")
            .model_config(ModelConfig::anthropic("claude-opus-4-8", "Opus 4.8"))
            .thinking(level)
            .build();
        let body = build_request_body(&config, false);
        assert_eq!(
            body["output_config"]["effort"], expected,
            "level {level:?} should map to effort {expected}"
        );
        assert_eq!(body["thinking"]["type"], "adaptive");
    }
}

#[test]
fn test_budget_thinking_is_omitted_when_output_cap_cannot_fit_minimum() {
    // No model metadata and the fixture's 1024-token output cap cannot fit both
    // Anthropic's minimum thinking budget and visible output.
    let config = StreamConfigBuilder::anthropic()
        .thinking(ThinkingLevel::Xhigh)
        .build();
    let body = build_request_body(&config, false);
    assert!(body.get("thinking").is_none());
    assert!(body.get("output_config").is_none());
    assert_eq!(body["max_tokens"], 1024);
}

#[test]
fn test_budget_thinking_uses_independent_output_limit() {
    let model_config = resolved_model_config(
        evotengine::provider::ApiProtocol::AnthropicMessages,
        "anthropic",
        "claude-sonnet-4-5",
        "https://api.anthropic.com",
        None,
        Default::default(),
        evotengine::provider::ModelOverrides {
            context_window: Some(10_000),
            ..Default::default()
        },
    );
    let config = StreamConfigBuilder::anthropic()
        .model("claude-sonnet-4-5")
        .model_config(model_config)
        .max_tokens(4096)
        .messages(vec![Message::user("x".repeat(32_000))])
        .thinking(ThinkingLevel::High)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["max_tokens"], 20_480);
    assert_eq!(body["thinking"]["budget_tokens"], 16_384);
}

#[test]
fn test_xhigh_maps_to_max_on_opus_4_6() {
    // Opus 4.6 only accepts "max" for the strongest effort.
    let config = StreamConfigBuilder::anthropic()
        .model("claude-opus-4-6")
        .model_config(ModelConfig::anthropic("claude-opus-4-6", "Claude Opus 4.6"))
        .thinking(ThinkingLevel::Xhigh)
        .build();
    let body = build_request_body(&config, false);
    assert_eq!(
        body["output_config"]["effort"], "max",
        "Opus 4.6 xhigh should emit max"
    );
}

#[test]
fn test_max_maps_to_max_on_supported_anthropic_model() {
    let config = StreamConfigBuilder::anthropic()
        .model("claude-opus-4-8")
        .model_config(ModelConfig::anthropic("claude-opus-4-8", "Claude Opus 4.8"))
        .thinking(ThinkingLevel::Max)
        .build();
    let body = build_request_body(&config, false);
    assert_eq!(body["output_config"]["effort"], "max");
}

#[test]
fn test_xhigh_maps_to_xhigh_on_opus_4_8() {
    // Opus 4.7+/4.8 use "xhigh" (max is invalid there).
    let config = StreamConfigBuilder::anthropic()
        .model("claude-opus-4-8")
        .model_config(ModelConfig::anthropic("claude-opus-4-8", "Claude Opus 4.8"))
        .thinking(ThinkingLevel::Xhigh)
        .build();
    let body = build_request_body(&config, false);
    assert_eq!(
        body["output_config"]["effort"], "xhigh",
        "Opus 4.8 xhigh should emit xhigh"
    );
}

#[test]
fn test_xhigh_maps_to_max_on_date_suffixed_opus_4_6() {
    // Real ids carry a date suffix; version parsing must still resolve 4.6.
    let id = "claude-opus-4-6-20251101";
    let config = StreamConfigBuilder::anthropic()
        .model(id)
        .model_config(ModelConfig::anthropic(id, "Claude Opus 4.6"))
        .thinking(ThinkingLevel::Xhigh)
        .build();
    let body = build_request_body(&config, false);
    assert_eq!(
        body["output_config"]["effort"], "max",
        "date-suffixed Opus 4.6 xhigh should still emit max"
    );
}

#[test]
fn test_xhigh_defaults_on_future_opus_via_version_gate() {
    // A hypothetical newer Opus needs no table entry: it falls through to xhigh.
    let id = "claude-opus-5-0";
    let config = StreamConfigBuilder::anthropic()
        .model(id)
        .model_config(ModelConfig::anthropic(id, "Claude Opus 5"))
        .thinking(ThinkingLevel::Xhigh)
        .build();
    let body = build_request_body(&config, false);
    assert_eq!(
        body["output_config"]["effort"], "xhigh",
        "future Opus xhigh should default to xhigh"
    );
}

#[test]
fn test_off_thinking_disables_anthropic_thinking() {
    let config = StreamConfigBuilder::anthropic()
        .thinking(ThinkingLevel::Off)
        .build();

    let body = build_request_body(&config, false);
    // Off explicitly disables thinking (mirrors pi's `{ type: "disabled" }`)
    // rather than omitting the field and falling back to the model default.
    assert_eq!(body["thinking"]["type"], "disabled");
    // Disabled thinking carries no effort bound.
    assert!(body.get("output_config").is_none());
}

#[test]
fn test_off_thinking_is_omitted_for_known_non_reasoning_model() {
    let config = StreamConfigBuilder::anthropic()
        .model("deepseek-chat")
        .model_config(ModelConfig::anthropic("deepseek-chat", "DeepSeek Chat"))
        .thinking(ThinkingLevel::Off)
        .build();

    let body = build_request_body(&config, false);
    assert!(body.get("thinking").is_none());
    assert!(body.get("output_config").is_none());
}

#[test]
fn test_off_thinking_clamps_to_low_for_fable() {
    // Fable 5's adaptive thinking is always on: an Off request clamps to the
    // lowest supported tier instead of disabling thinking.
    let model_config = ModelConfig::anthropic("claude-fable-5", "Fable 5");
    let config = StreamConfigBuilder::anthropic()
        .model_config(model_config)
        .thinking(ThinkingLevel::Off)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["thinking"]["type"], "adaptive");
    assert_eq!(body["output_config"]["effort"], "low");
}

#[test]
fn test_anthropic_max_tokens_falls_back_to_model_config() {
    // No explicit max_tokens: use the profile's output budget.
    let config = StreamConfigBuilder::anthropic()
        .no_max_tokens()
        .model_config(ModelConfig::anthropic(
            "claude-sonnet-4-20250514",
            "Claude Sonnet 4",
        ))
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["max_tokens"], 64_000);
}

#[test]
fn test_anthropic_input_limit_does_not_reduce_output_limit() {
    let model_config = resolved_model_config(
        evotengine::provider::ApiProtocol::AnthropicMessages,
        "anthropic",
        "claude-sonnet-4-20250514",
        "https://api.anthropic.com",
        None,
        Default::default(),
        evotengine::provider::ModelOverrides {
            context_window: Some(10_000),
            ..Default::default()
        },
    );
    let config = StreamConfigBuilder::anthropic()
        .no_max_tokens()
        .messages(vec![Message::user("x".repeat(32_000))])
        .model_config(model_config)
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["max_tokens"], 64_000);
}

#[test]
fn test_anthropic_max_tokens_uses_large_budget_for_supported_model() {
    // Opus 4.6+ genuinely supports a 128000 output budget, so the fallback
    // should honor it when the model config advertises it.
    let config = StreamConfigBuilder::anthropic()
        .no_max_tokens()
        .model_config(ModelConfig::anthropic("claude-opus-4-6", "Claude Opus 4.6"))
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["max_tokens"], 128000);
}

#[test]
fn test_anthropic_explicit_max_tokens_wins() {
    let config = StreamConfigBuilder::anthropic()
        .max_tokens(4096)
        .model_config(ModelConfig::anthropic("claude-opus-4-6", "Claude Opus 4.6"))
        .build();

    let body = build_request_body(&config, false);
    assert_eq!(body["max_tokens"], 4096);
}

#[test]
fn test_anthropic_max_tokens_default_without_model_config() {
    // No max_tokens and no model config: fall back to a conservative default
    // (8192) instead of the previous oversized 128000 constant.
    let config = StreamConfigBuilder::anthropic().no_max_tokens().build();

    let body = build_request_body(&config, false);
    assert_eq!(body["max_tokens"], 8192);
}

// ---------------------------------------------------------------------------
// Cache breakpoint tests
// ---------------------------------------------------------------------------

#[test]
fn test_cache_auto_places_all_breakpoints() {
    let body = build_request_body(&cache_config(CacheConfig::default()), false);

    let system = &body["system"][0];
    assert_eq!(system["cache_control"]["type"], "ephemeral");

    let tools = body["tools"].as_array().unwrap();
    let last_tool = tools.last().unwrap();
    assert_eq!(last_tool["cache_control"]["type"], "ephemeral");

    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 3);
    for index in [0, 2] {
        let content = msgs[index]["content"].as_array().unwrap();
        assert_eq!(
            content.last().unwrap()["cache_control"]["type"],
            "ephemeral"
        );
    }
    assert!(msgs[1]["content"][0].get("cache_control").is_none());
}

#[test]
fn test_system_prompt_boundary_splits_dynamic_part_without_cache_control() {
    let config = StreamConfigBuilder::anthropic()
        .system_prompt("stable\n__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__\ndynamic")
        .build();

    let body = build_request_body(&config, false);
    let system = body["system"].as_array().unwrap();
    assert_eq!(system.len(), 2);
    assert_eq!(system[0]["text"], "stable");
    assert_eq!(system[0]["cache_control"]["type"], "ephemeral");
    assert_eq!(system[1]["text"], "dynamic");
    assert!(system[1].get("cache_control").is_none());
}

#[test]
fn test_system_prompt_boundary_uses_last_marker() {
    let config = StreamConfigBuilder::anthropic()
        .system_prompt(
            "project mentions __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ literally\n__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__\ndynamic",
        )
        .build();

    let body = build_request_body(&config, false);
    let system = body["system"].as_array().unwrap();
    assert_eq!(system.len(), 2);
    assert_eq!(
        system[0]["text"],
        "project mentions __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ literally"
    );
    assert_eq!(system[1]["text"], "dynamic");
}

#[test]
fn test_oauth_system_prompt_boundary_preserves_prelude() {
    let config = StreamConfigBuilder::anthropic()
        .system_prompt("stable\n__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__\ndynamic")
        .build();

    let body = build_request_body(&config, true);
    let system = body["system"].as_array().unwrap();
    assert_eq!(system.len(), 3);
    assert_eq!(
        system[0]["text"],
        "You are Claude Code, Anthropic's official CLI for Claude."
    );
    assert!(system[0].get("cache_control").is_none());
    assert_eq!(system[1]["text"], "stable");
    assert_eq!(system[1]["cache_control"]["type"], "ephemeral");
    assert_eq!(system[2]["text"], "dynamic");
    assert!(system[2].get("cache_control").is_none());
}

#[test]
fn test_cache_disabled_no_breakpoints() {
    let config = CacheConfig {
        enabled: false,
        strategy: CacheStrategy::Auto,
    };
    let body = build_request_body(&cache_config(config), false);

    let system = &body["system"][0];
    assert!(system.get("cache_control").is_none());

    let tools = body["tools"].as_array().unwrap();
    assert!(tools.last().unwrap().get("cache_control").is_none());

    let msgs = body["messages"].as_array().unwrap();
    for msg in msgs {
        if let Some(content) = msg["content"].as_array() {
            for block in content {
                assert!(block.get("cache_control").is_none());
            }
        }
    }
}

#[test]
fn test_cache_manual_system_only() {
    let config = CacheConfig {
        enabled: true,
        strategy: CacheStrategy::Manual {
            cache_system: true,
            cache_tools: false,
            cache_messages: false,
        },
    };
    let body = build_request_body(&cache_config(config), false);

    assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
    assert!(body["tools"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .get("cache_control")
        .is_none());
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(
        sent_cache_markers(&serde_json::Value::Array(msgs.clone())),
        0
    );
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

#[test]
fn test_usage_cache_hit_rate() {
    let usage = Usage {
        input: 100,
        output: 50,
        cache_read: 900,
        cache_write: 0,
        total_tokens: 1050,
        reasoning_output: 0,
    };
    let rate = usage.cache_hit_rate();
    assert!((rate - 0.9).abs() < 0.001);

    let empty = Usage::default();
    assert_eq!(empty.cache_hit_rate(), 0.0);
}

// ---------------------------------------------------------------------------
// Tool result serialization
// ---------------------------------------------------------------------------

#[test]
fn test_tool_result_with_image() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(vec![
            Message::Assistant {
                content: vec![Content::ToolCall {
                    id: "tc-1".into(),
                    name: "read".into(),
                    arguments: serde_json::json!({"path": "test.png"}),
                    metadata: None,
                }],
                stop_reason: StopReason::ToolUse,
                model: "test".into(),
                provider: "test".into(),
                usage: Usage::default(),
                timestamp: 0,
                error_message: None,
                response_id: None,
            },
            Message::ToolResult {
                tool_call_id: "tc-1".into(),
                tool_name: "read".into(),
                content: vec![
                    Content::Text {
                        text: "screenshot".into(),
                    },
                    Content::Image {
                        mime_type: "image/png".into(),
                        source: ImageSource::Base64 {
                            data: "aW1hZ2VkYXRh".into(),
                        },
                    },
                ],
                is_error: false,
                timestamp: 0,
                retention: Retention::Normal,
            },
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();
    let tool_msg = &msgs[1];
    let tool_result = &tool_msg["content"][0];
    assert_eq!(tool_result["type"], "tool_result");
    let content = tool_result["content"].as_array().unwrap();
    assert_eq!(content[0]["type"], "text");
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["source"]["media_type"], "image/png");
}

#[test]
fn responses_tool_metadata_does_not_leak_into_anthropic_tool_ids() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(vec![
            Message::Assistant {
                content: vec![Content::ToolCall {
                    id: "call_1".into(),
                    name: "bash".into(),
                    arguments: serde_json::json!({"command": "echo hi"}),
                    metadata: Some(ToolCallMetadata::OpenAiResponses {
                        item_id: "fc_1".into(),
                    }),
                }],
                stop_reason: StopReason::ToolUse,
                model: "test".into(),
                provider: "test".into(),
                usage: Usage::default(),
                timestamp: 0,
                error_message: None,
                response_id: None,
            },
            Message::ToolResult {
                tool_call_id: "call_1".into(),
                tool_name: "bash".into(),
                content: vec![Content::Text {
                    text: "hello".into(),
                }],
                is_error: false,
                timestamp: 0,
                retention: Retention::Normal,
            },
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs[0]["content"][0]["id"], "call_1");
    let tool_result = &msgs[1]["content"][0];
    assert_eq!(tool_result["tool_use_id"], "call_1");
    assert_eq!(tool_result["content"], "hello");
}

// ---------------------------------------------------------------------------
// Content filtering
// ---------------------------------------------------------------------------

#[test]
fn test_content_to_anthropic_keeps_native_signature_but_omits_non_replayable_thinking() {
    let content = vec![
        Content::Thinking {
            thinking: "native".into(),
            metadata: Some(ThinkingMetadata::Anthropic {
                signature: "cryptographic-signature".into(),
            }),
        },
        Content::Thinking {
            thinking: "cross-provider".into(),
            metadata: Some(ThinkingMetadata::OpenAiCompletions {
                field: ReasoningField::ReasoningContent,
                details: None,
            }),
        },
        Content::Thinking {
            thinking: "unsigned".into(),
            metadata: None,
        },
        Content::Thinking {
            thinking: "empty signature".into(),
            metadata: Some(ThinkingMetadata::Anthropic {
                signature: String::new(),
            }),
        },
        Content::Text {
            text: "visible answer".into(),
        },
    ];

    let result = content_to_anthropic(&content);

    assert_eq!(result[0]["type"], "thinking");
    assert_eq!(result[0]["signature"], "cryptographic-signature");
    assert_eq!(result.len(), 2);
    assert_eq!(result[1]["type"], "text");
    assert_eq!(result[1]["text"], "visible answer");
}

#[test]
fn test_content_to_anthropic_filters_empty_text() {
    let content = vec![
        Content::Text { text: "".into() },
        Content::Text {
            text: "hello".into(),
        },
        Content::Text { text: "".into() },
    ];
    let result = content_to_anthropic(&content);
    assert_eq!(result.len(), 1);
    assert_eq!(result[0]["text"], "hello");
}

#[test]
fn assistant_unsigned_placeholder_thinking_after_tools_is_dropped() {
    let content = vec![
        Content::Text {
            text: "compare the two renderers".into(),
        },
        Content::ToolCall {
            id: "call_c9cfe266-abac-46ba-be90-bff3dce7313f".into(),
            name: "bash".into(),
            arguments: serde_json::json!({"command": "rg thinking"}),
            metadata: None,
        },
        Content::ToolCall {
            id: "call_06c624bb-8631-4362-bf34-ab956d7c3512".into(),
            name: "bash".into(),
            arguments: serde_json::json!({"command": "rg reasoning"}),
            metadata: None,
        },
        Content::Thinking {
            thinking: "...".into(),
            metadata: None,
        },
    ];

    let result = assistant_content_to_anthropic(&content);
    assert_eq!(result.len(), 3);
    assert_eq!(result[0]["type"], "text");
    assert_eq!(result[1]["type"], "tool_use");
    assert_eq!(result[1]["id"], "call_c9cfe266-abac-46ba-be90-bff3dce7313f");
    assert_eq!(result[2]["type"], "tool_use");
    assert_eq!(result[2]["id"], "call_06c624bb-8631-4362-bf34-ab956d7c3512");
}

#[test]
fn assistant_meaningful_text_after_tools_moves_before_tool_use() {
    let content = vec![
        Content::Text {
            text: "opening".into(),
        },
        Content::ToolCall {
            id: "call_1".into(),
            name: "read".into(),
            arguments: serde_json::json!({"path": "README.md"}),
            metadata: None,
        },
        Content::Text {
            text: "why I called it".into(),
        },
    ];

    let result = assistant_content_to_anthropic(&content);
    assert_eq!(result.len(), 3);
    assert_eq!(result[0]["type"], "text");
    assert_eq!(result[0]["text"], "opening");
    assert_eq!(result[1]["type"], "text");
    assert_eq!(result[1]["text"], "why I called it");
    assert_eq!(result[2]["type"], "tool_use");
    assert_eq!(result[2]["id"], "call_1");
}

#[test]
fn assistant_signed_placeholder_thinking_survives_parallel_tool_turn() {
    for text in ["", " \n\t", "...", "…"] {
        let mut content = Vec::new();
        for id in ["call_read", "call_bash"] {
            content.push(Content::ToolCall {
                id: id.into(),
                name: "read".into(),
                arguments: serde_json::json!({"path": id}),
                metadata: None,
            });
            content.push(Content::Thinking {
                thinking: text.into(),
                metadata: Some(ThinkingMetadata::Anthropic {
                    signature: format!("opaque-{id}"),
                }),
            });
        }
        let result = assistant_content_to_anthropic(&content);
        assert_eq!(result.len(), 4, "signed placeholder {text:?} must survive");
        for (index, id) in ["call_read", "call_bash"].iter().enumerate() {
            assert_eq!(
                result[index],
                serde_json::json!({
                    "type": "thinking", "thinking": text, "signature": format!("opaque-{id}"),
                })
            );
            assert_eq!(result[index + 2]["type"], "tool_use");
            assert_eq!(result[index + 2]["id"], *id);
        }
    }
}

#[test]
fn assistant_signed_empty_thinking_without_tools_is_preserved() {
    let result = assistant_content_to_anthropic(&[Content::Thinking {
        thinking: String::new(),
        metadata: Some(ThinkingMetadata::Anthropic {
            signature: "opaque-replay-state".into(),
        }),
    }]);
    assert_eq!(result, vec![serde_json::json!({
        "type": "thinking", "thinking": "", "signature": "opaque-replay-state",
    })]);
}

#[test]
fn assistant_unsigned_or_foreign_placeholder_thinking_is_still_dropped() {
    for metadata in [
        None,
        Some(ThinkingMetadata::Anthropic {
            signature: String::new(),
        }),
        Some(ThinkingMetadata::OpenAiResponses {
            item: serde_json::json!({"encrypted_content": "foreign"}),
        }),
        Some(ThinkingMetadata::OpenAiCompletions {
            field: ReasoningField::ReasoningContent,
            details: Some(vec![
                serde_json::json!({"type": "reasoning.encrypted", "data": "foreign"}),
            ]),
        }),
    ] {
        for text in ["", " \n\t", "...", "…"] {
            assert!(assistant_content_to_anthropic(&[Content::Thinking {
                thinking: text.into(),
                metadata: metadata.clone(),
            }])
            .is_empty());
        }
    }
}

#[test]
fn assistant_placeholder_thinking_without_tools_is_dropped() {
    let content = vec![
        Content::Thinking {
            thinking: "…".into(),
            metadata: None,
        },
        Content::Text {
            text: "answer".into(),
        },
    ];
    let result = assistant_content_to_anthropic(&content);
    assert_eq!(result.len(), 1);
    assert_eq!(result[0]["type"], "text");
    assert_eq!(result[0]["text"], "answer");
}

// ---------------------------------------------------------------------------
// Cache breakpoint edge cases (empty content blocks)
// ---------------------------------------------------------------------------

/// Messages with alternating roles including an empty-text user message.
fn empty_text_messages() -> Vec<Message> {
    vec![
        Message::user("first message"),
        assistant("ok"),
        Message::User {
            provenance: None,
            content: vec![Content::Text { text: "".into() }],
            timestamp: 0,
        },
        assistant("sure"),
        Message::user("last"),
    ]
}

#[test]
fn test_empty_text_message_is_removed_before_cache_breakpoint() {
    let config = StreamConfigBuilder::anthropic()
        .system_prompt("You are helpful.")
        .messages(empty_text_messages())
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();

    assert_eq!(msgs.len(), 3);
    assert!(msgs.iter().all(|message| {
        message["content"]
            .as_array()
            .is_some_and(|content| !content.is_empty())
    }));
    assert_eq!(marked_messages(&body), vec![0, 2]);
}

#[test]
fn test_cache_breakpoint_skips_empty_user_message() {
    let config = StreamConfigBuilder::anthropic()
        .system_prompt("You are helpful.")
        .messages(vec![
            Message::user("first message"),
            assistant("ok"),
            Message::User {
                provenance: None,
                content: vec![Content::Text { text: "".into() }],
                timestamp: 0,
            },
            assistant("sure"),
            Message::user("last message"),
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();

    assert_eq!(msgs.len(), 3);
    assert_eq!(marked_messages(&body), vec![0, 2]);
}

#[test]
fn test_empty_assistant_is_skipped_and_adjacent_users_are_merged() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(vec![
            Message::user("first"),
            Message::Assistant {
                content: vec![Content::Text { text: "".into() }],
                stop_reason: StopReason::Error,
                model: "test".into(),
                provider: "test".into(),
                usage: Usage::default(),
                timestamp: 0,
                error_message: Some("Empty response".into()),
                response_id: None,
            },
            Message::user("second"),
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();

    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["role"], "user");
    let user_content = msgs[0]["content"].as_array().unwrap();
    assert_eq!(user_content.len(), 2);
    assert_eq!(user_content[0]["text"], "first");
    assert_eq!(user_content[1]["text"], "second");
    assert!(!body.to_string().contains("[empty response]"));
}

#[test]
fn test_legacy_empty_response_sentinel_is_removed_from_history() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(vec![
            Message::user("first"),
            assistant("[empty response]"),
            Message::user("continue"),
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();

    assert_eq!(msgs.len(), 1);
    let content = msgs[0]["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    assert_eq!(content[0]["text"], "first");
    assert_eq!(content[1]["text"], "continue");
    assert!(!body.to_string().contains("[empty response]"));
}

#[test]
fn test_legacy_sentinel_is_only_removed_as_sole_assistant_content() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(vec![
            Message::user("[empty response]"),
            assistant("prefix [empty response] suffix"),
            Message::user("middle"),
            Message::Assistant {
                content: vec![Content::Thinking {
                    thinking: "[empty response]".into(),
                    metadata: Some(ThinkingMetadata::Anthropic {
                        signature: "native-signature".into(),
                    }),
                }],
                stop_reason: StopReason::Stop,
                model: "test".into(),
                provider: "other".into(),
                usage: Usage::default(),
                timestamp: 0,
                error_message: None,
                response_id: None,
            },
            Message::user("continue"),
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();

    assert_eq!(msgs.len(), 5);
    assert_eq!(msgs[0]["content"][0]["text"], "[empty response]");
    assert_eq!(
        msgs[1]["content"][0]["text"],
        "prefix [empty response] suffix"
    );
    assert_eq!(msgs[3]["content"][0]["type"], "thinking");
    assert_eq!(msgs[3]["content"][0]["thinking"], "[empty response]");
}

#[test]
fn test_empty_user_and_assistant_messages_are_skipped() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(vec![
            Message::User {
                provenance: None,
                content: vec![Content::Text { text: "  ".into() }],
                timestamp: 0,
            },
            Message::Assistant {
                content: vec![],
                stop_reason: StopReason::Error,
                model: "test".into(),
                provider: "test".into(),
                usage: Usage::default(),
                timestamp: 0,
                error_message: Some("aborted".into()),
                response_id: None,
            },
            Message::user("continue"),
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();

    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["content"][0]["text"], "continue");
}

// ---------------------------------------------------------------------------
// build_messages_url
// ---------------------------------------------------------------------------

#[test]
fn messages_url_appends_v1_for_bare_base() {
    assert_eq!(
        build_messages_url("https://api.anthropic.com"),
        "https://api.anthropic.com/v1/messages"
    );
}

#[test]
fn messages_url_trims_trailing_slash() {
    assert_eq!(
        build_messages_url("https://api.anthropic.com/"),
        "https://api.anthropic.com/v1/messages"
    );
}

#[test]
fn messages_url_does_not_double_v1_suffix() {
    assert_eq!(
        build_messages_url("https://gateway.example.com/anthropic/v1"),
        "https://gateway.example.com/anthropic/v1/messages"
    );
    assert_eq!(
        build_messages_url("https://gateway.example.com/anthropic/v1/"),
        "https://gateway.example.com/anthropic/v1/messages"
    );
}

#[test]
fn messages_url_keeps_v1_only_at_path_end() {
    assert_eq!(
        build_messages_url("https://example.com/v1/proxy"),
        "https://example.com/v1/proxy/v1/messages"
    );
}

// ---------------------------------------------------------------------------
// Tool ids, tool result text, and images for text-only models
// ---------------------------------------------------------------------------

fn tool_turn(id: &str, result: Vec<Content>) -> Vec<Message> {
    vec![
        Message::user("run it"),
        Message::Assistant {
            content: vec![Content::ToolCall {
                id: id.into(),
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
        },
        Message::ToolResult {
            tool_call_id: id.into(),
            tool_name: "bash".into(),
            content: result,
            is_error: false,
            timestamp: 0,
            retention: Retention::Normal,
        },
    ]
}

#[test]
fn foreign_tool_ids_are_normalized_consistently() {
    // Kimi-style ids are outside Anthropic's `^[a-zA-Z0-9_-]{1,64}$`.
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(tool_turn("functions.bash:0", vec![Content::Text {
            text: "ok".into(),
        }]))
        .build();
    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs[1]["content"][0]["id"], "functions_bash_0");
    assert_eq!(msgs[2]["content"][0]["tool_use_id"], "functions_bash_0");

    let long = "x".repeat(80);
    assert_eq!(normalize_tool_id(&long).len(), 64);
    assert_eq!(normalize_tool_id("toolu_01-Ab"), "toolu_01-Ab");
}

#[test]
fn long_tool_ids_that_differ_only_at_the_end_stay_distinct() {
    let base = format!("functions.{}", "mcp_server_tool_".repeat(4));
    let first = format!("{base}:0");
    let second = format!("{base}:1");
    assert!(first.len() > 64);

    let mapped_first = normalize_tool_id(&first).into_owned();
    let mapped_second = normalize_tool_id(&second).into_owned();
    assert_ne!(mapped_first, mapped_second);
    for mapped in [&mapped_first, &mapped_second] {
        assert_eq!(mapped.len(), 64);
        assert!(mapped
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
    }
    // Deterministic: the call and its result map to the same id.
    assert_eq!(normalize_tool_id(&first), mapped_first.as_str());

    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(tool_turn(&second, vec![Content::Text {
            text: "ok".into(),
        }]))
        .build();
    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs[1]["content"][0]["id"], mapped_second.as_str());
    assert_eq!(msgs[2]["content"][0]["tool_use_id"], mapped_second.as_str());
}

#[test]
fn text_tool_result_keeps_every_text_block() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(tool_turn("call_1", vec![
            Content::Text {
                text: "stdout".into(),
            },
            Content::Text {
                text: "stderr".into(),
            },
        ]))
        .build();
    let body = build_request_body(&config, false);
    assert_eq!(
        body["messages"][2]["content"][0]["content"],
        "stdout\nstderr"
    );
}

#[test]
fn images_are_replaced_for_text_only_models() {
    use evotengine::provider::ApiProtocol;
    use evotengine::provider::ModelOverrides;

    let image = Content::Image {
        mime_type: "image/png".into(),
        source: ImageSource::Base64 {
            data: "aW1hZ2VkYXRh".into(),
        },
    };
    let model_config = resolved_model_config(
        ApiProtocol::AnthropicMessages,
        "custom-proxy",
        "text-model",
        "https://proxy.example",
        None,
        Default::default(),
        ModelOverrides {
            supports_image: Some(false),
            ..Default::default()
        },
    );
    let mut messages = tool_turn("call_1", vec![image.clone()]);
    messages.insert(0, Message::User {
        provenance: None,
        content: vec![
            Content::Text {
                text: "look".into(),
            },
            image,
        ],
        timestamp: 0,
    });
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .model_config(model_config)
        .messages(messages)
        .build();
    let body = build_request_body(&config, false);
    let sent = body.to_string();
    assert!(!sent.contains("\"type\":\"image\""), "{sent}");
    assert!(sent.contains("does not support image input"));
}

// ---------------------------------------------------------------------------
// Message cache breakpoints
// ---------------------------------------------------------------------------

fn marked_messages(body: &serde_json::Value) -> Vec<usize> {
    body["messages"]
        .as_array()
        .map(|msgs| {
            msgs.iter()
                .enumerate()
                .filter(|(_, message)| sent_cache_markers(&message["content"]) > 0)
                .map(|(index, _)| index)
                .collect()
        })
        .unwrap_or_default()
}

fn tool_call_turn(calls: usize) -> Message {
    Message::Assistant {
        content: (0..calls)
            .map(|index| Content::ToolCall {
                id: format!("call_{index}"),
                name: "bash".into(),
                arguments: serde_json::json!({"command": "ls"}),
                metadata: None,
            })
            .collect(),
        stop_reason: StopReason::ToolUse,
        model: "test".into(),
        provider: "test".into(),
        usage: Usage::default(),
        timestamp: 0,
        error_message: None,
        response_id: None,
    }
}

fn tool_results(calls: usize) -> Vec<Message> {
    (0..calls)
        .map(|index| Message::ToolResult {
            tool_call_id: format!("call_{index}"),
            tool_name: "bash".into(),
            content: vec![Content::Text {
                text: format!("output {index}"),
            }],
            is_error: false,
            timestamp: 0,
            retention: Retention::Normal,
        })
        .collect()
}

#[test]
fn cache_breakpoints_cover_the_newest_input_and_the_previous_user_turn() {
    let config = StreamConfigBuilder::anthropic()
        .messages(tool_turn("call_1", vec![Content::Text {
            text: "big tool output".into(),
        }]))
        .build();
    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();
    // The tool result (newest input) is written to the cache for the next
    // request; the user turn before it is the entry the previous request wrote.
    assert_eq!(marked_messages(&body), vec![0, 2]);
    assert_eq!(msgs[2]["content"][0]["type"], "tool_result");
    assert_eq!(msgs[2]["content"][0]["cache_control"]["type"], "ephemeral");

    // Four breakpoints in total: system, tools, and two messages.
    let total = sent_cache_markers(&body);
    assert!(total <= 4, "{total} breakpoints");
}

#[test]
fn cache_breakpoints_reach_the_previous_entry_after_a_large_tool_batch() {
    // The previous request wrote its cache at the first batch's results. The
    // assistant turn in between holds 25 blocks, more than a lookup walks
    // back, so a breakpoint must sit on that user message itself.
    let mut messages = vec![Message::user("run them"), tool_call_turn(1)];
    messages.extend(tool_results(1));
    messages.push(tool_call_turn(25));
    messages.extend(tool_results(25));
    let config = StreamConfigBuilder::anthropic().messages(messages).build();
    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 5);
    assert_eq!(msgs[3]["content"].as_array().map(Vec::len), Some(25));

    assert_eq!(marked_messages(&body), vec![2, 4]);
    let previous = msgs[2]["content"].as_array().unwrap();
    assert_eq!(
        previous.last().unwrap()["cache_control"]["type"],
        "ephemeral"
    );
    let total = sent_cache_markers(&body);
    assert!(total <= 4, "{total} breakpoints");
}

#[test]
fn cache_breakpoints_never_land_on_assistant_turns() {
    let config = StreamConfigBuilder::anthropic()
        .messages(vec![
            Message::user("question"),
            Message::Assistant {
                content: vec![
                    Content::Text {
                        text: "answer".into(),
                    },
                    Content::Thinking {
                        thinking: String::new(),
                        metadata: Some(ThinkingMetadata::Anthropic {
                            signature: "sig".into(),
                        }),
                    },
                ],
                stop_reason: StopReason::Stop,
                model: "test".into(),
                provider: "test".into(),
                usage: Usage::default(),
                timestamp: 0,
                error_message: None,
                response_id: None,
            },
            Message::user("follow up"),
        ])
        .build();
    let body = build_request_body(&config, false);
    assert_eq!(marked_messages(&body), vec![0, 2]);
    let assistant = &body["messages"][1]["content"];
    assert_eq!(sent_cache_markers(assistant), 0);
}

fn sent_cache_markers(value: &serde_json::Value) -> usize {
    match value {
        serde_json::Value::Object(map) => {
            usize::from(map.contains_key("cache_control"))
                + map.values().map(sent_cache_markers).sum::<usize>()
        }
        serde_json::Value::Array(items) => items.iter().map(sent_cache_markers).sum(),
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// Images in error tool results
// ---------------------------------------------------------------------------

#[test]
fn error_tool_result_images_follow_all_tool_results_of_the_turn() {
    let image = Content::Image {
        mime_type: "image/png".into(),
        source: ImageSource::Base64 {
            data: "aW1hZ2VkYXRh".into(),
        },
    };
    let call = |id: &str| Content::ToolCall {
        id: id.into(),
        name: "screenshot".into(),
        arguments: serde_json::json!({}),
        metadata: None,
    };
    let result = |id: &str, content: Vec<Content>, is_error: bool| Message::ToolResult {
        tool_call_id: id.into(),
        tool_name: "screenshot".into(),
        content,
        is_error,
        timestamp: 0,
        retention: Retention::Normal,
    };
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(vec![
            Message::user("take screenshots"),
            Message::Assistant {
                content: vec![call("call_1"), call("call_2")],
                stop_reason: StopReason::ToolUse,
                model: "test".into(),
                provider: "test".into(),
                usage: Usage::default(),
                timestamp: 0,
                error_message: None,
                response_id: None,
            },
            result(
                "call_1",
                vec![
                    Content::Text {
                        text: "render failed".into(),
                    },
                    image.clone(),
                ],
                true,
            ),
            result("call_2", vec![Content::Text { text: "ok".into() }], false),
            Message::user("what happened?"),
        ])
        .build();

    let body = build_request_body(&config, false);
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(
        msgs.len(),
        3,
        "results, images and the next prompt share one user message"
    );
    let blocks = msgs[2]["content"].as_array().unwrap();
    let types: Vec<&str> = blocks.iter().filter_map(|b| b["type"].as_str()).collect();
    assert_eq!(types, vec![
        "tool_result",
        "tool_result",
        "text",
        "image",
        "text"
    ]);

    assert_eq!(blocks[0]["is_error"], true);
    assert_eq!(
        blocks[0]["content"],
        "render failed\n(image attached after the tool results)"
    );
    assert!(blocks[2]["text"].as_str().unwrap().contains("call_1"));
    assert_eq!(blocks[4]["text"], "what happened?");
}

#[test]
fn successful_tool_result_keeps_its_images_inline() {
    let config = StreamConfigBuilder::anthropic()
        .cache_disabled()
        .messages(tool_turn("call_1", vec![Content::Image {
            mime_type: "image/png".into(),
            source: ImageSource::Base64 {
                data: "aW1hZ2VkYXRh".into(),
            },
        }]))
        .build();
    let body = build_request_body(&config, false);
    let result = &body["messages"][2]["content"][0];
    assert_eq!(result["type"], "tool_result");
    assert_eq!(result["content"][0]["type"], "image");
}
