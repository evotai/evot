//! Property-based tests for `evot` app invariants:
//! - command envelope encoding/decoding round-trip
//! - auth expiry math overflow safety
//! - privacy overlapping-secret masking & `StreamRestorer` chunk-split invariance
//! - `transcript.jsonl` `Compact` on-disk deduplication & transparent hydration

use evot::auth::renew::expires_at;
use evot::auth::renew::needs_refresh;
use evot::auth::types::AuthState;
use evot::auth::types::CloudUser;
use evot::session::conversation::command_envelope::command_prompt;
use evot::session::conversation::command_envelope::parse_command_prompt;
use proptest::prelude::*;

fn sample_auth(expires: Option<i64>) -> AuthState {
    AuthState {
        version: 1,
        server_base_url: "https://example.invalid".into(),
        user: CloudUser {
            id: "u1".into(),
            email: "u@example.invalid".into(),
            name: "u".into(),
        },
        cli_token: "tok".into(),
        refresh_token: "ref".into(),
        cli_token_expires_at: expires,
        models_synced_at: 0,
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 128, failure_persistence: None, .. ProptestConfig::default() })]

    #[test]
    fn prop_command_envelope_roundtrip(
        name in "[a-z][a-z0-9-]{0,16}",
        input in "\\PC{0,80}",
        instructions in "[^<>]{0,120}",
    ) {
        let prompt = command_prompt(&name, &input, &instructions);
        let parsed = parse_command_prompt(&prompt);
        prop_assert!(parsed.is_some(), "failed to parse command_prompt output: {prompt:?}");
        if let Some(env) = parsed {
            prop_assert_eq!(env.name, name.as_str());
            prop_assert_eq!(env.input, input.trim());
            prop_assert_eq!(env.instructions, instructions.trim());
        }
    }

    #[test]
    fn prop_auth_expiry_math_never_overflows(
        expires in prop::option::of(any::<i64>()),
        now_ms in any::<i64>(),
        duration in prop::option::of(any::<i64>()),
    ) {
        let state = sample_auth(expires);
        let _ = needs_refresh(&state, now_ms);
        let _ = expires_at(duration);
        if expires.is_none() {
            prop_assert!(needs_refresh(&state, now_ms));
        }
    }

    #[test]
    fn prop_privacy_overlapping_secrets_and_stream_restorer_invariance(
        base in "[A-Za-z0-9]{10,16}",
        suffix in "[A-Za-z0-9]{4,8}",
        prose_before in "[a-zA-Z0-9 ,.中文]{0,20}",
        prose_mid in "[a-zA-Z0-9 ,.]{1,12}",
        prose_after in "[a-zA-Z0-9 ,.🚀]{0,20}",
        chunk_sizes in prop::collection::vec(1usize..9, 1..20),
    ) {
        let short_secret = format!("sk-prop-{base}");
        let long_secret = format!("{short_secret}{suffix}");
        let settings = evot::privacy::PrivacySettings::default();
        let masker = evot::privacy::Masker::new(&settings, [7u8; 32]).expect("masker");
        masker.remember_secret(&short_secret);
        masker.remember_secret(&long_secret);

        let original =
            format!("{prose_before} {long_secret} {prose_mid} {short_secret} {prose_after}");

        // 1. One-way upload scrub leaves zero verbatim occurrences of either secret.
        let mut payload = serde_json::json!({ "text": original });
        let _ = masker.scrub(&mut payload).expect("scrub");
        let scrubbed = payload["text"].as_str().unwrap_or("");
        prop_assert!(!scrubbed.contains(&short_secret), "short secret leaked in scrub");
        prop_assert!(!scrubbed.contains(&long_secret), "long secret leaked in scrub");

        // 2. LLM masking + StreamRestorer chunk-split invariance recovers exact original text.
        let mut cfg = evot_engine::provider::StreamConfig {
            model: "test-model".into(),
            system_prompt: String::new(),
            messages: vec![evot_engine::types::Message::User {
                content: vec![evot_engine::types::Content::Text {
                    text: original.clone(),
                }],
                timestamp: 1,
                provenance: None,
            }],
            tools: vec![],
            max_tokens: None,
            thinking_level: evot_engine::types::ThinkingLevel::Off,
            api_key: String::new(),
            cache_config: evot_engine::types::CacheConfig::default(),
            prompt_cache_key: None,
            model_config: None,
            client: None,
        };
        let _ = masker.mask_request(&mut cfg).expect("mask_request");
        let masked = match &cfg.messages[0] {
            evot_engine::types::Message::User { content, .. } => match &content[0] {
                evot_engine::types::Content::Text { text } => text.clone(),
                _ => String::new(),
            },
            _ => String::new(),
        };
        prop_assert!(
            !masked.contains(&short_secret),
            "short secret leaked in LLM request"
        );
        prop_assert!(
            !masked.contains(&long_secret),
            "long secret leaked in LLM request"
        );

        let mut restorer = masker.restorer();
        let chars: Vec<char> = masked.chars().collect();
        let mut pos = 0;
        let mut cidx = 0;
        let mut restored = String::new();
        while pos < chars.len() {
            let step = chunk_sizes[cidx % chunk_sizes.len()];
            cidx += 1;
            let end = (pos + step).min(chars.len());
            let delta: String = chars[pos..end].iter().collect();
            pos = end;
            for ev in restorer.push(evot_engine::provider::StreamEvent::TextDelta {
                content_index: 0,
                delta,
            }) {
                if let evot_engine::provider::StreamEvent::TextDelta { delta, .. } = ev {
                    restored.push_str(&delta);
                }
            }
        }
        for ev in restorer.flush() {
            if let evot_engine::provider::StreamEvent::TextDelta { delta, .. } = ev {
                restored.push_str(&delta);
            }
        }
        prop_assert_eq!(restored, original);
    }
}

