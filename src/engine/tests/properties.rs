//! Property-based tests (Pillar 3 + Pillar 4 regression locks) for `evotengine`.
//!
//! Covers historical bug families across context sanitization, compaction summary
//! truncation, JSON repair, retry backoff/classification, file edit matching,
//! line-ending preservation, `PathGuard` confinement, and extreme `ReadFileTool`
//! inputs.

use std::collections::HashSet;

use evotengine::context::sanitize_tool_pairs;
use evotengine::context::tokens::content_tokens;
use evotengine::context::truncate_summary;
use evotengine::provider::json_repair::try_repair_json;
use evotengine::provider::ProviderError;
use evotengine::retry::should_retry;
use evotengine::retry::RetryPolicy;
use evotengine::tools::file::edit::detect_line_ending;
use evotengine::tools::file::edit::normalize_to_lf;
use evotengine::tools::file::edit::resolve_unique_match;
use evotengine::tools::file::edit::restore_line_endings;
use evotengine::tools::file::edit::LineEnding;
use evotengine::tools::file::edit::MatchError;
use evotengine::tools::file::ReadFileTool;
use evotengine::types::AgentMessage;
use evotengine::types::AgentTool;
use evotengine::types::Content;
use evotengine::types::ImageSource;
use evotengine::types::Message;
use evotengine::types::PathGuard;
use evotengine::types::Retention;
use evotengine::types::StopReason;
use evotengine::types::ToolContext;
use evotengine::types::Usage;
use proptest::prelude::*;
use serde_json::json;

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum GenMsg {
    User(String),
    Assistant {
        stop_reason: StopReason,
        call_ids: Vec<String>,
        text: String,
    },
    ToolResult {
        call_id: String,
        text: String,
    },
}

fn arb_id() -> impl Strategy<Value = String> {
    prop_oneof![
        Just("c1".to_string()),
        Just("c2".to_string()),
        Just("c3".to_string()),
        Just("c4".to_string()),
    ]
}

fn arb_stop_reason() -> impl Strategy<Value = StopReason> {
    prop_oneof![
        Just(StopReason::Stop),
        Just(StopReason::ToolUse),
        Just(StopReason::Length),
        Just(StopReason::Error),
        Just(StopReason::Aborted),
    ]
}

fn arb_gen_msg() -> impl Strategy<Value = GenMsg> {
    prop_oneof![
        ".{0,24}".prop_map(GenMsg::User),
        (
            arb_stop_reason(),
            prop::collection::vec(arb_id(), 0..4),
            ".{0,16}"
        )
            .prop_map(|(stop_reason, call_ids, text)| GenMsg::Assistant {
                stop_reason,
                call_ids,
                text,
            }),
        (arb_id(), ".{0,16}").prop_map(|(call_id, text)| GenMsg::ToolResult { call_id, text }),
    ]
}

fn materialize(gen_msgs: Vec<GenMsg>) -> Vec<AgentMessage> {
    gen_msgs
        .into_iter()
        .enumerate()
        .map(|(i, m)| match m {
            GenMsg::User(text) => AgentMessage::Llm(Message::User {
                content: vec![Content::Text { text }],
                timestamp: i as u64,
                provenance: None,
            }),
            GenMsg::Assistant {
                stop_reason,
                call_ids,
                text,
            } => {
                let mut content = Vec::new();
                if !text.is_empty() {
                    content.push(Content::Text { text });
                }
                for id in call_ids {
                    content.push(Content::ToolCall {
                        id,
                        name: "read".into(),
                        arguments: json!({"path": "a.txt"}),
                        metadata: None,
                    });
                }
                AgentMessage::Llm(Message::Assistant {
                    content,
                    model: "test-model".into(),
                    provider: "test".into(),
                    usage: Usage::default(),
                    stop_reason,
                    timestamp: i as u64,
                    error_message: None,
                    response_id: None,
                })
            }
            GenMsg::ToolResult { call_id, text } => AgentMessage::Llm(Message::ToolResult {
                tool_call_id: call_id,
                tool_name: "read".into(),
                content: vec![Content::Text { text }],
                is_error: false,
                timestamp: i as u64,
                retention: Retention::Normal,
            }),
        })
        .collect()
}

