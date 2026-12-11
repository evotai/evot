//! Rolling in-memory tail buffer + capped output file persistence for
//! background shell processes.

use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use tokio::io::AsyncRead;
use tokio::io::AsyncReadExt;

use super::types::SUMMARY_OUTPUT_BYTES;
use super::types::SUMMARY_OUTPUT_LINES;

pub(super) const MAX_OUTPUT_FILE_BYTES: usize = 10 * 1024 * 1024;
const PROMPT_TAIL_BYTES: usize = 512;

pub(super) struct ProcessOutput {
    file: Option<File>,
    pub(super) file_bytes: usize,
    pub(super) file_truncated: bool,
    tail: Vec<u8>,
    tail_bytes: usize,
    newlines: usize,
    pub(super) open_line: bool,
    /// Last time any byte arrived; the task's start until then.
    pub(super) last_activity: Instant,
    /// Monotonic counter incremented on every non-empty append so prompt
    /// detection never fires twice for the exact same output snapshot.
    pub(super) activity_seq: u64,
}

impl ProcessOutput {
    pub(super) fn new(file: File, tail_bytes: usize) -> Self {
        Self {
            file: Some(file),
            file_bytes: 0,
            file_truncated: false,
            tail: Vec::with_capacity(4096),
            tail_bytes: tail_bytes.max(4096),
            newlines: 0,
            open_line: false,
            last_activity: Instant::now(),
            activity_seq: 0,
        }
    }

    pub(super) fn append(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.last_activity = Instant::now();
        self.activity_seq = self.activity_seq.saturating_add(1);
        self.newlines += bytes.iter().filter(|byte| **byte == b'\n').count();
        self.open_line = bytes.last() != Some(&b'\n');
        if let Some(file) = self.file.as_mut() {
            let remaining = MAX_OUTPUT_FILE_BYTES.saturating_sub(self.file_bytes);
            let persisted = bytes.len().min(remaining);
            if persisted > 0 {
                if let Err(error) = file.write_all(&bytes[..persisted]) {
                    tracing::warn!(%error, "background process output write failed");
                    self.file = None;
                    self.file_truncated = true;
                } else {
                    self.file_bytes = self.file_bytes.saturating_add(persisted);
                }
            }
            if persisted < bytes.len() {
                self.file_truncated = true;
            }
        } else if self.file_bytes >= MAX_OUTPUT_FILE_BYTES {
            self.file_truncated = true;
        }
        self.tail.extend_from_slice(bytes);
        if self.tail.len() > self.tail_bytes.saturating_mul(2) {
            let target = self.tail.len().saturating_sub(self.tail_bytes);
            let drain_to = self.tail[target..]
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(target, |position| target + position + 1);
            self.tail.drain(..drain_to);
        }
    }

    pub(super) fn finish(&mut self) {
        if let Some(mut file) = self.file.take() {
            if let Err(error) = file.flush() {
                tracing::warn!(%error, "background process output flush failed");
            }
            if let Err(error) = file.sync_all() {
                tracing::warn!(%error, "background process output sync failed");
            }
        }
    }

    pub(super) fn text(&self) -> String {
        String::from_utf8_lossy(&self.tail).to_string()
    }

    /// Bounded trailing slice for interactive prompt heuristics.
    pub(super) fn tail_for_prompt_detection(&self) -> (String, bool, u64, Instant) {
        let start = self.tail.len().saturating_sub(PROMPT_TAIL_BYTES);
        let text = String::from_utf8_lossy(&self.tail[start..]).to_string();
        (text, self.open_line, self.activity_seq, self.last_activity)
    }

    /// Trailing lines for a listing: scans only the last
    /// `SUMMARY_OUTPUT_BYTES` of the tail, so cost does not grow with output.
    pub(super) fn recent_lines(&self) -> Vec<String> {
        let start = self.tail.len().saturating_sub(SUMMARY_OUTPUT_BYTES);
        let window = String::from_utf8_lossy(&self.tail[start..]);
        let mut lines = window
            .lines()
            .map(str::trim_end)
            .filter(|line| !line.trim().is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        // The first line of a mid-buffer window is usually cut; drop it.
        if start > 0 && lines.len() > 1 {
            lines.remove(0);
        }
        let keep = lines.len().saturating_sub(SUMMARY_OUTPUT_LINES);
        lines.drain(..keep);
        lines
    }

    pub(super) fn total_lines(&self) -> usize {
        self.newlines + usize::from(self.open_line)
    }
}

pub(super) async fn read_output<R, F>(
    mut reader: R,
    output: Arc<Mutex<ProcessOutput>>,
    on_activity: F,
) where
    R: AsyncRead + Unpin,
    F: Fn(),
{
    let mut buffer = [0_u8; 4096];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => {
                output.lock().append(&buffer[..read]);
                on_activity();
            }
            Err(error) => {
                tracing::warn!(%error, "background process output read failed");
                break;
            }
        }
    }
}

pub(super) fn remove_output_file(path: &Path) {
    if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(%error, path = %path.display(), "background process output cleanup failed");
        }
    }
}
