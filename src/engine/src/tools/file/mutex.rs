//! Per-file mutation queue: serializes write operations targeting the same file
//! while allowing operations on different files to run in parallel.
//!
//! Mirrors pi's `withFileMutationQueue` pattern, including eviction of unused
//! entries on guard release.

use std::collections::HashMap;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex as SyncMutex;
use std::sync::Weak;

use tokio::sync::Mutex;
use tokio::sync::OwnedMutexGuard;

/// Global per-file mutex registry.
///
/// Each unique canonical path gets its own mutex. Operations on different files
/// proceed concurrently; operations on the same file are serialized.
/// Entries are held weakly and evicted whenever the last waiter/guard drops,
/// including when a waiting task is cancelled before acquiring the lock.
static FILE_MUTEXES: std::sync::LazyLock<SyncMutex<HashMap<PathBuf, Weak<Mutex<()>>>>> =
    std::sync::LazyLock::new(|| SyncMutex::new(HashMap::new()));

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolve a file path to a canonical key for the mutex map.
///
/// Uses `tokio::fs::canonicalize` when the file exists; for files that do not
/// exist yet, canonicalizes the deepest existing ancestor and re-joins the
/// normalized tail so keys match before and after creation (e.g. `/tmp/x` vs
/// `/private/tmp/x` on macOS).
async fn resolve_mutex_key(path: &Path) -> PathBuf {
    if let Ok(canonical) = tokio::fs::canonicalize(path).await {
        return canonical;
    }

    let abs = if path.is_absolute() {
        normalize_lexical(path)
    } else if let Ok(cwd) = std::env::current_dir() {
        normalize_lexical(&cwd.join(path))
    } else {
        normalize_lexical(path)
    };

    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = abs.as_path();
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else {
            break;
        };
        if let Ok(mut canonical_parent) = tokio::fs::canonicalize(parent).await {
            for seg in tail.into_iter().rev() {
                canonical_parent.push(seg);
            }
            return canonical_parent;
        }
        cur = parent;
    }

    abs
}

struct RegistryCleanup {
    key: PathBuf,
    weak: Weak<Mutex<()>>,
}

impl Drop for RegistryCleanup {
    fn drop(&mut self) {
        let mut map = match FILE_MUTEXES.lock() {
            Ok(m) => m,
            Err(poisoned) => poisoned.into_inner(),
        };
        if map
            .get(&self.key)
            .is_some_and(|entry| Weak::ptr_eq(entry, &self.weak) && entry.strong_count() == 0)
        {
            map.remove(&self.key);
        }
    }
}

/// RAII guard for a per-file lock. Releases the async lock on drop, then
/// evicts the registry entry if no other task is waiting on it.
pub struct FileLockGuard {
    // Field order is significant: `_inner` drops first, releasing the lock and
    // decrementing the `Arc` strong count before `_cleanup` inspects it.
    _inner: OwnedMutexGuard<()>,
    _cleanup: RegistryCleanup,
}

/// Acquire the per-file lock for the given path.
/// Returns a guard that releases the lock and evicts the registry entry when dropped.
pub async fn acquire_file_lock(path: &Path) -> FileLockGuard {
    let key = resolve_mutex_key(path).await;
    let mutex = {
        let mut map = match FILE_MUTEXES.lock() {
            Ok(m) => m,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
            existing
        } else {
            let fresh = Arc::new(Mutex::new(()));
            map.insert(key.clone(), Arc::downgrade(&fresh));
            fresh
        }
    };
    let cleanup = RegistryCleanup {
        key,
        weak: Arc::downgrade(&mutex),
    };
    let guard = mutex.lock_owned().await;
    FileLockGuard {
        _inner: guard,
        _cleanup: cleanup,
    }
}