fn assert_tool_pair_invariants(messages: &[AgentMessage]) {
    let mut pending: Vec<String> = Vec::new();
    let mut pending_set: HashSet<String> = HashSet::new();

    for msg in messages {
        let AgentMessage::Llm(llm) = msg else {
            continue;
        };
        match llm {
            Message::User { .. } => {
                assert!(
                    pending_set.is_empty(),
                    "User message arrived with unanswered tool calls: {pending:?}"
                );
            }
            Message::Assistant {
                content,
                stop_reason,
                ..
            } => {
                assert!(
                    !matches!(stop_reason, StopReason::Error | StopReason::Aborted),
                    "Error/Aborted assistant survived sanitize_tool_pairs"
                );
                assert!(
                    pending_set.is_empty(),
                    "Next Assistant arrived with unanswered tool calls: {pending:?}"
                );
                pending.clear();
                for block in content {
                    if let Content::ToolCall { id, .. } = block {
                        assert!(
                            pending_set.insert(id.clone()),
                            "Duplicate ToolCall id {id} inside single assistant turn"
                        );
                        pending.push(id.clone());
                    }
                }
            }
            Message::ToolResult { tool_call_id, .. } => {
                assert!(
                    pending_set.remove(tool_call_id),
                    "Orphan or duplicate ToolResult for id {tool_call_id}"
                );
            }
        }
    }
    assert!(
        pending_set.is_empty(),
        "EOF reached with unanswered tool calls: {pending_set:?}"
    );
}

// ---------------------------------------------------------------------------
// Suite 1: Context Sanitization, Summary Truncation & Token Estimation
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig { cases: 128, failure_persistence: None, .. ProptestConfig::default() })]

    #[test]
    fn prop_sanitize_tool_pairs_bijection_and_idempotence(
        seq in prop::collection::vec(arb_gen_msg(), 0..24)
    ) {
        let input = materialize(seq);
        let once = sanitize_tool_pairs(input);
        assert_tool_pair_invariants(&once);
        let twice = sanitize_tool_pairs(once.clone());
        prop_assert_eq!(once, twice);
    }

    #[test]
    fn prop_truncate_summary_utf8_and_byte_bound(
        text in "\\PC{0,600}",
        max_bytes in 64usize..512
    ) {
        let out = truncate_summary(&text, max_bytes);
        prop_assert!(out.len() <= max_bytes, "len {} > max {}", out.len(), max_bytes);
        if text.len() <= max_bytes {
            prop_assert_eq!(out, text);
        }
    }

    #[test]
    fn prop_token_estimate_matches_utf16_json_string(
        key in "[a-zA-Z0-9_]{1,12}",
        val in "\\PC{0,80}",
        num in -100_000i64..100_000,
    ) {
        let args = json!({ key: val, "n": num, "arr": [true, null, "中🚀"] });
        let block = Content::ToolCall {
            id: "1".into(),
            name: "edit".into(),
            arguments: args.clone(),
            metadata: None,
        };
        let expected_chars = "edit".encode_utf16().count()
            + args.to_string().encode_utf16().count();
        prop_assert_eq!(content_tokens(&[block]), expected_chars.div_ceil(4));
    }
}

