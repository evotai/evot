//! Tests for `{{tool}}` placeholder resolution in tool-facing text.

use evotengine::tools::resolve_tool_refs;
use evotengine::tools::GrepTool;
use evotengine::tools::SearchTool;
use evotengine::types::AgentTool;

fn tools() -> Vec<Box<dyn AgentTool>> {
    vec![Box::new(SearchTool::new()), Box::new(GrepTool::new())]
}

#[test]
fn resolves_to_claude_alias() {
    let t = tools();
    let out = resolve_tool_refs(
        "use {{grep}} or {{semantic_code_search}}",
        &t,
        "claude-opus-4-6",
    );
    assert_eq!(out, "use Grep or SemanticCodeSearch");
}

#[test]
fn resolves_to_canonical_for_non_claude() {
    let t = tools();
    let out = resolve_tool_refs("use {{grep}} or {{semantic_code_search}}", &t, "gpt-4o");
    assert_eq!(out, "use grep or semantic_code_search");
}

#[test]
fn unknown_placeholder_emits_literal_name() {
    let t = tools();
    let out = resolve_tool_refs("call {{nonexistent_tool}} now", &t, "claude-opus-4-6");
    assert_eq!(out, "call nonexistent_tool now");
}

#[test]
fn text_without_placeholders_is_unchanged() {
    let t = tools();
    let s = "plain text with no braces";
    assert_eq!(resolve_tool_refs(s, &t, "claude-opus-4-6"), s);
}

#[test]
fn unterminated_placeholder_is_emitted_verbatim() {
    let t = tools();
    let out = resolve_tool_refs("dangling {{grep", &t, "claude-opus-4-6");
    assert_eq!(out, "dangling {{grep");
}

#[test]
fn whitespace_inside_placeholder_is_trimmed() {
    let t = tools();
    let out = resolve_tool_refs("use {{ grep }}", &t, "claude-opus-4-6");
    assert_eq!(out, "use Grep");
}

#[test]
fn the_bash_background_guideline_resolves_manage_task_per_model() {
    use std::sync::Arc;

    use evotengine::tools::BashTool;
    use evotengine::tools::ManageTaskTool;
    use evotengine::tools::ProcessManager;

    let manager = Arc::new(ProcessManager::new());
    let tools: Vec<Box<dyn AgentTool>> = vec![
        Box::new(BashTool::new().with_process_manager(manager.clone())),
        Box::new(ManageTaskTool::new(manager)),
    ];
    let guidelines = tools[0].prompt_guidelines();
    let guideline = guidelines.first().copied().unwrap_or_default();

    let claude = resolve_tool_refs(guideline, &tools, "claude-opus-4-6");
    assert!(claude.contains("ManageTask"), "got: {claude}");
    assert!(!claude.contains("{{"), "unresolved placeholder: {claude}");
    assert!(!claude.contains("manage_task"), "got: {claude}");

    let other = resolve_tool_refs(guideline, &tools, "gpt-4o");
    assert!(other.contains("manage_task"), "got: {other}");
    assert!(!other.contains("{{"), "unresolved placeholder: {other}");
}

#[test]
fn the_bash_background_guideline_names_both_collection_paths() {
    use std::sync::Arc;

    use evotengine::tools::BashTool;
    use evotengine::tools::ProcessManager;

    let bash = BashTool::new().with_process_manager(Arc::new(ProcessManager::new()));
    let guidelines = bash.prompt_guidelines();
    let guideline = guidelines.first().copied().unwrap_or_default();

    assert!(guideline.contains("output path"), "got: {guideline}");
    assert!(guideline.contains("Check progress"), "got: {guideline}");
    assert!(guideline.contains("wait\") once"), "got: {guideline}");
    assert!(!guideline.contains("only when"), "got: {guideline}");
}

#[test]
fn a_bash_without_background_support_offers_no_background_guideline() {
    use evotengine::tools::BashTool;

    assert!(BashTool::new().prompt_guidelines().is_empty());
}

#[test]
fn the_bash_description_resolves_manage_task_per_model() {
    use std::sync::Arc;

    use evotengine::tools::BashTool;
    use evotengine::tools::ManageTaskTool;
    use evotengine::tools::ProcessManager;

    let manager = Arc::new(ProcessManager::new());
    let tools: Vec<Box<dyn AgentTool>> = vec![
        Box::new(BashTool::new().with_process_manager(manager.clone())),
        Box::new(ManageTaskTool::new(manager)),
    ];
    let description = tools[0].description();

    let claude = resolve_tool_refs(description, &tools, "claude-opus-4-6");
    assert!(claude.contains("ManageTask"), "got: {claude}");
    assert!(!claude.contains("{{"), "unresolved placeholder: {claude}");

    let other = resolve_tool_refs(description, &tools, "gpt-4o");
    assert!(other.contains("manage_task"), "got: {other}");
    assert!(!other.contains("{{"), "unresolved placeholder: {other}");
}

#[test]
fn text_that_bypasses_the_resolver_keeps_literal_names() {
    use std::sync::Arc;

    use evotengine::tools::BashTool;
    use evotengine::tools::ProcessManager;

    let bash = BashTool::new().with_process_manager(Arc::new(ProcessManager::new()));
    let schema = bash.parameters_schema().to_string();
    assert!(!schema.contains("{{"), "got: {schema}");
    assert!(schema.contains("manage_task"), "got: {schema}");
}

#[test]
fn the_literal_names_in_tool_result_text_still_dispatch() {
    use std::sync::Arc;

    use evotengine::tools::ManageTaskTool;
    use evotengine::tools::ProcessManager;
    use evotengine::tools::ScheduleTool;

    let manager = Arc::new(ProcessManager::new());
    let manage = ManageTaskTool::new(manager.clone());
    let schedule = ScheduleTool::new(manager);

    assert!(manage.matches_call_name("manage_task"));
    assert!(manage.matches_call_name("ManageTask"));
    assert!(schedule.matches_call_name("schedule"));
    assert!(schedule.matches_call_name("Schedule"));
}