#[tokio::test]
async fn regression_compact_disk_deduplication_and_hydration() {
    use evot::conf::StorageConfig;
    use evot::session::storage::open_storage;
    use evot::types::*;

    let root = tempfile::tempdir().expect("tempdir");
    let storage = open_storage(&StorageConfig::fs(root.path().to_path_buf())).expect("storage");
    let session_id = "sess-compact-dedup";
    let engine_msg = evot_engine::AgentMessage::Llm(evot_engine::types::Message::User {
        content: vec![evot_engine::types::Content::Text {
            text: "kept context message".into(),
        }],
        timestamp: 42,
        provenance: None,
    });
    let app_msgs = evot::session::conversation::convert::from_agent_messages(std::slice::from_ref(
        &engine_msg,
    ));
    let entry = TranscriptEntry::new(session_id.into(), None, 1, 1, TranscriptItem::Compact {
        id: "c1".into(),
        created_at: 42,
        reason: CompactReason::Threshold,
        summary: "summary".into(),
        tokens_before: 100,
        tokens_after: 20,
        messages_before: 10,
        messages_after: 1,
        messages: app_msgs.clone(),
        engine_messages: vec![engine_msg],
        state: Box::default(),
        details: CompactDetails::default(),
    });
    storage.append_entry(entry).await.expect("append");

    // Verify on-disk JSON omits redundant `"messages"` mirror!
    let raw_disk = std::fs::read_to_string(
        root.path()
            .join("sessions")
            .join(session_id)
            .join("transcript.jsonl"),
    )
    .expect("read raw jsonl");
    assert!(
        !raw_disk.contains("\"messages\":"),
        "expected redundant Compact::messages to be omitted on disk, got: {raw_disk}"
    );

    // Verify reading back transparently hydrates `messages` losslessly!
    let loaded = storage.load_active_entries(session_id).await.expect("load");
    assert_eq!(loaded.len(), 1);
    let TranscriptItem::Compact {
        messages,
        engine_messages,
        ..
    } = &loaded[0].item
    else {
        panic!("expected Compact item");
    };
    assert_eq!(messages.len(), 1);
    assert_eq!(engine_messages.len(), 1);
    assert_eq!(
        serde_json::to_value(messages).expect("serialize loaded"),
        serde_json::to_value(&app_msgs).expect("serialize expected")
    );
}
