/// Try to parse JSON, repairing malformed input only when it looks like JSON.
///
/// LLMs sometimes produce truncated or slightly invalid JSON for tool call
/// arguments (trailing commas, missing closing braces, unclosed strings, etc.).
/// This function attempts a standard parse first, and only falls back to a
/// single-pass O(N) structural repair when the input starts with `{`, `[`, or
/// `"` — i.e., it actually looks like JSON.
///
/// Non-JSON strings (plain text, markdown, etc.) and concatenated top-level
/// objects (`{..}{..}`) are never "repaired" into an array — the original parse
/// error is returned instead.
pub fn try_repair_json(raw: &str) -> Result<serde_json::Value, serde_json::Error> {
    // Fast path: standard parse
    let err = match serde_json::from_str(raw) {
        Ok(v) => return Ok(v),
        Err(e) => e,
    };

    let Some(lead) = json_lead_byte(raw) else {
        return Err(err);
    };

    let candidate = repair_json_single_pass(raw);
    match serde_json::from_str::<serde_json::Value>(&candidate) {
        Ok(v) if shape_matches_lead(lead, &v) => {
            tracing::warn!(
                raw_len = raw.len(),
                raw_prefix = %prefix(raw),
                "repaired malformed tool-call JSON"
            );
            Ok(v)
        }
        Ok(v) => {
            tracing::warn!(
                raw_len = raw.len(),
                raw_prefix = %prefix(raw),
                repaired_shape = shape_name(&v),
                "rejected JSON repair that changed the top-level shape; \
                 likely concatenated or truncated tool-call arguments"
            );
            Err(err)
        }
        Err(_) => Err(err),
    }
}

/// Strictly O(N), panic-free, terminating single-pass structural JSON repair:
/// - escapes raw `\n`/`\r`/`\t` inside string literals
/// - removes trailing commas immediately before `}` or `]` (or EOF)
/// - closes an unclosed trailing string (stripping any dangling `\`)
/// - closes unclosed `{` / `[` delimiters in LIFO order
fn repair_json_single_pass(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut out = String::with_capacity(trimmed.len().saturating_add(16));
    let mut stack: Vec<char> = Vec::new();
    let mut in_string = false;
    let mut escaped = false;

    for ch in trimmed.chars() {
        if in_string {
            if escaped {
                escaped = false;
                out.push(ch);
                continue;
            }
            match ch {
                '\\' => {
                    escaped = true;
                    out.push(ch);
                }
                '"' => {
                    in_string = false;
                    out.push(ch);
                }
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                other => out.push(other),
            }
            continue;
        }

        match ch {
            '"' => {
                in_string = true;
                out.push('"');
            }
            '{' => {
                stack.push('}');
                out.push('{');
            }
            '[' => {
                stack.push(']');
                out.push('[');
            }
            '}' | ']' => {
                strip_trailing_comma(&mut out);
                if stack.last() == Some(&ch) {
                    stack.pop();
                }
                out.push(ch);
            }
            other => out.push(other),
        }
    }

    if in_string {
        if escaped {
            // Drop dangling backslash before closing quote.
            out.pop();
        }
        out.push('"');
    }

    strip_trailing_comma(&mut out);
    if out.trim_end().ends_with(':') {
        out.push_str("null");
    }

    while let Some(close) = stack.pop() {
        strip_trailing_comma(&mut out);
        out.push(close);
    }

    out
}

fn strip_trailing_comma(out: &mut String) {
    let trimmed_len = out.trim_end().len();
    if out[..trimmed_len].ends_with(',') {
        out.truncate(trimmed_len - 1);
    }
}

/// Conservative check: the first non-whitespace byte if it is a JSON
/// structural character (`{`, `[`, `"`), else `None`.
fn json_lead_byte(s: &str) -> Option<u8> {
    match s.trim_start().as_bytes().first() {
        Some(b @ (b'{' | b'[' | b'"')) => Some(*b),
        _ => None,
    }
}

fn shape_matches_lead(lead: u8, value: &serde_json::Value) -> bool {
    match lead {
        b'{' => value.is_object(),
        b'[' => value.is_array(),
        b'"' => value.is_string(),
        _ => false,
    }
}

fn shape_name(value: &serde_json::Value) -> &'static str {
    match value {
        serde_json::Value::Null => "null",
        serde_json::Value::Bool(_) => "bool",
        serde_json::Value::Number(_) => "number",
        serde_json::Value::String(_) => "string",
        serde_json::Value::Array(_) => "array",
        serde_json::Value::Object(_) => "object",
    }
}

const PREFIX_CHARS: usize = 200;

fn prefix(raw: &str) -> &str {
    match raw.char_indices().nth(PREFIX_CHARS) {
        Some((idx, _)) => &raw[..idx],
        None => raw,
    }
}
