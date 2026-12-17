//! Standard 5-field cron parser (`minute hour dom month dow`) with optional
//! `CRON_TZ=<IANA zone>` / `TZ=<IANA zone>` timezone prefix, local wall-clock
//! default, and deterministic per-task jitter (aligned with agy's `ScheduleTool`
//! and `robfig/cron`).

use std::time::Duration;

use chrono::DateTime;
use chrono::Local;
use chrono::TimeZone as ChronoTimeZone;
use jiff::civil;
use jiff::tz::TimeZone;
use jiff::Timestamp;

/// Fallback jitter window (`[0, 60s)`) for pinned wall-clock schedules
/// (e.g. `0 9 * * *`, `30 * * * *`, `0 0 * * *`), matching agy's `cronJitterWindow`.
const PINNED_JITTER_WINDOW_SECS: u64 = 60;
const MINUTES_PER_DAY: u32 = 24 * 60;

#[derive(Debug, Clone)]
pub struct CronSchedule {
    raw: String,
    tz_name: Option<String>,
    timezone: TimeZone,
    minutes: Vec<u32>,
    hours: Vec<u32>,
    days_of_month: Vec<u32>,
    months: Vec<u32>,
    days_of_week: Vec<u32>,
    dom_wildcard: bool,
    month_wildcard: bool,
    dow_wildcard: bool,
}

impl PartialEq for CronSchedule {
    fn eq(&self, other: &Self) -> bool {
        self.raw == other.raw
            && self.tz_name == other.tz_name
            && self.minutes == other.minutes
            && self.hours == other.hours
            && self.days_of_month == other.days_of_month
            && self.months == other.months
            && self.days_of_week == other.days_of_week
            && self.dom_wildcard == other.dom_wildcard
            && self.month_wildcard == other.month_wildcard
            && self.dow_wildcard == other.dow_wildcard
    }
}

impl Eq for CronSchedule {}