// ---------------------------------------------------------------------------
// Suite 2: Provider JSON Repair, Retry Backoff & Error Classification
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig { cases: 128, failure_persistence: None, .. ProptestConfig::default() })]

    #[test]
    fn prop_try_repair_json_never_panics_and_roundtrips_valid(
        raw in "\\PC{0,200}",
        k in "[a-z]{1,8}",
        v in "\\PC{0,40}",
        n in -1000i64..1000,
    ) {
        // Arbitrary malformed input never panics.
        let _ = try_repair_json(&raw);

        // Any valid JSON object round-trips identically.
        let valid = json!({ k: v, "n": n });
        let serialized = valid.to_string();
        let repaired = try_repair_json(&serialized);
        prop_assert_eq!(repaired.ok(), Some(valid));
    }

    #[test]
    fn prop_retry_delay_never_panics_and_is_bounded(
        attempt in prop_oneof![
            Just(0usize),
            Just(1usize),
            Just(2usize),
            Just(100usize),
            Just(i32::MAX as usize),
            Just(usize::MAX),
            any::<usize>(),
        ]
    ) {
        let policy = RetryPolicy::new(5);
        let delay = policy.delay_for_attempt(attempt);
        // MAX_DELAY_MS is 60_000 with at most 1.2x jitter = 72_000 ms.
        prop_assert!(delay.as_millis() <= 72_000, "delay {:?} exceeded cap", delay);
    }

    #[test]
    fn prop_retry_classification_never_retries_auth_or_overflow(
        msg in "[a-zA-Z0-9 _:-]{0,60}"
    ) {
        let overflow = ProviderError::ContextOverflow {
            message: msg.clone(),
        };
        let rate_limited = ProviderError::RateLimited { message: msg };
        prop_assert!(!should_retry(&ProviderError::Auth("unauthorized".into())));
        prop_assert!(!should_retry(&overflow));
        prop_assert!(!should_retry(&ProviderError::ModelNotFound("m".into())));
        prop_assert!(!should_retry(&ProviderError::InvalidRequest("bad".into())));
        prop_assert!(!should_retry(&ProviderError::Cancelled));
        prop_assert!(should_retry(&ProviderError::Network("reset".into())));
        prop_assert!(should_retry(&rate_limited));
    }
}

