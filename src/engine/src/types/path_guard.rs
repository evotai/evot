//! Path guard — restricts tool file access to an allowlist of directories.

use std::path::Path;
use std::path::PathBuf;

use crate::types::ToolError;

/// Controls which filesystem paths tools are allowed to access.
///
/// - `open` mode: no restrictions (default).
/// - `restricted` mode: only paths under the configured allowlist are permitted.
///
/// Constructed by the app layer and passed to tools via `ToolContext`.
#[derive(Debug, Clone)]
pub struct PathGuard {
    /// `None` = open mode, `Some` = restricted to these canonical dirs.
    allowed_dirs: Option<Vec<PathBuf>>,
    roots: Vec<(PathBuf, std::sync::Arc<cap_std::fs::Dir>)>,
}

impl Default for PathGuard {
    fn default() -> Self {
        Self::open()
    }
}

impl PathGuard {
    /// Create an open guard — all paths allowed.
    pub fn open() -> Self {
        Self {
            allowed_dirs: None,
            roots: Vec::new(),
        }
    }

    /// Create a restricted guard.
    ///
    /// `dirs` must already be canonicalized by the caller (app layer).
    pub fn restricted(dirs: Vec<PathBuf>) -> Self {
        let roots = dirs
            .iter()
            .filter_map(|dir| {
                cap_std::fs::Dir::open_ambient_dir(dir, cap_std::ambient_authority())
                    .ok()
                    .map(|handle| (dir.clone(), std::sync::Arc::new(handle)))
            })
            .collect();
        Self {
            roots,
            allowed_dirs: Some(dirs),
        }
    }

    /// Whether this guard is in restricted mode.
    pub fn is_restricted(&self) -> bool {
        self.allowed_dirs.is_some()
    }

    /// Expose allowed directories for OS sandbox integration.
    /// Returns `None` in open mode.
    pub fn allowed_dirs(&self) -> Option<&[PathBuf]> {
        self.allowed_dirs.as_deref()
    }

    /// Resolve `input` to an absolute path and verify it is inside the allowlist.
    ///
    /// - Open mode: resolves relative paths against `base_dir`, returns the
    ///   target path as-is (no canonicalization overhead).
    /// - Restricted mode: resolves the path (relative to `base_dir` if not
    ///   absolute), canonicalizes it, and checks `starts_with` against every
    ///   allowed directory.
    ///
    /// For paths that do not yet exist (new files), the nearest existing
    /// ancestor is canonicalized and checked instead.
    ///
    /// Tools must use the returned `PathBuf` for all subsequent IO — never the
    /// raw input string.
    pub fn resolve_path(&self, base_dir: &Path, input: &str) -> Result<PathBuf, ToolError> {
        let target = if Path::new(input).is_absolute() {
            PathBuf::from(input)
        } else {
            base_dir.join(input)
        };

        let dirs = match &self.allowed_dirs {
            Some(d) => d,
            None => return Ok(target),
        };

        let canonical = canonicalize_or_ancestor(&target)?;

        if dirs.iter().any(|d| canonical.starts_with(d)) {
            Ok(canonical)
        } else {
            Err(denied_error(input))
        }
    }

