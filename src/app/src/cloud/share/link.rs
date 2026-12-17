//! Recognise a share link without trusting it.
//!
//! `/share <something>` has to tell a link from other arguments without turning
//! evot into a fetcher of arbitrary URLs. So only the path is read —
//! `/share/<token>` or `/team/<token>` on any host — and the content is then
//! fetched from this client's own server, never from the host the user pasted.

/// Server ids are `token_urlsafe(16)`: 22 URL-safe base64 characters.
const ID_LEN: usize = 22;

fn is_share_id(candidate: &str) -> bool {
    candidate.len() == ID_LEN
        && candidate
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// The kind of synced session link determines the server's access policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionShareLink {
    Public(String),
    Team(String),
}

/// Parse a session share page. Fragments and viewer deep-link parameters are
/// ignored; the original host is never used to fetch content. Bare tokens are
/// deliberately not session import links.
pub fn parse_session_share_link(input: &str) -> Option<SessionShareLink> {
    if let Some(token) = parse_share_id(input, "/share/", "/session.json") {
        return Some(SessionShareLink::Public(token));
    }
    parse_share_id(input, "/team/", "/session.json").map(SessionShareLink::Team)
}

fn parse_share_id(input: &str, prefix: &str, json_suffix: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.contains(char::is_whitespace) {
        return None;
    }
    let without_scheme = trimmed
        .split_once("://")
        .map(|(scheme, rest)| {
            if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") {
                rest
            } else {
                ""
            }
        })
        .unwrap_or(trimmed);
    let path_start = without_scheme.find('/')?;
    let path = &without_scheme[path_start..];
    let path = path
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches('/');
    let rest = path.strip_prefix(prefix)?;
    let id = rest
        .strip_suffix(json_suffix)
        .or_else(|| rest.strip_suffix("/content"))
        .unwrap_or(rest);
    is_share_id(id).then(|| id.to_string())
}
