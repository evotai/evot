//! Wire-order contract for tool parameter schemas.
//!
//! Models tend to emit tool arguments in the order the schema declares them.
//! `path` first means the card headline can name the target file while the body
//! is still streaming, instead of showing an unnamed write until the last
//! argument arrives.
//!
//! This also guards the workspace's `serde_json` `preserve_order` feature:
//! without it `Value` maps are a `BTreeMap`, `json!` sorts keys alphabetically,
//! and `content`/`edits` would serialize ahead of `path`.

use evotengine::tools::EditFileTool;
use evotengine::tools::WriteFileTool;
use evotengine::types::AgentTool;

#[test]
fn write_and_edit_keep_path_ahead_of_the_body() {
    let cases = [
        (WriteFileTool::new().parameters_schema(), "content"),
        (EditFileTool::new().parameters_schema(), "edits"),
    ];
    for (schema, body_key) in cases {
        let object = match schema.as_object() {
            Some(object) => object,
            None => panic!("schema must be a JSON object: {schema}"),
        };

        let properties = match object.get("properties").and_then(|v| v.as_object()) {
            Some(properties) => properties,
            None => panic!("schema must declare properties: {schema}"),
        };
        let property_order: Vec<&str> = properties.keys().map(String::as_str).collect();
        assert_eq!(
            property_order.first(),
            Some(&"path"),
            "path must be the first declared property, got {property_order:?}"
        );

        let required = match object.get("required").and_then(|v| v.as_array()) {
            Some(required) => required,
            None => panic!("schema must declare required: {schema}"),
        };
        let required_order: Vec<&str> = required.iter().filter_map(|v| v.as_str()).collect();
        assert_eq!(
            required_order,
            vec!["path", body_key],
            "required must list path before the body argument"
        );
    }
}

/// The wire schema leads with `activity`, so the UI can name a call while its
/// other arguments are still streaming; the tool's own order follows.
#[test]
fn activity_leads_the_wire_schema_and_is_stripped_before_execution() {
    use evotengine::tools::activity::with_activity;
    use evotengine::tools::activity::without_activity;

    let schema = with_activity(WriteFileTool::new().parameters_schema());
    let properties: Vec<&str> = schema["properties"]
        .as_object()
        .map(|props| props.keys().map(String::as_str).collect())
        .unwrap_or_default();
    assert_eq!(properties[..3], ["activity", "path", "content"]);
    assert_eq!(
        schema["required"],
        serde_json::json!(["activity", "path", "content"])
    );

    // Idempotent: a second pass neither duplicates nor reorders.
    assert_eq!(with_activity(schema.clone()), schema);
    // A schema without properties gains both lists.
    let bare = with_activity(serde_json::json!({"type": "object"}));
    assert_eq!(bare["required"], serde_json::json!(["activity"]));

    let args = serde_json::json!({"activity": "Writing notes", "path": "a.md", "content": "x"});
    assert_eq!(
        without_activity(&args),
        serde_json::json!({"path": "a.md", "content": "x"})
    );
}
