//! Standard 5-field cron parser (`minute hour dom month dow`) with local
//! wall-clock scheduling and deterministic per-task jitter (matching agy's
//! `ScheduleTool` cron runner).

use std::time::Duration;

use chrono::DateTime;
use chrono::Datelike;
use chrono::Local;
use chrono::TimeZone;
use chrono::Timelike;

/// Maximum deterministic jitter applied when `exact_timing` is false.
const MAX_JITTER_SECS: u64 = 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    raw: String,
    minutes: Vec<u32>,
    hours: Vec<u32>,
    days_of_month: Vec<u32>,
    months: Vec<u32>,
    days_of_week: Vec<u32>,
    dom_wildcard: bool,
    dow_wildcard: bool,
}

impl CronSchedule {
    /// Parse a standard 5-field cron expression (`min hour dom month dow`) or
    /// `@hourly` / `@daily` / `@weekly` / `@monthly`.
    pub fn parse(expr: &str) -> Result<Self, String> {
        let trimmed = expr.trim();
        let expanded = match trimmed.to_ascii_lowercase().as_str() {
            "@hourly" => "0 * * * *",
            "@daily" | "@midnight" => "0 0 * * *",
            "@weekly" => "0 0 * * 0",
            "@monthly" => "0 0 1 * *",
            _ => trimmed,
        };
        let parts: Vec<&str> = expanded.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(format!(
                "invalid cron expression {expr:?}: expected 5 fields (minute hour day-of-month month day-of-week)"
            ));
        }

        let minutes = parse_field(parts[0], 0, 59, false)?;
        let hours = parse_field(parts[1], 0, 23, false)?;
        let days_of_month = parse_field(parts[2], 1, 31, false)?;
        let months = parse_field(parts[3], 1, 12, false)?;
        let days_of_week = parse_field(parts[4], 0, 7, true)?;

        Ok(Self {
            raw: trimmed.to_string(),
            minutes,
            hours,
            days_of_month,
            months,
            days_of_week,
            dom_wildcard: parts[2] == "*",
            dow_wildcard: parts[4] == "*",
        })
    }

    pub fn expression(&self) -> &str {
        &self.raw
    }

    /// Compute the next fire instant strictly after `after` in local time.
    pub fn next_after(&self, after: DateTime<Local>) -> Option<DateTime<Local>> {
        // Advance to the start of the next whole minute.
        let mut cursor = after.with_second(0)?.with_nanosecond(0)? + chrono::Duration::minutes(1);

        // Search up to 5 years ahead (covers leap days like Feb 29).
        let max_year = cursor.year() + 5;
        while cursor.year() <= max_year {
            let month = cursor.month();
            if !self.months.contains(&month) {
                cursor = next_month_start(cursor)?;
                continue;
            }
            if !self.matches_day(cursor) {
                cursor = next_day_start(cursor)?;
                continue;
            }
            let hour = cursor.hour();
            if !self.hours.contains(&hour) {
                cursor = next_hour_start(cursor)?;
                continue;
            }
            let minute = cursor.minute();
            if !self.minutes.contains(&minute) {
                cursor += chrono::Duration::minutes(1);
                continue;
            }
            return Some(cursor);
        }
        None
    }

    /// Compute the next fire time in Unix epoch milliseconds strictly after
    /// `after_ms`, adding optional deterministic jitter when `exact_timing` is
    /// false so concurrent crons do not thundering-herd at `:00`.
    pub fn next_fire_epoch_ms(
        &self,
        after_ms: u64,
        jitter_key: &str,
        exact_timing: bool,
    ) -> Option<u64> {
        let after = Local.timestamp_millis_opt(after_ms as i64).single()?;
        let base = self.next_after(after)?;
        let jitter = if exact_timing {
            Duration::ZERO
        } else {
            let interval_secs = self
                .next_after(base)
                .map(|second| (second - base).num_seconds().max(0) as u64)
                .unwrap_or(60);
            deterministic_jitter(jitter_key, interval_secs)
        };
        let target = base + chrono::Duration::milliseconds(jitter.as_millis() as i64);
        u64::try_from(target.timestamp_millis()).ok()
    }

    fn matches_day(&self, dt: DateTime<Local>) -> bool {
        let dom_match = self.days_of_month.contains(&dt.day());
        let dow = dt.weekday().num_days_from_sunday(); // 0 = Sun .. 6 = Sat
        let dow_match = self.days_of_week.contains(&dow);
        if self.dom_wildcard && self.dow_wildcard {
            true
        } else if self.dom_wildcard {
            dow_match
        } else if self.dow_wildcard {
            dom_match
        } else {
            // Standard Vixie cron semantics: when both dom and dow are
            // restricted, either match triggers.
            dom_match || dow_match
        }
    }
}

