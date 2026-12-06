//! Encoded runs a value may hide in: base64 (`Basic …`, k8s secrets, data
//! fields) and percent-encoding (URLs, form bodies). A run whose decoding is
//! text is scanned again; what the rules find there masks the whole run.
use base64::Engine as _;
use regex::Regex;

use super::pack::DecodeDef;
use crate::base::error::EvotError;
use crate::base::error::Result;

pub(super) struct Patterns {
    base64: Regex,
    percent: Regex,
}

impl Patterns {
    pub fn new() -> Result<Self> {
        let compile =
            |p: &str| Regex::new(p).map_err(|e| EvotError::Conf(format!("privacy decode: {e}")));
        Ok(Self {
            base64: compile(r"[A-Za-z0-9+/_-]{8,}={0,2}")?,
            percent: compile(r"(?:[A-Za-z0-9._~+-]*%[0-9A-Fa-f]{2})+[A-Za-z0-9._~+-]*")?,
        })
    }

    /// Each run in `text` within the pack's lengths that decodes to text.
    pub fn runs(&self, text: &str, def: &DecodeDef) -> Vec<(usize, usize, String)> {
        if text.len() < def.min_len {
            return Vec::new();
        }
        let fits = |a: usize, b: usize| (def.min_len..=def.max_len).contains(&(b - a));
        let mut out = Vec::new();
        if def.base64 {
            for m in self
                .base64
                .find_iter(text)
                .filter(|m| fits(m.start(), m.end()))
            {
                if let Some(decoded) = base64_text(m.as_str()) {
                    out.push((m.start(), m.end(), decoded));
                }
            }
        }
        if def.percent && text.contains('%') {
            for m in self
                .percent
                .find_iter(text)
                .filter(|m| fits(m.start(), m.end()))
            {
                if let Some(decoded) = percent_text(m.as_str()) {
                    out.push((m.start(), m.end(), decoded));
                }
            }
        }
        out
    }
}

/// Decoded bytes that read as text: UTF-8, nearly all printable.
fn is_printable_text(text: &str) -> bool {
    let mut total = 0usize;
    let mut printable = 0usize;
    for c in text.chars() {
        total += 1;
        if !c.is_control() || matches!(c, '\n' | '\r' | '\t') {
            printable += 1;
        }
    }
    total >= 4 && printable * 100 >= total * 95
}

fn as_text(bytes: Vec<u8>) -> Option<String> {
    let text = String::from_utf8(bytes).ok()?;
    is_printable_text(&text).then_some(text)
}

fn base64_text(run: &str) -> Option<String> {
    let trimmed = run.trim_end_matches('=');
    // Base64 payloads can never have length 1 mod 4.
    if trimmed.len() % 4 == 1 {
        return None;
    }
    let mut has_lower = false;
    let mut has_upper = false;
    let mut has_url_safe = false;
    for &b in trimmed.as_bytes() {
        if b.is_ascii_lowercase() {
            has_lower = true;
        } else if b.is_ascii_uppercase() {
            has_upper = true;
        } else if b == b'-' || b == b'_' {
            has_url_safe = true;
        }
    }
    if !has_lower || !has_upper {
        return None;
    }
    // Standard and URL-safe alphabets are identical on [A-Za-z0-9]; only pick
    // URL_SAFE when `-` or `_` appears so we never decode twice.
    let engine = if has_url_safe {
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
    } else {
        &base64::engine::general_purpose::STANDARD_NO_PAD
    };
    // Stack-decode common runs so non-UTF8 CamelCase identifiers reject with zero heap allocs.
    const STACK_MAX_INPUT: usize = 680;
    if trimmed.len() <= STACK_MAX_INPUT {
        let mut stack = [0u8; 512];
        let written = engine.decode_slice(trimmed, &mut stack).ok()?;
        let text = std::str::from_utf8(&stack[..written]).ok()?;
        return is_printable_text(text).then(|| text.to_string());
    }
    engine.decode(trimmed).ok().and_then(as_text)
}

fn percent_text(run: &str) -> Option<String> {
    let bytes = run.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 3 <= bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    as_text(out)
}
