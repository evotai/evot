//! Error classification for the Google AI Ultra Interactions endpoint
//! (`:createPerUserQuota`).
//!
//! Bodies arrive in three shapes: a JSON object, a JSON array of
//! `google.rpc.Status` objects (401 and gateway 403s), and an SSE
//! `event: error` frame. Only per-minute 429s are retryable; monthly/daily
//! plan allowances and models outside the plan must fail immediately.

use reqwest::header::HeaderMap;

use crate::provider::error::is_context_overflow_message;
use crate::provider::error::is_overloaded_message;
use crate::provider::error::ProviderError;

const UPGRADE_URL: &str = "https://ai.dev/ultra";
const GUIDE_URL: &str = "https://ai.dev/connect";
const SIGN_IN_AGAIN: &str = "Run /login google-ai-ultra to sign in again.";
/// Google sends a short default Retry-After (such as 30 s) when it has no
/// reset time; only longer values represent a quota reset window.
const MIN_RESET_SECONDS: u64 = 300;

#[derive(Debug, Default)]
struct ParsedQuota {
    allowance: bool,
    limit: Option<i64>,
}

#[derive(Debug)]
struct ParsedGoogleError {
    message: String,
    reason: Option<String>,
    quota: Option<ParsedQuota>,
}

enum RateLimitKind {
    PerMinute,
    NotOnPlan,
    Allowance {
        explained: bool,
        reset_seconds: Option<u64>,
    },
}

/// Classify a non-2xx HTTP response from `interactions:createPerUserQuota`.
pub fn classify_google_interactions_error(
    status: u16,
    headers: &HeaderMap,
    body: &str,
    model_id: &str,
) -> ProviderError {
    let parsed = parse_error_body(body);
    let format_msg = |hint: Option<String>| -> String {
        let mut parts = vec![format!("HTTP {status}")];
        if !parsed.message.trim().is_empty() {
            parts.push(parsed.message.trim().to_string());
        }
        if let Some(hint) = hint.filter(|h| !h.trim().is_empty()) {
            parts.push(hint);
        }
        parts.join(" ")
    };

    if status == 413 || is_context_overflow_message(&parsed.message) {
        return ProviderError::ContextOverflow {
            message: format_msg(None),
        };
    }

    if status == 429 {
        return match classify_rate_limit(&parsed, headers) {
            RateLimitKind::PerMinute => ProviderError::RateLimited {
                message: format_msg(None),
            },
            RateLimitKind::NotOnPlan => {
                ProviderError::Other(format_msg(Some(not_on_plan(model_id))))
            }
            RateLimitKind::Allowance {
                explained,
                reset_seconds,
            } => {
                let resets_in = reset_seconds.map(format_duration);
                let learn_more = format!("Learn more: {GUIDE_URL}");
                let hint = if explained {
                    let mut parts = Vec::new();
                    if let Some(resets) = resets_in {
                        parts.push(format!("Resets in {resets}."));
                    }
                    parts.push(learn_more);
                    parts.join(" ")
                } else {
                    let reset_clause = resets_in
                        .map(|r| format!(" (resets in {r})"))
                        .unwrap_or_default();
                    format!(
                        "Monthly Google AI Ultra allowance reached{reset_clause}. Use a Gemini API key until then. {learn_more}"
                    )
                };
                ProviderError::Other(format_msg(Some(hint)))
            }
        };
    }

    if status == 400 {
        let lower = parsed.message.to_ascii_lowercase();
        let hint = if lower.contains("not supported for per-user quota")
            || lower.contains("isn't supported for this request")
            || lower.contains("aren't supported for this request")
        {
            Some(not_on_plan(model_id))
        } else {
            None
        };
        return ProviderError::InvalidRequest(format_msg(hint));
    }

    if status == 401 {
        return ProviderError::Auth(format_msg(Some(SIGN_IN_AGAIN.to_string())));
    }

    if status == 402 || status == 403 {
        let lower = parsed.message.to_ascii_lowercase();
        let reason = parsed.reason.as_deref().unwrap_or("");
        let hint = if status == 403
            && (reason == "ACCESS_TOKEN_SCOPE_INSUFFICIENT"
                || lower.contains("insufficient authentication scopes"))
        {
            SIGN_IN_AGAIN.to_string()
        } else if status == 403
            && (reason == "SERVICE_DISABLED" || lower.contains("oauth client is not authorized"))
        {
            "The Google AI Ultra plan is currently unavailable in Evot.".to_string()
        } else {
            format!(
                "Your Google account does not have an eligible Google AI Ultra plan. Upgrade at {UPGRADE_URL}, or use a Gemini API key."
            )
        };
        return ProviderError::Auth(format_msg(Some(hint)));
    }

    if status == 529 || is_overloaded_message(&parsed.message) {
        return ProviderError::Overloaded(format_msg(None));
    }

    if status == 408 || status == 425 || (500..600).contains(&status) {
        return ProviderError::Transient {
            message: format_msg(None),
        };
    }

    if (400..500).contains(&status) {
        return ProviderError::Other(format_msg(None));
    }

    ProviderError::Api(format_msg(None))
}

