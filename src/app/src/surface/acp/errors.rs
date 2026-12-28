//! Failures as ACP errors a client can show as written.
//!
//! Clients show `error.message`, and some read nothing else, so it carries
//! evot's own reason instead of the generic JSON-RPC text. REPL commands in
//! that reason are rewritten as the terminal commands an ACP user can run;
//! `data` keeps the original. A missing or revoked cloud login answers with
//! ACP's `auth_required` (-32000), which clients treat as "sign in, then
//! retry".

use agent_client_protocol_schema::v1 as acp;
use serde_json::Value;

use crate::base::error::EvotError;

const SIGN_IN: &str = "evot needs you to sign in. Run `evot login` in a terminal, then retry.";
const NO_MODEL: &str =
    "evot has no model to use. Run `evot login` in a terminal, or add a provider, then retry.";

/// Markers evot itself writes when the cloud login is missing or was refused
/// (`auth::recovery`). Provider auth failures without them, such as a wrong
/// BYOK key, are not a sign-in problem.
const SIGN_IN_MARKERS: [&str; 2] = ["session_revoked", "run evot login"];

/// No provider is configured: nothing to run until the user signs in or adds
/// one.
pub(super) fn no_model() -> acp::Error {
    with_message(acp::Error::auth_required(), NO_MODEL)
}

/// An evot error from a request or a prompt's submission.
pub(super) fn internal(error: EvotError) -> acp::Error {
    let text = match error {
        EvotError::Conf(text)
        | EvotError::Session(text)
        | EvotError::Run(text)
        | EvotError::Store(text)
        | EvotError::Agent(text)
        | EvotError::Cli(text)
        | EvotError::Privacy(text) => text,
        other => other.to_string(),
    };
    failure(acp::Error::internal_error(), &text)
}

/// The error that ended a prompt's run.
pub(super) fn run_failed(text: &str) -> acp::Error {
    failure(acp::Error::internal_error(), text)
}

/// `base`'s code with `text` as the message, or `auth_required` when `text`
/// says the cloud login is missing.
pub(super) fn failure(base: acp::Error, text: &str) -> acp::Error {
    let lower = text.to_ascii_lowercase();
    let base = if SIGN_IN_MARKERS.iter().any(|marker| lower.contains(marker)) {
        with_message(acp::Error::auth_required(), SIGN_IN)
    } else {
        let message = for_terminal(text.trim());
        if message.is_empty() {
            base
        } else {
            with_message(base, &message)
        }
    };
    base.data(Value::from(text))
}

fn with_message(mut error: acp::Error, message: &str) -> acp::Error {
    message.clone_into(&mut error.message);
    error
}

/// Rewrite REPL slash commands (`/login`, `/update`) as the `evot`
/// subcommands that do the same from a terminal. Only whole words, so paths
/// and URLs that contain them stay as they are.
fn for_terminal(text: &str) -> String {
    const COMMANDS: [(&str, &str); 2] = [("/login", "`evot login`"), ("/update", "`evot update`")];
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    'scan: while !rest.is_empty() {
        let at_word_start = out
            .chars()
            .last()
            .is_none_or(|previous| previous.is_whitespace() || previous == '(');
        if at_word_start {
            for (command, replacement) in COMMANDS {
                let Some(after) = rest.strip_prefix(command) else {
                    continue;
                };
                let ends_word = after
                    .chars()
                    .next()
                    .is_none_or(|next| !next.is_alphanumeric() && !matches!(next, '/' | '-' | '_'));
                if ends_word {
                    out.push_str(replacement);
                    rest = after;
                    continue 'scan;
                }
            }
        }
        let mut chars = rest.chars();
        if let Some(next) = chars.next() {
            out.push(next);
        }
        rest = chars.as_str();
    }
    out
}
