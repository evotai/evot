//! In-session transcript search tool (`search_transcript`).
//!
//! Allows the model to recover exact commands, errors, URLs, or outputs from
//! earlier turns of the *current* session — even after context compaction has
//! summarized older turns or micro-reclaim has cleared bulky tool results.
//! Searches `<session_dir>/transcript.jsonl` and optionally spilled outputs in
//! `<session_dir>/tool-results/` with bounded snippet output.

use std::fs::File;
use std::io::BufRead;
use std::io::BufReader;
use std::path::Path;
use std::path::PathBuf;

use async_trait::async_trait;
use grep::matcher::Matcher;
use grep::regex::RegexMatcherBuilder;
use serde_json::Value;

use crate::types::AgentTool;
use crate::types::Content;
use crate::types::Retention;
use crate::types::ToolContext;
use crate::types::ToolError;
use crate::types::ToolResult;

const DEFAULT_MAX_MATCHES: usize = 15;
const MAX_ALLOWED_MATCHES: usize = 50;
const SNIPPET_RADIUS_BYTES: usize = 180;
const MAX_RESULT_BYTES: usize = 24 * 1024;
const MAX_SPILL_FILES_SCANNED: usize = 64;
const MAX_SPILL_FILE_BYTES: u64 = 512 * 1024;

pub struct SearchTranscriptTool {
    session_dir: PathBuf,
}

impl SearchTranscriptTool {
    pub fn new(session_dir: PathBuf) -> Self {
        Self { session_dir }
    }
}

#[async_trait]
impl AgentTool for SearchTranscriptTool {
    fn name(&self) -> &str {
        "search_transcript"
    }

    fn label(&self) -> &str {
        "Search transcript"
    }

    fn can_run_concurrently(&self) -> bool {
        true
    }

    fn description(&self) -> &str {
        "Search the current session's full uncompacted transcript (`transcript.jsonl`) and \
         spilled tool outputs (`tool-results/`) for exact commands, errors, file paths, URLs, \
         or earlier reasoning that may have been summarized by context compaction. \
         Read-only; returns bounded snippets with sequence numbers or output filenames."
    }

    fn prompt_snippet(&self) -> Option<&str> {
        Some("Search earlier turns and spilled tool outputs of the current session (including before compaction)")
    }

    fn parameters_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Case-insensitive regex or literal substring to search for."
                },
                "role": {
                    "type": "string",
                    "enum": ["user", "assistant", "tool", "compact"],
                    "description": "Optional role filter for transcript entries."
                },
                "include_tool_results": {
                    "type": "boolean",
                    "description": "Also search spilled files in tool-results/ (default: true)."
                },
                "max_matches": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MAX_ALLOWED_MATCHES,
                    "description": "Maximum number of matching snippets to return (default: 15)."
                }
            },
            "required": ["query"]
        })
    }

    fn preview_command(&self, params: &Value) -> Option<String> {
        params["query"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|q| format!("{q:?}"))
    }

    async fn execute(&self, params: Value, ctx: ToolContext) -> Result<ToolResult, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let query = params["query"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidArgs("'query' must be a non-empty string".into()))?
            .to_string();
        let role_filter = params["role"]
            .as_str()
            .map(|s| s.trim().to_ascii_lowercase());
        let include_tool_results = params["include_tool_results"].as_bool().unwrap_or(true);
        let max_matches = params["max_matches"]
            .as_u64()
            .map(|n| (n as usize).clamp(1, MAX_ALLOWED_MATCHES))
            .unwrap_or(DEFAULT_MAX_MATCHES);

        let matcher = RegexMatcherBuilder::new()
            .case_insensitive(true)
            .build(&query)
            .or_else(|_| {
                RegexMatcherBuilder::new()
                    .case_insensitive(true)
                    .fixed_strings(true)
                    .build(&query)
            })
            .map_err(|e| ToolError::InvalidArgs(format!("invalid query {query:?}: {e}")))?;

        let session_dir = self.session_dir.clone();
        let report = tokio::task::spawn_blocking(move || {
            search_session_files(
                &session_dir,
                &matcher,
                role_filter.as_deref(),
                include_tool_results,
                max_matches,
            )
        })
        .await
        .map_err(|e| ToolError::Failed(format!("search_transcript task failed: {e}")))?;

        let text = if report.matches.is_empty() {
            format!(
                "No matches found for {query:?} (searched {} transcript entries and {} spilled tool-result files).",
                report.entries_scanned, report.files_scanned
            )
        } else {
            let mut out = format!(
                "Found {} match(es) for {query:?} (searched {} entries, {} tool-result files):\n\n",
                report.matches.len(),
                report.entries_scanned,
                report.files_scanned,
            );
            for (idx, hit) in report.matches.iter().enumerate() {
                let line = format!("{}. [{}] {}\n", idx + 1, hit.source, hit.snippet);
                if out.len() + line.len() > MAX_RESULT_BYTES {
                    out.push_str("\n[output truncated at 24 KiB]");
                    break;
                }
                out.push_str(&line);
            }
            if report.truncated {
                out.push_str(&format!(
                    "\n[Stopped at max_matches={max_matches}; refine query or raise max_matches to see more.]"
                ));
            }
            out
        };

        Ok(ToolResult {
            content: vec![Content::Text { text }],
            details: serde_json::json!({
                "query": query,
                "match_count": report.matches.len(),
                "entries_scanned": report.entries_scanned,
                "files_scanned": report.files_scanned,
                "truncated": report.truncated,
            }),
            retention: Retention::Normal,
        })
    }
}