fn classify_rate_limit(error: &ParsedGoogleError, headers: &HeaderMap) -> RateLimitKind {
    let wait = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());

    let lower = error.message.to_ascii_lowercase();
    let allowance_message = is_allowance_message(&lower);
    let sanitized_limit = parse_sanitized_period_limit(&lower);

    let upgrade_only = error.message.contains("Please upgrade your tier")
        && !error.message.contains("Please retry in")
        && wait.is_none();

    if sanitized_limit == Some(Some(0))
        || (!allowance_message
            && (error.quota.as_ref().and_then(|q| q.limit) == Some(0) || upgrade_only))
    {
        return RateLimitKind::NotOnPlan;
    }

    if allowance_message
        || sanitized_limit.is_some()
        || error.quota.as_ref().is_some_and(|q| q.allowance)
        || wait.is_some_and(|secs| secs >= MIN_RESET_SECONDS)
    {
        return RateLimitKind::Allowance {
            explained: allowance_message,
            reset_seconds: wait.filter(|secs| *secs >= MIN_RESET_SECONDS),
        };
    }

    RateLimitKind::PerMinute
}

/// Match Google's allowance wording, e.g.
/// "You've reached your monthly Google AI Ultra allowance in third-party apps."
fn is_allowance_message(lower: &str) -> bool {
    let Some(pos) = lower
        .find("reached your monthly")
        .or_else(|| lower.find("reached today's"))
    else {
        return false;
    };
    let tail = &lower[pos..];
    tail.contains("allowance") || tail.contains("limit")
}

/// Match sanitized rate-limit strings like:
/// `rate limit exceeded (limit: 0 tokens per month)` or
/// `rate limit exceeded for model X (allowance per day)`.
/// Returns `Some(Some(limit))` when a numeric limit is present, `Some(None)`
/// when a monthly/daily period limit is present without an explicit number.
fn parse_sanitized_period_limit(lower: &str) -> Option<Option<i64>> {
    let start = lower.find("rate limit exceeded")?;
    let rest = &lower[start..];
    let open = rest.find('(')?;
    let inner_rest = &rest[open + 1..];
    let close = inner_rest.find(')')?;
    let inner = inner_rest[..close].trim();

    let has_period = inner.ends_with("per month") || inner.ends_with("per day");
    let has_unit = inner.contains("tokens")
        || inner.contains("requests")
        || inner.contains("usage")
        || inner.contains("allowance");
    if !has_period || !has_unit {
        return None;
    }

    let limit = inner.strip_prefix("limit:").and_then(|after| {
        after
            .trim_start()
            .split_ascii_whitespace()
            .next()
            .and_then(|num| num.parse::<i64>().ok())
    });
    Some(limit)
}

fn not_on_plan(model_id: &str) -> String {
    format!("{model_id} is not available on the Google AI Ultra plan. Choose another model.")
}

/// Format seconds as `12d 4h`, `5h 18m`, or `7m` rounded up to whole minutes.
fn format_duration(seconds: u64) -> String {
    let total_minutes = seconds.div_ceil(60);
    let days = total_minutes / 1440;
    let hours = (total_minutes % 1440) / 60;
    let minutes = total_minutes % 60;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {minutes}m")
    } else {
        format!("{minutes}m")
    }
}

fn parse_error_body(body: &str) -> ParsedGoogleError {
    let trimmed = body.trim();
    let json_text = if trimmed.starts_with('{') || trimmed.starts_with('[') {
        Some(trimmed)
    } else {
        trimmed
            .lines()
            .find_map(|line| line.strip_prefix("data:").map(str::trim))
    };

    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(json_text.unwrap_or("")) else {
        return ParsedGoogleError {
            message: trimmed.to_string(),
            reason: None,
            quota: None,
        };
    };

    let first = parsed
        .as_array()
        .and_then(|arr| arr.first())
        .unwrap_or(&parsed);
    let Some(error) = first.get("error") else {
        return ParsedGoogleError {
            message: trimmed.to_string(),
            reason: None,
            quota: None,
        };
    };
    let Some(message) = error.get("message").and_then(serde_json::Value::as_str) else {
        return ParsedGoogleError {
            message: trimmed.to_string(),
            reason: None,
            quota: None,
        };
    };

    let details = error
        .get("details")
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let reason = details
        .iter()
        .find(|detail| {
            detail
                .get("@type")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|t| t.ends_with("google.rpc.ErrorInfo"))
        })
        .and_then(|detail| detail.get("reason"))
        .and_then(serde_json::Value::as_str)
        .map(String::from);

    let violations = details
        .iter()
        .find(|detail| {
            detail
                .get("@type")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|t| t.ends_with("google.rpc.QuotaFailure"))
        })
        .and_then(|detail| detail.get("violations"))
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let is_allowance_quota = |violation: &serde_json::Value| {
        violation
            .get("quotaId")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|id| {
                id.contains("Month")
                    || id.contains("Per30Days")
                    || id.contains("Week")
                    || id.contains("PerDay")
            })
    };

    let violation = violations
        .iter()
        .find(|v| is_allowance_quota(v))
        .or_else(|| violations.first());

    let quota = violation.map(|v| {
        let limit = v.get("quotaValue").and_then(|val| {
            val.as_i64()
                .or_else(|| val.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
        });
        ParsedQuota {
            allowance: is_allowance_quota(v),
            limit,
        }
    });

    ParsedGoogleError {
        message: message.to_string(),
        reason,
        quota,
    }
}
