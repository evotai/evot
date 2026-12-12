//! Per-turn prompt sections appended after the static base.
//!
//! The static base (see [`super::SystemPrompt::base`]) is built once and stays
//! constant for the process. These sections vary per request — by interaction
//! mode and by runtime state (sandbox, variables) — so they live after the
//! prompt-cache boundary and are recomputed each turn.
//!
//! All dynamic section text lives here, and the mode-to-section policy is the
//! single `match` in [`dynamic_sections`].

use super::Section;

/// What kind of interaction this turn is, distilled from the agent's tool mode.
///
/// Kept free of the runtime payloads `ToolMode` carries (ask-user callbacks)
/// so the prompt layer stays independent of tool wiring.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptMode {
    /// REPL with a human at the terminal.
    Interactive,
    /// Oneshot / API / channel-driven, no human to converse with.
    Headless,
    /// Forked, read-only conversation.
    Readonly,
    /// Tool-free conversation: no shell, so sandbox and variable notes are moot.
    Chat,
}

/// Runtime inputs that decide which dynamic sections apply this turn.
pub struct DynamicContext {
    pub mode: PromptMode,
    pub variables: Vec<String>,
}

/// Response-language guideline. Meaningful only for a human at the terminal,
/// so it rides on [`PromptMode::Interactive`].
const LANGUAGE_SECTION: &str = "\
Use the language established by the user's requests and preferences. \
Runtime notifications and tool output do not change that language. \
Technical terms, code, identifiers, file paths, and command names stay \
in their original form — never translate them.";

fn variables_text(names: &[String]) -> String {
    format!(
        "Available variables: {}\n\n\
         These variables are automatically available in all bash commands \
         as environment variables. Use $VAR_NAME to reference them.\n\
         Do not print, echo, or expose variable values.",
        names.join(", ")
    )
}

/// Assemble the per-turn sections for the given context.
///
/// Order matches the prompt: the mode section first, then runtime state.
pub fn dynamic_sections(ctx: &DynamicContext) -> Vec<Section> {
    let mut sections = Vec::new();

    match ctx.mode {
        PromptMode::Interactive => sections.push(Section {
            name: "language",
            text: LANGUAGE_SECTION.to_string(),
        }),
        PromptMode::Headless | PromptMode::Readonly => {}
        // Variable names only matter to a shell.
        PromptMode::Chat => return sections,
    }

    if !ctx.variables.is_empty() {
        sections.push(Section {
            name: "variables",
            text: variables_text(&ctx.variables),
        });
    }

    sections
}

pub(crate) fn prompt_mode(mode: crate::agent::tools::ToolMode) -> PromptMode {
    use crate::agent::tools::ToolMode;
    match mode {
        ToolMode::Interactive => PromptMode::Interactive,
        ToolMode::Headless => PromptMode::Headless,
        ToolMode::Readonly => PromptMode::Readonly,
        ToolMode::Chat => PromptMode::Chat,
    }
}