/// Deterministic per-key jitter bounded to `min(interval / 10, MAX_JITTER_SECS)`.
pub fn deterministic_jitter(key: &str, interval_secs: u64) -> Duration {
    let max_secs = (interval_secs / 10).min(MAX_JITTER_SECS);
    if max_secs == 0 {
        return Duration::ZERO;
    }
    // FNV-1a 64-bit hash — deterministic across processes and restarts.
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in key.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Duration::from_secs(hash % (max_secs + 1))
}

/// Concise human-readable label for a session cron (`cron (every 5m)` or `cron (0 9 * * *)`).
pub fn format_cron_label(expr: &str) -> String {
    let trimmed = expr.trim();
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() == 5 && parts[2] == "*" && parts[3] == "*" && parts[4] == "*" {
        if let Some(step) = parts[0].strip_prefix("*/") {
            if parts[1] == "*" && step.parse::<u32>().is_ok() {
                return format!("cron (every {step}m)");
            }
        }
        if parts[0] == "0" {
            if let Some(step) = parts[1].strip_prefix("*/") {
                if step.parse::<u32>().is_ok() {
                    return format!("cron (every {step}h)");
                }
            }
            if parts[1] == "*" {
                return "cron (hourly)".into();
            }
        }
    }
    format!("cron ({trimmed})")
}

fn next_month_start(dt: DateTime<Local>) -> Option<DateTime<Local>> {
    let (year, month) = if dt.month() == 12 {
        (dt.year() + 1, 1)
    } else {
        (dt.year(), dt.month() + 1)
    };
    resolve_local_ymd_hm(year, month, 1, 0, 0)
}

fn next_day_start(dt: DateTime<Local>) -> Option<DateTime<Local>> {
    let next_date = dt.date_naive().succ_opt()?;
    resolve_local_ymd_hm(next_date.year(), next_date.month(), next_date.day(), 0, 0)
}

fn next_hour_start(dt: DateTime<Local>) -> Option<DateTime<Local>> {
    let truncated = dt.with_minute(0)?.with_second(0)?.with_nanosecond(0)?;
    Some(truncated + chrono::Duration::hours(1))
}

fn resolve_local_ymd_hm(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
) -> Option<DateTime<Local>> {
    let naive = chrono::NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour, minute, 0)?;
    match Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => Some(dt),
        chrono::LocalResult::Ambiguous(earliest, _) => Some(earliest),
        chrono::LocalResult::None => {
            // Spring-forward DST gap: advance one hour to the first valid local instant.
            let shifted = naive + chrono::Duration::hours(1);
            Local.from_local_datetime(&shifted).earliest()
        }
    }
}

fn parse_field(
    field: &str,
    min: u32,
    max: u32,
    map_seven_to_zero: bool,
) -> Result<Vec<u32>, String> {
    let mut values = Vec::new();
    for segment in field.split(',') {
        let segment = segment.trim();
        if segment.is_empty() {
            return Err(format!("empty segment in cron field {field:?}"));
        }
        let (base, step) = match segment.split_once('/') {
            Some((left, step_str)) => {
                let step: u32 = step_str
                    .parse()
                    .map_err(|_| format!("invalid step {step_str:?} in cron field {field:?}"))?;
                if step == 0 {
                    return Err(format!("step must be >= 1 in cron field {field:?}"));
                }
                (left, step)
            }
            None => (segment, 1),
        };
        let (start, end) = if base == "*" {
            (min, if map_seven_to_zero { 6 } else { max })
        } else if let Some((lo_str, hi_str)) = base.split_once('-') {
            let lo = parse_num(lo_str, min, max, field)?;
            let hi = parse_num(hi_str, min, max, field)?;
            if lo > hi {
                return Err(format!("invalid range {base:?} in cron field {field:?}"));
            }
            (lo, hi)
        } else {
            let val = parse_num(base, min, max, field)?;
            if segment.contains('/') {
                (val, if map_seven_to_zero { 6 } else { max })
            } else {
                (val, val)
            }
        };
        let mut cur = start;
        while cur <= end {
            let normalized = if map_seven_to_zero && cur == 7 {
                0
            } else {
                cur
            };
            if !values.contains(&normalized) {
                values.push(normalized);
            }
            match cur.checked_add(step) {
                Some(next) => cur = next,
                None => break,
            }
        }
    }
    if values.is_empty() {
        return Err(format!("cron field {field:?} matched no values"));
    }
    values.sort_unstable();
    Ok(values)
}

fn parse_num(raw: &str, min: u32, max: u32, field: &str) -> Result<u32, String> {
    let val: u32 = raw
        .parse()
        .map_err(|_| format!("invalid value {raw:?} in cron field {field:?}"))?;
    if val < min || val > max {
        return Err(format!(
            "value {val} out of range {min}..={max} in cron field {field:?}"
        ));
    }
    Ok(val)
}
