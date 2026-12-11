//! The per-call `activity` argument.
//!
//! Every user-visible tool call carries a short phrase in -ing form that the
//! model writes for the user ("Checking git status"). The UI shows it as the
//! live status line and as the call's title. The engine adds it to each
//! schema and removes it before the tool runs, so no tool ever sees it.

use serde_json::json;
use serde_json::Map;
use serde_json::Value;

/// Argument name, shared with the CLI renderer (`cli/src/render/tool-activity.ts`).
pub const ACTIVITY_ARG: &str = "activity";

const ACTIVITY_DESCRIPTION: &str = "Brief 2-5 word phrase in -ing form saying what this call does for the task, capitalized like a sentence, e.g. 'Checking git status', 'Reading auth config', 'Running unit tests'. Keep it the same when retrying a call.";

/// Add `activity` as the first required property, so it streams before the
/// call's other arguments and the status line can name the call early.
pub fn with_activity(schema: Value) -> Value {
    let Value::Object(mut root) = schema else {
        return schema;
    };
    if root.get("type").is_some_and(|ty| ty != "object") {
        return Value::Object(root);
    }
    let properties = root
        .entry("properties")
        .or_insert_with(|| Value::Object(Map::new()));
    if let Value::Object(existing) = properties {
        let mut ordered = Map::new();
        ordered.insert(
            ACTIVITY_ARG.into(),
            json!({ "type": "string", "description": ACTIVITY_DESCRIPTION }),
        );
        ordered.extend(std::mem::take(existing));
        *existing = ordered;
    }
    match root.get_mut("required") {
        Some(Value::Array(required)) => {
            if !required.iter().any(|name| name == ACTIVITY_ARG) {
                required.insert(0, ACTIVITY_ARG.into());
            }
        }
        _ => {
            root.insert("required".into(), json!([ACTIVITY_ARG]));
        }
    }
    Value::Object(root)
}

/// The call's arguments as the tool sees them: without `activity`.
pub fn without_activity(args: &Value) -> Value {
    match args {
        Value::Object(map) if map.contains_key(ACTIVITY_ARG) => {
            let mut map = map.clone();
            map.shift_remove(ACTIVITY_ARG);
            Value::Object(map)
        }
        _ => args.clone(),
    }
}