impl CronSchedule {
    /// Parse a standard 5-field cron expression (`min hour dom month dow`) or
    /// `@hourly` / `@daily` / `@weekly` / `@monthly`, optionally prefixed with
    /// `CRON_TZ=<IANA zone> ` or `TZ=<IANA zone> `.
    pub fn parse(expr: &str) -> Result<Self, String> {
        let trimmed = expr.trim();
        let (tz_name, timezone, spec) = split_timezone_prefix(trimmed)?;

        let expanded = match spec.to_ascii_lowercase().as_str() {
            "@hourly" => "0 * * * *",
            "@daily" | "@midnight" => "0 0 * * *",
            "@weekly" => "0 0 * * 0",
            "@monthly" => "0 0 1 * *",
            _ => spec,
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
            tz_name,
            timezone,
            minutes,
            hours,
            days_of_month,
            months,
            days_of_week,
            dom_wildcard: is_wildcard_field(parts[2]),
            month_wildcard: is_wildcard_field(parts[3]),
            dow_wildcard: is_wildcard_field(parts[4]),
        })
    }

    pub fn expression(&self) -> &str {
        &self.raw
    }

    pub fn timezone_name(&self) -> Option<&str> {
        self.tz_name.as_deref()
    }

    /// Compute the next fire instant strictly after `after` (returned in local time).
    pub fn next_after(&self, after: DateTime<Local>) -> Option<DateTime<Local>> {
        let next_ms = self.next_after_epoch_ms(u64::try_from(after.timestamp_millis()).ok()?)?;
        Local.timestamp_millis_opt(next_ms as i64).single()
    }

    /// Compute the next unjittered fire timestamp in Unix epoch milliseconds
    /// strictly after `after_ms`, evaluating wall-clock fields in this
    /// schedule's timezone (`CRON_TZ=` if provided, else system local time).
    pub fn next_after_epoch_ms(&self, after_ms: u64) -> Option<u64> {
        let after_ts = Timestamp::from_millisecond(after_ms as i64).ok()?;
        let after_zoned = after_ts.to_zoned(self.timezone.clone());
        let after_dt = after_zoned.datetime();

        // Advance to the start of the next whole minute in the target zone.
        let mut cursor = civil::DateTime::new(
            after_dt.year(),
            after_dt.month(),
            after_dt.day(),
            after_dt.hour(),
            after_dt.minute(),
            0,
            0,
        )
        .ok()?
        .checked_add(jiff::Span::new().minutes(1))
        .ok()?;

        // Search up to 5 years ahead (covers leap days like Feb 29).
        let max_year = cursor.year() + 5;
        while cursor.year() <= max_year {
            let month = u32::try_from(cursor.month()).ok()?;
            if !self.months.contains(&month) {
                cursor = next_month_start(cursor)?;
                continue;
            }
            if !self.matches_day(cursor) {
                cursor = next_day_start(cursor)?;
                continue;
            }
            let hour = u32::try_from(cursor.hour()).ok()?;
            if !self.hours.contains(&hour) {
                cursor = next_hour_start(cursor)?;
                continue;
            }
            let minute = u32::try_from(cursor.minute()).ok()?;
            if !self.minutes.contains(&minute) {
                cursor = cursor.checked_add(jiff::Span::new().minutes(1)).ok()?;
                continue;
            }
            // Convert civil wall-clock time to an instant in the target zone
            // (using compatible DST disambiguation for spring-forward/fall-back).
            let candidate = cursor.to_zoned(self.timezone.clone()).ok()?;
            let candidate_ms = candidate.timestamp().as_millisecond();
            if candidate_ms > after_ms as i64 {
                return u64::try_from(candidate_ms).ok();
            }
            cursor = cursor.checked_add(jiff::Span::new().minutes(1)).ok()?;
        }
        None
    }

    /// Two-tier jitter window matching agy's `cronJitterWindow`:
    /// - Full period `[0, period)` when `dom`, `month`, and `dow` are unrestricted,
    ///   `00:00` is a valid slot, and the first two intervals are uniform and `< 24h`
    ///   (e.g. `0 * * * *` -> `1h`, `*/15 * * * *` -> `15m`, `0 */6 * * *` -> `6h`).
    /// - Fallback `[0, 60s)` for pinned wall-clock times (`0 9 * * *`, `30 * * * *`,
    ///   `0 0 * * *`) or day/month-restricted expressions.
    pub fn jitter_window(&self) -> Duration {
        if self.dom_wildcard
            && self.month_wildcard
            && self.dow_wildcard
            && self.minutes.contains(&0)
            && self.hours.contains(&0)
        {
            let mut offsets = Vec::with_capacity(2);
            'probe: for day in 0u32..2 {
                for &hour in &self.hours {
                    for &minute in &self.minutes {
                        let total = day * MINUTES_PER_DAY + hour * 60 + minute;
                        if total == 0 {
                            continue;
                        }
                        offsets.push(total);
                        if offsets.len() == 2 {
                            break 'probe;
                        }
                    }
                }
            }
            if let [m1, m2] = offsets.as_slice() {
                let d1 = *m1;
                let d2 = m2.saturating_sub(*m1);
                if d1 > 0 && d1 == d2 && d1 < MINUTES_PER_DAY {
                    return Duration::from_secs(u64::from(d1) * 60);
                }
            }
        }
        Duration::from_secs(PINNED_JITTER_WINDOW_SECS)
    }

    /// Deterministic cron jitter matching agy's `CalculateCronJitter`
    /// (`FNV1a_64(key) % window_nanos`, or `0` when `exact_timing` is true).
    pub fn cron_jitter(&self, jitter_key: &str, exact_timing: bool) -> Duration {
        if exact_timing {
            return Duration::ZERO;
        }
        deterministic_jitter_for_window(jitter_key, self.jitter_window())
    }

    /// Compute `(base_slot_ms, fire_at_ms)` strictly after `now_ms` using agy's
    /// phase-shifted lookup (`next_after(now - jitter) + jitter`) and
    /// `last_scheduled_slot_ms` anti-double-fire cursor.
    pub fn next_slot_and_fire_epoch_ms(
        &self,
        now_ms: u64,
        last_scheduled_slot_ms: Option<u64>,
        jitter_key: &str,
        exact_timing: bool,
    ) -> Option<(u64, u64)> {
        let jitter_ms = u64::try_from(self.cron_jitter(jitter_key, exact_timing).as_millis())
            .unwrap_or(u64::MAX);
        let shifted_now = now_ms.saturating_sub(jitter_ms);
        let mut slot_ms = self.next_after_epoch_ms(shifted_now)?;
        if let Some(last_slot) = last_scheduled_slot_ms {
            if slot_ms <= last_slot {
                slot_ms = self.next_after_epoch_ms(last_slot)?;
            }
        }
        while slot_ms.saturating_add(jitter_ms) <= now_ms {
            slot_ms = self.next_after_epoch_ms(slot_ms)?;
        }
        Some((slot_ms, slot_ms.saturating_add(jitter_ms)))
    }

    /// Compute the next fire time in Unix epoch milliseconds strictly after
    /// `after_ms`, applying two-tier phase-shifted deterministic jitter when
    /// `exact_timing` is false.
    pub fn next_fire_epoch_ms(
        &self,
        after_ms: u64,
        jitter_key: &str,
        exact_timing: bool,
    ) -> Option<u64> {
        self.next_slot_and_fire_epoch_ms(after_ms, None, jitter_key, exact_timing)
            .map(|(_, fire_ms)| fire_ms)
    }

    fn matches_day(&self, dt: civil::DateTime) -> bool {
        let dom = u32::try_from(dt.day()).unwrap_or(0);
        let dom_match = self.days_of_month.contains(&dom);
        // 0 = Sun .. 6 = Sat
        let dow = match dt.weekday() {
            civil::Weekday::Sunday => 0,
            civil::Weekday::Monday => 1,
            civil::Weekday::Tuesday => 2,
            civil::Weekday::Wednesday => 3,
            civil::Weekday::Thursday => 4,
            civil::Weekday::Friday => 5,
            civil::Weekday::Saturday => 6,
        };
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

/// Build agy's canonical 4-tuple jitter seed: `"{session_id}_{step_index}_{cron_expr}_{prompt}"`.
pub fn format_cron_jitter_key(
    session_id: Option<&str>,
    step_index: Option<u64>,
    cron_expr: &str,
    prompt: &str,
) -> String {
    format!(
        "{}_{}_{}_{}",
        session_id.unwrap_or(""),
        step_index.unwrap_or(0),
        cron_expr.trim(),
        prompt.trim()
    )
}

/// FNV-1a 64-bit hash — deterministic across processes, architectures, and restarts.
pub fn fnv1a_64(key: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in key.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn deterministic_jitter_for_window(key: &str, window: Duration) -> Duration {
    let Ok(window_nanos) = u64::try_from(window.as_nanos()) else {
        return Duration::ZERO;
    };
    if window_nanos == 0 {
        return Duration::ZERO;
    }
    Duration::from_nanos(fnv1a_64(key) % window_nanos)
}

/// Deterministic per-key jitter within `[0, window)` where uniform sub-daily
/// intervals (`< 24h`) use the full interval window and daily+ intervals fall
/// back to `[0, 60s)`.
pub fn deterministic_jitter(key: &str, interval_secs: u64) -> Duration {
    let window_secs = if interval_secs > 0 && interval_secs < 24 * 3600 {
        interval_secs
    } else {
        PINNED_JITTER_WINDOW_SECS.min(interval_secs)
    };
    deterministic_jitter_for_window(key, Duration::from_secs(window_secs))
}

fn is_wildcard_field(field: &str) -> bool {
    matches!(field.trim(), "*" | "*/1")
}

/// Format an epoch-millisecond fire instant as a human-readable wall-clock
/// timestamp (in the specified IANA timezone if given, otherwise system local
/// time), e.g. `2026-12-12 16:55:18 +08:00` or `2026-12-12 09:00:00 -05:00 (America/New_York)`.
pub fn format_fire_time_ms(epoch_ms: u64, tz_name: Option<&str>) -> String {
    let tz = tz_name
        .and_then(|name| TimeZone::get(name).ok())
        .unwrap_or_else(TimeZone::system);
    let Ok(ts) = Timestamp::from_millisecond(epoch_ms as i64) else {
        return epoch_ms.to_string();
    };
    let zoned = ts.to_zoned(tz);
    let base = zoned.strftime("%Y-%m-%d %H:%M:%S %:z").to_string();
    match tz_name {
        Some(name) => format!("{base} ({name})"),
        None => base,
    }
}

/// Concise human duration for schedule receipts & status displays
/// (`45s`, `2m`, `2m 15s`, `1h 5m`).
pub fn format_remaining_duration(duration: Duration) -> String {
    let total = duration.as_secs();
    if total < 60 {
        return format!("{total}s");
    }
    let hours = total / 3600;
    let minutes = (total % 3600) / 60;
    let seconds = total % 60;
    if hours > 0 && minutes > 0 {
        format!("{hours}h {minutes}m")
    } else if hours > 0 {
        format!("{hours}h")
    } else if seconds > 0 {
        format!("{minutes}m {seconds}s")
    } else {
        format!("{minutes}m")
    }
}

/// Concise human-readable label for a session cron (`cron (every 5m)`,
/// `cron (daily at 09:00)`, `cron (daily at 09:00, America/New_York)`).
pub fn format_cron_label(expr: &str) -> String {
    let trimmed = expr.trim();
    let (tz_suffix, body) = match extract_timezone_token(trimmed) {
        Some((tz, rest)) if !rest.is_empty() => (Some(tz), rest),
        _ => (None, trimmed),
    };
    let summary = format_cron_body(body);
    match tz_suffix {
        Some(tz) => format!("cron ({summary}, {tz})"),
        None => format!("cron ({summary})"),
    }
}

fn format_cron_body(body: &str) -> String {
    let parts: Vec<&str> = body.split_whitespace().collect();
    if parts.len() == 5 && parts[2] == "*" && parts[3] == "*" && parts[4] == "*" {
        if let Some(step) = parts[0].strip_prefix("*/") {
            if parts[1] == "*" && step.parse::<u32>().is_ok() {
                return format!("every {step}m");
            }
        }
        if parts[0] == "0" {
            if let Some(step) = parts[1].strip_prefix("*/") {
                if step.parse::<u32>().is_ok() {
                    return format!("every {step}h");
                }
            }
            if parts[1] == "*" {
                return "hourly".into();
            }
        }
        if let (Ok(min), Ok(hour)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
            if min <= 59 && hour <= 23 {
                return format!("daily at {hour:02}:{min:02}");
            }
        }
    }
    body.to_string()
}

fn extract_timezone_token(expr: &str) -> Option<(&str, &str)> {
    let rest = expr
        .strip_prefix("CRON_TZ=")
        .or_else(|| expr.strip_prefix("TZ="))?;
    match rest.split_once(char::is_whitespace) {
        Some((tz, tail)) => Some((tz.trim(), tail.trim())),
        None => Some((rest.trim(), "")),
    }
}

fn split_timezone_prefix(expr: &str) -> Result<(Option<String>, TimeZone, &str), String> {
    let Some((tz_raw, tail)) = extract_timezone_token(expr) else {
        return Ok((None, TimeZone::system(), expr));
    };
    if tz_raw.is_empty() {
        return Err("missing timezone name after CRON_TZ=/TZ= prefix".into());
    }
    if tail.is_empty() {
        return Err("missing cron expression after timezone prefix".into());
    }
    let tz = TimeZone::get(tz_raw)
        .map_err(|_| format!("invalid timezone {tz_raw:?} in cron expression"))?;
    Ok((Some(tz_raw.to_string()), tz, tail))
}

fn next_month_start(dt: civil::DateTime) -> Option<civil::DateTime> {
    let (year, month) = if dt.month() == 12 {
        (dt.year() + 1, 1)
    } else {
        (dt.year(), dt.month() + 1)
    };
    civil::DateTime::new(year, month, 1, 0, 0, 0, 0).ok()
}

fn next_day_start(dt: civil::DateTime) -> Option<civil::DateTime> {
    let next_date = dt.date().tomorrow().ok()?;
    Some(next_date.at(0, 0, 0, 0))
}

fn next_hour_start(dt: civil::DateTime) -> Option<civil::DateTime> {
    let truncated =
        civil::DateTime::new(dt.year(), dt.month(), dt.day(), dt.hour(), 0, 0, 0).ok()?;
    truncated.checked_add(jiff::Span::new().hours(1)).ok()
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