/// Deterministic compaction auxiliary section pointing the model to the
/// session's persistent transcript and spilled outputs (aligned with agy's
/// `# Conversation Logs` checkpoint section).
pub fn format_conversation_logs_snapshot(session_dir: &Path) -> String {
    let transcript = session_dir.join("transcript.jsonl");
    let tool_results = session_dir.join("tool-results");
    format!(
        "# Conversation Logs\n\n\
         Full uncompacted session transcript: {}\n\
         Spilled tool outputs directory: {}\n\
         Use `search_transcript` to recover exact commands, errors, URLs, or outputs from before compaction, \
         or `read` on specific files under `tool-results/`.",
        transcript.display(),
        tool_results.display(),
    )
}

struct SearchHit {
    source: String,
    snippet: String,
}

struct SearchReport {
    matches: Vec<SearchHit>,
    entries_scanned: usize,
    files_scanned: usize,
    truncated: bool,
}

fn search_session_files(
    session_dir: &Path,
    matcher: &grep::regex::RegexMatcher,
    role_filter: Option<&str>,
    include_tool_results: bool,
    max_matches: usize,
) -> SearchReport {
    let mut report = SearchReport {
        matches: Vec::new(),
        entries_scanned: 0,
        files_scanned: 0,
        truncated: false,
    };

    // 1. Scan transcript.jsonl (newline-delimited JSON array batches of entries).
    let transcript_path = session_dir.join("transcript.jsonl");
    if let Ok(file) = File::open(&transcript_path) {
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let entries: Vec<&Value> = match &value {
                Value::Array(items) => items.iter().collect(),
                Value::Object(_) => vec![&value],
                _ => continue,
            };
            for entry in entries {
                let Some((role, text)) = extract_entry_text(entry) else {
                    continue;
                };
                if let Some(filter) = role_filter {
                    if role != filter {
                        continue;
                    }
                }
                report.entries_scanned += 1;
                if let Ok(Some(m)) = matcher.find(text.as_bytes()) {
                    let seq = entry["seq"].as_u64().unwrap_or(0);
                    let turn = entry["turn"].as_u64().unwrap_or(0);
                    let snippet = extract_snippet(&text, m.start(), m.end());
                    report.matches.push(SearchHit {
                        source: format!("seq={seq} turn={turn} role={role}"),
                        snippet,
                    });
                    if report.matches.len() >= max_matches {
                        report.truncated = true;
                        return report;
                    }
                }
            }
        }
    }

    // 2. Optionally scan spilled files under tool-results/ (newest first).
    if include_tool_results && role_filter.is_none_or(|r| r == "tool") {
        let spill_dir = session_dir.join("tool-results");
        if let Ok(read_dir) = std::fs::read_dir(&spill_dir) {
            let mut files: Vec<(std::time::SystemTime, PathBuf)> = read_dir
                .filter_map(Result::ok)
                .filter_map(|e| {
                    let meta = e.metadata().ok()?;
                    if !meta.is_file() || meta.len() > MAX_SPILL_FILE_BYTES {
                        return None;
                    }
                    let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                    Some((mtime, e.path()))
                })
                .collect();
            files.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, path) in files.into_iter().take(MAX_SPILL_FILES_SCANNED) {
                let Ok(content) = std::fs::read_to_string(&path) else {
                    continue;
                };
                report.files_scanned += 1;
                if let Ok(Some(m)) = matcher.find(content.as_bytes()) {
                    let line_no = content[..m.start()].bytes().filter(|&b| b == b'\n').count() + 1;
                    let name = path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| path.display().to_string());
                    let snippet = extract_snippet(&content, m.start(), m.end());
                    report.matches.push(SearchHit {
                        source: format!("tool-results/{name}:{line_no}"),
                        snippet,
                    });
                    if report.matches.len() >= max_matches {
                        report.truncated = true;
                        return report;
                    }
                }
            }
        }
    }

    report
}

