use std::path::Path;
use std::path::PathBuf;

use tokio_util::sync::CancellationToken;

use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::types::ListSessions;
use crate::types::SessionMeta;

const PARALLEL_SCAN_THRESHOLD: usize = 32;
const MAX_SCAN_THREADS: usize = 8;

/// Keep one scan on a blocking worker instead of dispatching every small read
/// and metadata lookup separately. Entered through `crate::base::blocking::blocking_io`,
/// which cancels the token when the caller drops the listing future.
pub(super) fn scan(
    sessions_dir: &Path,
    params: ListSessions,
    cancel: &CancellationToken,
) -> Result<Vec<SessionMeta>> {
    check_cancelled(cancel)?;
    let entries = match std::fs::read_dir(sessions_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(EvotError::Io(error)),
    };

    let mut dirs = Vec::new();
    for entry in entries {
        check_cancelled(cancel)?;
        let entry = entry?;
        // Skip non-directory entries (e.g. .DS_Store), including symlinks.
        match entry.file_type() {
            Ok(file_type) if file_type.is_dir() => dirs.push(entry.path()),
            Ok(_) => continue,
            Err(error) => {
                tracing::warn!(path = ?entry.path(), "skipping session entry: {error}");
                continue;
            }
        }
    }

    let mut sessions = if dirs.len() >= PARALLEL_SCAN_THRESHOLD {
        let workers = std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(4)
            .clamp(2, MAX_SCAN_THREADS)
            .min(dirs.len());
        let chunk_size = dirs.len().div_ceil(workers);
        std::thread::scope(|scope| {
            let handles: Vec<_> = dirs
                .chunks(chunk_size)
                .map(|chunk| scope.spawn(move || scan_chunk(chunk, cancel)))
                .collect();
            let mut merged = Vec::with_capacity(dirs.len());
            for handle in handles {
                let part = handle.join().unwrap_or_else(|_| {
                    Err(EvotError::Store("session listing worker panicked".into()))
                })?;
                merged.extend(part);
            }
            Ok::<_, EvotError>(merged)
        })?
    } else {
        scan_chunk(&dirs, cancel)?
    };

    check_cancelled(cancel)?;
    if params.limit > 0 {
        let needed = params.offset.saturating_add(params.limit);
        if needed < sessions.len() {
            sessions.select_nth_unstable_by(needed, |a, b| b.updated_at.cmp(&a.updated_at));
            sessions.truncate(needed);
        }
    }
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    check_cancelled(cancel)?;
    Ok(sessions
        .into_iter()
        .skip(params.offset)
        .take(if params.limit == 0 {
            usize::MAX
        } else {
            params.limit
        })
        .collect())
}

fn scan_chunk(dirs: &[PathBuf], cancel: &CancellationToken) -> Result<Vec<SessionMeta>> {
    let mut sessions = Vec::with_capacity(dirs.len());
    for session_dir in dirs {
        check_cancelled(cancel)?;
        let path = session_dir.join("session.json");
        let content = match std::fs::read_to_string(&path) {
            Ok(content) => content,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                tracing::warn!(path = ?path, "skipping malformed session.json: {error}");
                continue;
            }
        };
        check_cancelled(cancel)?;
        let mut session: SessionMeta = match serde_json::from_str(&content) {
            Ok(session) => session,
            Err(error) => {
                tracing::warn!(path = ?path, "skipping malformed session.json: {error}");
                continue;
            }
        };
        check_cancelled(cancel)?;
        // Transcript activity remains authoritative during a run, before its
        // final metadata save. Listing never writes this adjustment to disk.
        if let Ok(metadata) = std::fs::metadata(session_dir.join("transcript.jsonl")) {
            if let Ok(modified) = metadata.modified() {
                let modified = chrono::DateTime::<chrono::Utc>::from(modified);
                let saved = chrono::DateTime::parse_from_rfc3339(&session.updated_at)
                    .ok()
                    .map(|value| value.with_timezone(&chrono::Utc));
                if saved.is_none_or(|value| modified > value) {
                    session.updated_at = modified.to_rfc3339();
                }
            }
        }
        sessions.push(session);
    }
    Ok(sessions)
}

fn check_cancelled(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Err(crate::base::blocking::cancelled("session listing"));
    }
    Ok(())
}
