use std::fs::File;
use std::io::ErrorKind;
use std::path::PathBuf;

use crate::auth::types::AuthState;
use crate::auth::types::ModelsCache;
use crate::auth::types::MODELS_CACHE_SCHEMA_VERSION;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::base::paths;

pub fn auth_file_path() -> Result<PathBuf> {
    Ok(paths::state_root_dir()?.join("auth.json"))
}

pub fn models_cache_path() -> Result<PathBuf> {
    Ok(paths::state_root_dir()?.join("models.cache.json"))
}

fn lock_auth_store() -> Result<File> {
    let path = auth_file_path()?.with_extension("store.lock");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)?;
    fs2::FileExt::lock_exclusive(&file)?;
    Ok(file)
}

pub fn load_auth() -> Result<Option<AuthState>> {
    let path = auth_file_path()?;
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(EvotError::Conf(format!("read {}: {error}", path.display())));
        }
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    let state = serde_json::from_str::<AuthState>(&raw)
        .map_err(|error| EvotError::Conf(format!("parse {}: {error}", path.display())))?;
    Ok(Some(state))
}

pub fn save_auth(state: &AuthState) -> Result<()> {
    let _lock = lock_auth_store()?;
    let path = auth_file_path()?;
    crate::base::atomic_file::write_private_atomic(
        &path,
        serde_json::to_string_pretty(state)?.as_bytes(),
    )
}

/// Atomically save a rotated token only if `auth.json` still matches `expected`
/// (neither logged out nor replaced by a newer `/login` while rotating).
/// Returns `Ok(None)` if cleared, `Ok(Some(current))` with the winning state.
pub(crate) fn save_rotated_auth(
    expected: &AuthState,
    next: &AuthState,
) -> Result<Option<AuthState>> {
    let _lock = lock_auth_store()?;
    match load_auth()? {
        None => Ok(None),
        Some(current)
            if current.cli_token != expected.cli_token
                || current.server_base_url != expected.server_base_url =>
        {
            Ok(Some(current))
        }
        Some(_) => {
            let path = auth_file_path()?;
            crate::base::atomic_file::write_private_atomic(
                &path,
                serde_json::to_string_pretty(next)?.as_bytes(),
            )?;
            Ok(Some(next.clone()))
        }
    }
}

pub fn clear_auth() -> Result<()> {
    let _lock = lock_auth_store()?;
    let path = auth_file_path()?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub fn load_models_cache() -> Result<Option<ModelsCache>> {
    let path = models_cache_path()?;
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(EvotError::Conf(format!("read {}: {error}", path.display())));
        }
    };
    let cache = serde_json::from_str::<ModelsCache>(&raw)
        .map_err(|error| EvotError::Conf(format!("parse {}: {error}", path.display())))?;
    if cache.schema_version > MODELS_CACHE_SCHEMA_VERSION {
        return Err(EvotError::Conf(format!(
            "{} uses models cache schema {}, but this client supports up to {}",
            path.display(),
            cache.schema_version,
            MODELS_CACHE_SCHEMA_VERSION
        )));
    }
    Ok(Some(cache))
}

pub fn save_models_cache(cache: &ModelsCache) -> Result<()> {
    let path = models_cache_path()?;
    let mut current = cache.clone();
    current.schema_version = MODELS_CACHE_SCHEMA_VERSION;
    crate::base::atomic_file::write_private_atomic(
        &path,
        serde_json::to_string_pretty(&current)?.as_bytes(),
    )
}