fn extract_entry_text(entry: &Value) -> Option<(&'static str, String)> {
    let item = entry.get("item")?;
    let kind = item.get("type")?.as_str()?;
    match kind {
        "user" => {
            let text = extract_text_or_content(item);
            (!text.is_empty()).then_some(("user", text))
        }
        "assistant" => {
            let text = extract_text_or_content(item);
            (!text.is_empty()).then_some(("assistant", text))
        }
        "tool_call" => {
            let name = item["name"].as_str().unwrap_or("tool");
            let args = item
                .get("arguments")
                .map(|v| v.to_string())
                .unwrap_or_default();
            Some(("tool", format!("{name}({args})")))
        }
        "tool_result" => {
            let name = item["tool_name"]
                .as_str()
                .or_else(|| item["name"].as_str())
                .unwrap_or("tool");
            let body = extract_text_or_content(item);
            (!body.is_empty()).then_some(("tool", format!("{name}: {body}")))
        }
        "compact" => {
            let summary = item["summary"].as_str().unwrap_or("");
            (!summary.is_empty()).then_some(("compact", summary.to_string()))
        }
        _ => None,
    }
}

fn extract_text_or_content(item: &Value) -> String {
    let mut parts = Vec::new();
    if let Some(text) = item["text"].as_str().filter(|s| !s.is_empty()) {
        parts.push(text.to_string());
    }
    if let Some(output) = item["output"].as_str().filter(|s| !s.is_empty()) {
        parts.push(output.to_string());
    }
    if parts.is_empty() {
        if let Some(blocks) = item["content"].as_array() {
            for block in blocks {
                if let Some(text) = block["text"].as_str().filter(|s| !s.is_empty()) {
                    parts.push(text.to_string());
                } else if block["type"].as_str() == Some("tool_call") {
                    let name = block["name"].as_str().unwrap_or("tool");
                    parts.push(format!("{name}({})", block["arguments"]));
                }
            }
        }
    }
    parts.join("\n")
}

fn extract_snippet(text: &str, start: usize, end: usize) -> String {
    let lo = text.floor_char_boundary(start.saturating_sub(SNIPPET_RADIUS_BYTES));
    let hi = text.ceil_char_boundary((end + SNIPPET_RADIUS_BYTES).min(text.len()));
    let slice = text[lo..hi].replace(['\n', '\r'], " ");
    let collapsed: String = slice.split_whitespace().collect::<Vec<_>>().join(" ");
    let prefix = if lo > 0 { "…" } else { "" };
    let suffix = if hi < text.len() { "…" } else { "" };
    format!("{prefix}{collapsed}{suffix}")
}
