//! Bounded semantic evidence, separate from resume's flat searchable text.

use std::path::Path;

use serde::Serialize;

use crate::session::conversation::context_view::is_compact_summary_text;
use crate::types::AssistantBlock;
use crate::types::SessionMeta;
use crate::types::TranscriptEntry;
use crate::types::TranscriptItem;

/// Budgets measured on real sessions: two compacts' key sections plus the
/// prioritized messages describe a session's main work and where it stopped,
/// while full compact text grew digests 3-10x and biased them toward the end.
const SESSION_CHARS: usize = 6_000;
/// Per compact; the two newest non-empty compacts are included.
const COMPACT_CHARS: usize = 2_000;
const COMPACTS: usize = 2;
const USER_CHARS: usize = 500;
const ASSISTANT_CHARS: usize = 400;

/// Ephemeral prompt data, not a persistent or addon contract.
#[derive(Debug, Serialize)]
pub struct SessionDigest {
    pub session_id: String,
    pub title: String,
    pub updated_at: String,
    pub project: String,
    /// Key sections of the newest compacts, oldest first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub compacts: Vec<String>,
    pub messages: Vec<MessageExcerpt>,
    pub omitted_messages: usize,
}

#[derive(Debug, Serialize)]
pub struct MessageExcerpt {
    pub role: &'static str,
    pub text: String,
}

impl SessionDigest {
    pub fn build(session: &SessionMeta, entries: &[TranscriptEntry]) -> Option<Self> {
        if !entries
            .iter()
            .any(|entry| real_user_text(&entry.item).is_some())
        {
            return None;
        }
        // Newest first; the first one anchors which messages are "new".
        let mut found: Vec<(usize, &str, &[TranscriptItem])> = entries
            .iter()
            .enumerate()
            .rev()
            .filter_map(|(index, entry)| match &entry.item {
                TranscriptItem::Compact {
                    summary, messages, ..
                } if !summary.trim().is_empty() => {
                    Some((index, summary.as_str(), messages.as_slice()))
                }
                _ => None,
            })
            .take(COMPACTS)
            .collect();
        let compact = found.first().copied();
        let start = compact.map_or(0, |(index, _, _)| index + 1);
        // Compaction can leave a real conversation tail outside its summary.
        // Include that retained tail before newly appended messages, skipping
        // the synthetic summary user turn through the same excerpt extractor.
        let retained = compact.map_or(&[][..], |(_, _, messages)| messages);
        let excerpts: Vec<_> = retained
            .iter()
            .chain(entries[start..].iter().map(|entry| &entry.item))
            .filter_map(message_excerpt)
            .collect();
        let project = Path::new(&session.cwd)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("");
        let mut digest = Self {
            session_id: session.session_id.clone(),
            title: excerpt(session.display_title().unwrap_or("Untitled"), 200),
            updated_at: session.updated_at.clone(),
            project: excerpt(project, 100),
            compacts: {
                found.reverse();
                found
                    .iter()
                    .map(|(_, summary, _)| compact_excerpt(summary))
                    .collect()
            },
            messages: Vec::new(),
            omitted_messages: excerpts.len(),
        };

        // Select by importance, then restore chronological order. Retain the
        // outcome first, user intent from both ends next, other replies last.
        let final_reply = excerpts
            .iter()
            .rposition(|message| message.role == "assistant");
        let users: Vec<_> = excerpts
            .iter()
            .enumerate()
            .filter_map(|(index, message)| (message.role == "user").then_some(index))
            .collect();
        let mut priority = Vec::new();
        if let Some(index) = final_reply {
            priority.push(index);
        }
        for offset in 0..users.len().div_ceil(2) {
            priority.push(users[offset]);
            let tail = users.len() - 1 - offset;
            if tail != offset {
                priority.push(users[tail]);
            }
        }
        priority.extend(
            excerpts
                .iter()
                .enumerate()
                .rev()
                .filter_map(|(index, message)| {
                    (message.role == "assistant" && Some(index) != final_reply).then_some(index)
                }),
        );
        let mut selected = Vec::new();
        let mut current_chars = serialized_chars(&digest);
        for index in priority {
            let message = &excerpts[index];
            let candidate = MessageExcerpt {
                role: message.role,
                text: message.text.clone(),
            };
            let item_chars = serialized_item_chars(&candidate);
            let comma = usize::from(!selected.is_empty());
            let prev_omitted_digits = decimal_digits(digest.omitted_messages);
            let next_omitted = digest.omitted_messages - 1;
            let next_omitted_digits = decimal_digits(next_omitted);
            let candidate_total = current_chars
                .saturating_add(item_chars)
                .saturating_add(comma)
                .saturating_sub(prev_omitted_digits.saturating_sub(next_omitted_digits));
            if candidate_total <= SESSION_CHARS {
                digest.omitted_messages = next_omitted;
                current_chars = candidate_total;
                selected.push(index);
            }
        }
        // Selected excerpts were temporarily inserted in priority order.
        selected.sort_unstable();
        digest.messages = selected
            .into_iter()
            .map(|index| {
                let message = &excerpts[index];
                MessageExcerpt {
                    role: message.role,
                    text: message.text.clone(),
                }
            })
            .collect();
        Some(digest)
    }
}

