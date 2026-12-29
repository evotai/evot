//! Summarization prompts — system prompt and user prompt templates.

/// System prompt for all summarization calls.
pub const SYSTEM_PROMPT: &str = "\
You are a context summarization assistant. Your task is to read a conversation \
between a user and an AI coding assistant, then produce a structured summary \
following the exact format specified.\n\n\
Do NOT continue the conversation. Do NOT respond to any questions in the \
conversation. ONLY output the structured summary wrapped in <summary> tags.\n\n\
Distinguish user requests from automated <task-notification> events, even when \
both use the user role. Preserve background-task IDs, descriptions, status, and \
output locations alongside pending work. Preserve the user's language preferences.";

/// Section headings of the current 7-section summary format, without their
/// `## N. ` numbering. Readers of summaries (session search digests) match
/// against these, so a prompt format change must update this list too.
pub const SUMMARY_SECTION_HEADINGS: [&str; 7] = [
    "Task Overview",
    "Progress",
    "Key Findings",
    "Errors & Fixes",
    "Active Context",
    "Next Steps",
    "Commitments & Constraints",
];

/// Shared output format aligned with agy's 7-section high-fidelity handoff.
/// Preserves multi-track objectives, exhaustive errors/fixes, pending user
/// handoffs, and standing constraints across repeated compactions.
const FORMAT: &str = "\
Wrap your final summary in <summary></summary> tags. Use this EXACT 7-section structure:\n\n\
<summary>\n\
## 1. Task Overview\n\
- User's core request(s), success criteria, and requested deliverables (track parallel tracks explicitly if multiple objectives are active). Record exact target IDs, PR/issue URLs, or recipients.\n\
- Scope boundaries and any resolved ambiguities.\n\n\
## 2. Progress\n\
- Completed work with concrete references (full file paths, verification commands run and their outcomes, commit hashes, URLs).\n\
- Distinguish completed edits from files that were only read/inspected, and never mark unverified test commands as passed.\n\
- Explicitly flag any just-completed tool result or background event that has NOT yet been reported to the user.\n\n\
## 3. Key Findings\n\
- Technical constraints, requirements, root causes, and key decisions with rationale.\n\n\
## 4. Errors & Fixes\n\
- Key errors, failed commands, or test/build failures that affect remaining work (unresolved blockers, non-obvious fixes, and abandoned approaches not to repeat); omit trivial resolved typos.\n\n\
## 5. Active Context\n\
- Running or recently finished background tasks/timers/crons (with task IDs and output paths), live branches/environments, caches, and working assumptions.\n\n\
## 6. Next Steps\n\
- Priority-ordered, concrete remaining work (files to modify, verification commands, deliverables, cleanup, open blockers). Preserve specific checklist items instead of collapsing them.\n\n\
## 7. Commitments & Constraints\n\
- Standing rules, user language preference, formatting requirements, promises made to the user, and boundaries on tools/approach/scope.\n\
</summary>\n\n\
Guidelines:\n\
- Target under 800 words total using dense, high-signal bullets rather than prose; raw session history remains searchable on demand via search_transcript if exact historical lines are needed later.\n\
- Be concise but complete — err on the side of including concrete details needed to prevent duplicate work, omitted plan steps, repeated mistakes, or broken promises.\n\
- Keep exact file paths, identifiers, commands, task IDs, and error messages; drop raw tool output otherwise.\n\
- Omit truly obsolete detail that cannot affect remaining work.\n\
- The summary must stand alone for an LLM resuming immediately with zero redundant work.";

/// Initial summarization prompt (no previous summary).
pub const INITIAL_PROMPT: &str = "\
The messages above are a conversation to summarize. Create a context checkpoint \
summary that another LLM will use to continue the work.\n\n";

/// Update prompt (merge new messages into existing summary).
pub const UPDATE_PROMPT: &str = "\
A previous summary exists. New messages were sent since that summary. Rewrite the \
summary so it covers both, merging rather than appending: keep goals, constraints, \
and decisions that still matter, fold completed items into Progress, and drop what \
is obsolete. The result must not grow with each update.\n\n";

/// Turn prefix summarization prompt (for split turns).
pub const TURN_PREFIX_PROMPT: &str = "\
This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.\n\n\
Summarize the prefix to provide context for the retained suffix. \
Wrap your final summary in <summary> tags.\n\n\
<summary>\n\
## Original Request\n\
[What did the user ask for in this turn?]\n\n\
## Early Progress\n\
- [Key decisions and work done in the prefix]\n\n\
## Context for Suffix\n\
- [Information needed to understand the retained recent work]\n\
</summary>\n\n\
Be concise. Focus on what's needed to understand the kept suffix.";

/// Extract the summary content from `<summary>` tags. If the LLM omits the
/// closing tag (common with truncated output), take everything after the opening
/// tag. If no tags are present, return the raw text.
pub fn extract_summary(raw: &str) -> String {
    const OPEN: &str = "<summary>";
    const CLOSE: &str = "</summary>";

    let lowercase = raw.to_ascii_lowercase();
    if let Some(start) = lowercase.find(OPEN) {
        let content_start = start + OPEN.len();
        let after_open = &raw[content_start..];
        if let Some(end) = lowercase[content_start..].find(CLOSE) {
            return after_open[..end].trim().to_string();
        }
        return after_open.trim().to_string();
    }
    raw.trim().to_string()
}

/// Append optional user guidance to the task instructions, outside the
/// `<conversation>` data block.
fn with_custom_instructions(mut prompt: String, instructions: Option<&str>) -> String {
    if let Some(instructions) = instructions.filter(|value| !value.trim().is_empty()) {
        prompt.push_str("\n\nAdditional focus: ");
        prompt.push_str(instructions.trim());
    }
    prompt
}

/// Build the user message for initial summarization.
pub fn format_initial(conversation: &str, custom_instructions: Option<&str>) -> String {
    with_custom_instructions(
        format!("<conversation>\n{conversation}\n</conversation>\n\n{INITIAL_PROMPT}{FORMAT}"),
        custom_instructions,
    )
}

/// Build the user message for incremental update.
pub fn format_update(
    conversation: &str,
    previous_summary: &str,
    custom_instructions: Option<&str>,
    previous_summary_over_soft_cap: bool,
) -> String {
    let length_guidance = if previous_summary_over_soft_cap {
        "\n\nIMPORTANT: Keep the updated summary near the current summary's length. \
         Condense or remove the least important details while preserving goals, \
         decisions, file paths, unresolved work, and the latest state."
    } else {
        ""
    };
    with_custom_instructions(
        format!(
            "<conversation>\n{conversation}\n</conversation>\n\n\
             <previous-summary>\n{previous_summary}\n</previous-summary>\n\n\
             {UPDATE_PROMPT}{FORMAT}{length_guidance}"
        ),
        custom_instructions,
    )
}

/// Build the user message for turn prefix summarization. `/compact`
/// instructions apply to the split prefix as well as to the history.
pub fn format_turn_prefix(turn_prefix_text: &str, custom_instructions: Option<&str>) -> String {
    with_custom_instructions(
        format!("<conversation>\n{turn_prefix_text}\n</conversation>\n\n{TURN_PREFIX_PROMPT}"),
        custom_instructions,
    )
}