    /// Open via the retained directory capability, not the ambient path. The
    /// kernel lookup must remain confined even after a successful precheck.
    pub async fn open_file(
        &self,
        path: &Path,
        write: bool,
        create: bool,
    ) -> Result<tokio::fs::File, ToolError> {
        let fail =
            |e: std::io::Error| ToolError::Failed(format!("Cannot open {}: {e}", path.display()));
        if !self.is_restricted() {
            return tokio::fs::OpenOptions::new()
                .read(!write)
                .write(write)
                .create(create)
                .open(path)
                .await
                .map_err(fail);
        }
        let Some((dir, relative)) = self
            .roots
            .iter()
            .filter_map(|(root, dir)| {
                path.strip_prefix(root)
                    .ok()
                    .map(|p| (dir.clone(), p.to_owned()))
            })
            .min_by_key(|(_, p)| p.components().count())
        else {
            return Err(denied_error(&path.to_string_lossy()));
        };
        let file = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
            if create {
                if let Some(parent) = relative.parent().filter(|p| !p.as_os_str().is_empty()) {
                    dir.create_dir_all(parent)?;
                }
            }
            let mut opts = cap_std::fs::OpenOptions::new();
            opts.read(!write).write(write).create(create);
            #[cfg(unix)]
            {
                use cap_std::fs::OpenOptionsExt;
                opts.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
            }
            let file = dir.open_with(relative, &opts)?.into_std();
            if !file.metadata()?.is_file() {
                return Err(std::io::Error::other("expected regular file"));
            }
            Ok(file)
        })
        .await
        .map_err(|e| ToolError::Failed(e.to_string()))?
        .map_err(fail)?;
        Ok(tokio::fs::File::from_std(file))
    }

    pub async fn read_text(&self, path: &Path) -> Result<String, ToolError> {
        use tokio::io::AsyncReadExt;
        let mut file = self.open_file(path, false, false).await?;
        let mut text = String::new();
        file.read_to_string(&mut text)
            .await
            .map_err(|e| ToolError::Failed(format!("Cannot read {}: {e}", path.display())))?;
        Ok(text)
    }

    pub async fn write_text(&self, path: &Path, text: &str, create: bool) -> Result<(), ToolError> {
        use tokio::io::AsyncWriteExt;
        let fail =
            |e: std::io::Error| ToolError::Failed(format!("Cannot write {}: {e}", path.display()));
        if create && !self.is_restricted() {
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent).await.map_err(fail)?;
            }
        }
        let mut file = self.open_file(path, true, create).await?;
        file.set_len(0).await.map_err(fail)?;
        file.write_all(text.as_bytes()).await.map_err(fail)?;
        file.flush().await.map_err(fail)
    }

    /// Like [`resolve_path`] but treats `None` / empty input as `base_dir`.
    pub fn resolve_optional_path(
        &self,
        base_dir: &Path,
        input: Option<&str>,
    ) -> Result<PathBuf, ToolError> {
        match input {
            Some(s) if !s.is_empty() => self.resolve_path(base_dir, s),
            _ => self.resolve_path(base_dir, &base_dir.to_string_lossy()),
        }
    }
}

/// Canonicalize `path`. If it doesn't exist, walk up to the nearest existing
/// ancestor and canonicalize that (covers new-file creation).
fn canonicalize_or_ancestor(path: &Path) -> Result<PathBuf, ToolError> {
    if let Ok(c) = path.canonicalize() {
        return Ok(c);
    }

    if path
        .components()
        .any(|c| c == std::path::Component::ParentDir)
    {
        return Err(denied_error(&path.to_string_lossy()));
    }
    // Preserve the unchecked suffix; never authorize a dangling link.
    let mut current = path.to_path_buf();
    while let Some(parent) = current.parent() {
        if parent == current {
            // Reached filesystem root without success.
            break;
        }
        if current.symlink_metadata().is_ok() {
            return Err(denied_error(&path.to_string_lossy()));
        }
        if let Ok(c) = parent.canonicalize() {
            let suffix = path
                .strip_prefix(parent)
                .map_err(|_| denied_error(&path.to_string_lossy()))?;
            return Ok(c.join(suffix));
        }
        current = parent.to_path_buf();
    }

    Err(ToolError::Failed(format!(
        "Cannot resolve path: {}",
        path.display()
    )))
}

fn denied_error(path: &str) -> ToolError {
    ToolError::Failed(format!(
        "Access denied: {path} is outside allowed directories. \
         Check EVOT_SANDBOX and EVOT_SANDBOX_ALLOWED_DIRS."
    ))
}
