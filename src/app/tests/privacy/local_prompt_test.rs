//! Legacy `<compute_machines>` prompt sections recorded by older sessions are
//! dropped from shares and cloud sync.

use evot::privacy::local_prompt;

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn section() -> String {
    format!(
        "{}\nThe user connected these ssh machines for you to use.\n- big-1 (ssh ubuntu@10.0.0.9): Rust builds and tests\n{}",
        local_prompt::COMPUTE_OPEN,
        local_prompt::COMPUTE_CLOSE
    )
}

#[test]
fn redaction_drops_the_section() -> Result {
    let section = section();
    let system = format!("You are evot.\n\n{section}\n\nAvailable variables: X");
    assert_eq!(
        local_prompt::redact_prompt(&system),
        "You are evot.\n\nAvailable variables: X"
    );
    assert_eq!(local_prompt::redact_prompt(&format!("A\n\n{section}")), "A");
    assert_eq!(local_prompt::redact_prompt("no section"), "no section");

    let mut data = serde_json::json!({ "system_prompt": system });
    assert!(local_prompt::redact_llm_call(&mut data));
    assert!(!data.to_string().contains("big-1"));
    assert!(!local_prompt::redact_llm_call(&mut data));
    Ok(())
}

#[test]
fn shared_sessions_never_carry_compute_details() -> Result {
    let meta = evot::types::SessionMeta::new("s1".into(), "/work/evot".into(), "m".into());
    let entries = vec![evot::types::TranscriptEntry {
        session_id: "s1".into(),
        run_id: None,
        seq: 1,
        turn: 1,
        item: serde_json::from_value(serde_json::json!({
        "type": "stats", "kind": "llm_call_started", "data": {
            "system_prompt": format!("Base.\n\n{}", section()),
            "tool_definitions": [{"name": "bash"}],
        }}))?,
        created_at: "2026-01-01T00:00:00Z".into(),
    }];
    let share = evot::cloud::share::export_session(&meta, &entries, "test");
    let text = share.data.to_string();
    assert!(!text.contains("big-1"), "{text}");
    assert!(!text.contains("10.0.0.9"), "{text}");
    assert_eq!(share.data["systemPrompt"], "Base.");
    Ok(())
}
