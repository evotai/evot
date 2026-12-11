use std::fs::File;
use std::io::ErrorKind;
use std::path::PathBuf;

use super::types::OAuthCredential;
use super::types::OAuthStore;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::base::paths;

const STORE_VERSION: u32 = 1;

pub fn provider_auth_path() -> Result<PathBuf> {
    Ok(paths::state_root_dir()?.join("provider-auth.json"))
}

pub(crate) fn lock_oauth_store() -> Result<File> {
    let path = provider_auth_path()?.with_extension("store.lock");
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

pub fn load_oauth_store() -> Result<OAuthStore> {
    let path = provider_auth_path()?;
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(OAuthStore::default()),
        Err(error) => {
            return Err(EvotError::Conf(format!("read {}: {error}", path.display())));
        }
    };
    if raw.trim().is_empty() {
        return Ok(OAuthStore::default());
    }
    let store = serde_json::from_str::<OAuthStore>(&raw)
        .map_err(|error| EvotError::Conf(format!("parse {}: {error}", path.display())))?;
    Ok(store)
}

pub fn load_oauth_credential(provider: &str) -> Result<Option<OAuthCredential>> {
    Ok(load_oauth_store()?.providers.remove(provider))
}

pub fn save_oauth_credential(provider: &str, credential: OAuthCredential) -> Result<()> {
    let _lock = lock_oauth_store()?;
    let mut store = load_oauth_store()?;
    store.version = STORE_VERSION;
    store.providers.insert(provider.to_string(), credential);
    write_store_locked(&store)
}

/// Remove a stored provider credential. Returns `true` if one existed.
pub fn remove_oauth_credential(provider: &str) -> Result<bool> {
    let _lock = lock_oauth_store()?;
    let mut store = load_oauth_store()?;
    let existed = store.providers.remove(provider).is_some();
    if existed {
        store.version = STORE_VERSION;
        write_store_locked(&store)?;
    }
    Ok(existed)
}

/// Save a refreshed credential only if the on-disk refresh token still matches
/// `expected_refresh` (protecting against concurrent logout or re-login).
pub(crate) fn save_refreshed_credential(
    provider: &str,
    expected_refresh: &str,
    next: OAuthCredential,
) -> Result<Option<OAuthCredential>> {
    let _lock = lock_oauth_store()?;
    let mut store = load_oauth_store()?;
    match store.providers.get(provider) {
        None => Ok(None),
        Some(current) if current.refresh != expected_refresh => Ok(Some(current.clone())),
        Some(_) => {
            store.version = STORE_VERSION;
            store.providers.insert(provider.to_string(), next.clone());
            write_store_locked(&store)?;
            Ok(Some(next))
        }
    }
}

fn write_store_locked(store: &OAuthStore) -> Result<()> {
    let path = provider_auth_path()?;
    crate::base::atomic_file::write_private_atomic(
        &path,
        serde_json::to_string_pretty(store)?.as_bytes(),
    )
}