// ---------------------------------------------------------------------------
// Suite 8: File Edit, Line Endings, PathGuard & ReadFileTool Regression Locks
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig { cases: 128, failure_persistence: None, .. ProptestConfig::default() })]

    #[test]
    fn prop_line_ending_roundtrip(
        lines in prop::collection::vec("[^\r\n]{0,30}", 2..10),
        use_crlf in any::<bool>(),
    ) {
        let sep = if use_crlf { "\r\n" } else { "\n" };
        let content = lines.join(sep);
        let detected = detect_line_ending(&content);
        let expected = if use_crlf { LineEnding::CrLf } else { LineEnding::Lf };
        prop_assert_eq!(detected, expected);
        let normalized = normalize_to_lf(&content);
        prop_assert!(!normalized.contains('\r'));
        let restored = restore_line_endings(&normalized, detected);
        prop_assert_eq!(restored, content);
    }

    #[test]
    fn prop_resolve_unique_match_safe_and_detects_overlaps(
        unit in "[a-z}\\)\\]]{1,4}",
        extra in "[a-z0-9 ]{0,20}",
    ) {
        // Overlapping repetition: `unit\nunit` occurs twice in `unit\nunit\nunit`.
        let needle = format!("{unit}\n{unit}");
        let haystack = format!("{extra}\n{unit}\n{unit}\n{unit}");
        let res = resolve_unique_match(&haystack, &needle);
        prop_assert!(
            matches!(res, Err(MatchError::NotUnique { .. })),
            "expected NotUnique for overlapping needle {:?} in {:?}, got {:?}",
            needle,
            haystack,
            res
        );
    }

    #[test]
    fn prop_resolve_unique_match_returns_valid_utf8_span(
        content in "\\PC{0,120}",
        needle in "\\PC{1,24}",
    ) {
        let content_lf = normalize_to_lf(&content);
        let needle_lf = normalize_to_lf(&needle);
        if let Ok(m) = resolve_unique_match(&content_lf, &needle_lf) {
            let end = m.byte_offset + m.actual_old_text.len();
            prop_assert!(end <= content_lf.len());
            prop_assert!(content_lf.is_char_boundary(m.byte_offset));
            prop_assert!(content_lf.is_char_boundary(end));
            prop_assert_eq!(&content_lf[m.byte_offset..end], m.actual_old_text.as_str());
        }
    }

    #[test]
    fn prop_sniffed_mime_base64_never_panics(raw in "\\PC{0,64}") {
        let content = Content::Image {
            mime_type: "image/png".into(),
            source: ImageSource::Base64 { data: raw },
        };
        let _ = content.resolve_image_data();
    }

    #[test]
    fn prop_path_guard_never_escapes_restricted_dir(
        segs in prop::collection::vec(
            prop_oneof![
                Just("..".to_string()),
                Just(".".to_string()),
                Just("sub".to_string()),
                Just("file.txt".to_string()),
                "[a-z0-9_-]{1,8}",
            ],
            1..8,
        )
    ) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(tmp.path()).expect("canonicalize tempdir");
        let guard = PathGuard::restricted(vec![root.clone()]);
        let rel = segs.join("/");
        if let Ok(resolved) = guard.resolve_path(&root, &rel) {
            prop_assert!(
                resolved.starts_with(&root),
                "PathGuard escaped root {:?} -> {:?}",
                root,
                resolved
            );
        }
    }
    #[test]
    fn prop_sse_reader_chunk_boundary_invariance(
        frames in prop::collection::vec(
            (
                prop_oneof![Just("message".to_string()), Just("content_block_delta".to_string())],
                "[a-zA-Z0-9 _:,{}\\[\\]\"中🚀]{1,40}",
                any::<bool>(),
            ),
            1..8,
        ),
        cuts in prop::collection::vec(1usize..17, 1..40),
    ) {
        let mut raw = Vec::new();
        for (ev, data, use_crlf) in &frames {
            let nl = if *use_crlf { "\r\n" } else { "\n" };
            raw.extend_from_slice(format!("event: {ev}{nl}data: {data}{nl}{nl}").as_bytes());
        }

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("rt");
        let (whole, split) = rt.block_on(async {
            let cancel = tokio_util::sync::CancellationToken::new();

            let mut reader_whole = evotengine::provider::sse::SseReader::from_stream(
                futures::stream::iter(vec![Ok(raw.clone())]),
            );
            let mut whole_events = Vec::new();
            while let Some(ev) = reader_whole.next(&cancel).await.expect("whole sse") {
                whole_events.push((ev.event, ev.data));
            }

            let mut chunks: Vec<Result<Vec<u8>, String>> = Vec::new();
            let mut pos = 0;
            let mut cut_idx = 0;
            while pos < raw.len() {
                let step = cuts[cut_idx % cuts.len()];
                cut_idx += 1;
                let end = (pos + step).min(raw.len());
                chunks.push(Ok(raw[pos..end].to_vec()));
                pos = end;
            }
            let mut reader_split =
                evotengine::provider::sse::SseReader::from_stream(futures::stream::iter(chunks));
            let mut split_events = Vec::new();
            while let Some(ev) = reader_split.next(&cancel).await.expect("split sse") {
                split_events.push((ev.event, ev.data));
            }
            (whole_events, split_events)
        });

        prop_assert_eq!(whole.len(), frames.len());
        prop_assert_eq!(whole, split);
    }
}

#[tokio::test]
async fn regression_c4_read_file_extreme_offset_and_limit_never_panics() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let file = tmp.path().join("two-lines.txt");
    std::fs::write(&file, "first\nsecond\n").expect("write");

    let tool = ReadFileTool::new();
    let ctx = ToolContext {
        tool_call_id: "c4".into(),
        tool_name: "read".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        on_update: None,
        on_progress: None,
        cwd: tmp.path().to_path_buf(),
        path_guard: std::sync::Arc::new(PathGuard::open()),
        spill: None,
        supports_image: true,
        step_index: None,
    };

    // Previously panicked in release mode via `s + u64::MAX` wraparound -> `&lines[1..0]`.
    let res = tool
        .execute(
            json!({ "path": file.to_string_lossy(), "offset": 2, "limit": u64::MAX }),
            ctx.clone(),
        )
        .await
        .expect("extreme limit should not error or panic");
    assert!(!res.content.is_empty());

    // Previously caused OOM via `Vec::with_capacity(limit)` on files > max_bytes.
    let mut small_cap = ReadFileTool::new();
    small_cap.max_bytes = 4;
    let streamed = small_cap
        .execute(
            json!({ "path": file.to_string_lossy(), "offset": 1, "limit": u64::MAX }),
            ctx,
        )
        .await
        .expect("streaming extreme limit should not OOM or panic");
    assert!(!streamed.content.is_empty());
}