fn real_user_text(item: &TranscriptItem) -> Option<std::borrow::Cow<'_, str>> {
    match item {
        TranscriptItem::User { text, .. }
            if !text.trim().is_empty() && !is_compact_summary_text(text) =>
        {
            crate::session::conversation::input::authored_text(item).map(std::borrow::Cow::Owned)
        }
        _ => None,
    }
}

fn message_excerpt(item: &TranscriptItem) -> Option<MessageExcerpt> {
    if let Some(text) = real_user_text(item) {
        return Some(MessageExcerpt {
            role: "user",
            text: excerpt(&text, USER_CHARS),
        });
    }
    let TranscriptItem::Assistant { content, .. } = item else {
        return None;
    };
    let text = content
        .iter()
        .filter_map(AssistantBlock::text)
        .collect::<Vec<_>>()
        .join("\n");
    (!text.trim().is_empty()).then(|| MessageExcerpt {
        role: "assistant",
        text: excerpt(&text, ASSISTANT_CHARS),
    })
}

/// Keep intent and conclusions when a long pasted message needs clipping.
fn excerpt(text: &str, max: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = text.chars().count();
    if count <= max {
        return text;
    }
    let marker = " …[truncated]… ";
    let available = max.saturating_sub(marker.chars().count());
    let head: String = text.chars().take(available.div_ceil(2)).collect();
    let tail: String = text.chars().skip(count - available / 2).collect();
    format!("{head}{marker}{tail}")
}

/// Canonical heading form for matching summary sections across prompt
/// versions: no markdown decoration, no leading numbering, lowercase, single
/// spaces, no trailing colon.
fn normalize_heading(line: &str) -> String {
    let trimmed = line.trim().trim_start_matches('#').trim();
    let trimmed = trimmed
        .trim_matches(|c: char| matches!(c, '*' | '_' | '`' | ' '))
        .replace(['*', '_', '`'], "");
    let without_number = strip_leading_number(trimmed.trim());
    let normalized = without_number
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    normalized.trim_end_matches([':', '：']).to_string()
}

/// Drop a leading section number such as `1.`, `2)`, `3:` or `4、` only when
/// it is separated from the title. `3D printing` keeps its meaning.
fn strip_leading_number(text: &str) -> &str {
    let mut end = 0;
    let mut saw_digit = false;
    for (index, ch) in text.char_indices() {
        if ch.is_ascii_digit() {
            saw_digit = true;
            end = index + ch.len_utf8();
        } else if saw_digit && matches!(ch, '.' | ')' | ':' | '：' | '、') {
            end = index + ch.len_utf8();
        } else {
            break;
        }
    }
    if !saw_digit {
        return text;
    }
    let rest = &text[end..];
    if rest.chars().next().is_none_or(char::is_whitespace) {
        rest.trim_start()
    } else {
        text
    }
}

/// Selected sections of the current 7-section summary plus headings from
/// older summary formats and split-turn prefixes. The digest describes the
/// session's main work and where it stopped, not the whole summary.
fn is_relevant_heading(heading: &str) -> bool {
    matches!(
        heading,
        // Current summary prompt: Task Overview, Progress, Key Findings, Next Steps
        "task overview"
            | "progress"
            | "key findings"
            | "next steps"
            // Legacy summary formats and split-turn prefixes
            | "goal"
            | "original request"
            | "key decisions"
            | "current work"
            | "early progress"
            | "summary"
            | "outcome"
    )
}

fn compact_excerpt(summary: &str) -> String {
    // Section names are hints, not a schema. Unknown summary formats still
    // contribute a representative excerpt instead of disappearing.
    let mut sections = Vec::new();
    let mut current = String::new();
    let mut relevant = false;
    for line in summary.lines() {
        if line.trim_start().starts_with('#') {
            if relevant && !current.trim().is_empty() {
                sections.push(std::mem::take(&mut current));
            }
            current.clear();
            relevant = is_relevant_heading(&normalize_heading(line));
        }
        if relevant {
            current.push_str(line);
            current.push('\n');
        }
    }
    if relevant && !current.trim().is_empty() {
        sections.push(current);
    }
    if sections.is_empty() {
        excerpt(summary, COMPACT_CHARS)
    } else {
        // Bound each section before combining so a verbose Goal cannot crowd
        // out the session's decisions and outcome.
        let per_section = COMPACT_CHARS / sections.len();
        let text = sections
            .iter()
            .map(|section| excerpt(section, per_section.max(40)))
            .collect::<Vec<_>>()
            .join("\n");
        excerpt(&text, COMPACT_CHARS)
    }
}

fn serialized_chars(digest: &SessionDigest) -> usize {
    // These structs contain only strings and integers; serialization cannot
    // fail. Keep explicit handling rather than panicking on that assumption.
    match serde_json::to_string(digest) {
        Ok(text) => text.chars().count(),
        Err(_) => usize::MAX,
    }
}

fn serialized_item_chars(item: &MessageExcerpt) -> usize {
    match serde_json::to_string(item) {
        Ok(text) => text.chars().count(),
        Err(_) => usize::MAX,
    }
}

fn decimal_digits(n: usize) -> usize {
    if n == 0 {
        return 1;
    }
    let mut v = n;
    let mut digits = 0;
    while v > 0 {
        v /= 10;
        digits += 1;
    }
    digits
}
