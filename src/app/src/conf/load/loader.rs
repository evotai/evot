use super::apply_env::apply_env;
use super::cloud::apply_cloud_provider;
use super::cloud::reconcile_cloud_env;
use super::env_file::ensure_env_file;
use super::env_file::load_env_file;
use super::env_file::load_process_env;
use super::oauth::apply_oauth_providers;
use super::source::load_file_source;
use crate::base::error::Result;
use crate::base::paths;
use crate::conf::default_config;
use crate::conf::Config;

pub(in crate::conf) fn load_config_inner(env_file: Option<&str>) -> Result<Config> {
    let mut config = default_config()?;

    // 1. TOML
    let file_source = load_file_source(&paths::config_file_path()?)?;
    file_source.apply(&mut config)?;

    // 2. Env file
    let (env_path, is_custom_env) = match env_file {
        Some(path) => (paths::expand_home_path(path)?, true),
        None => (paths::default_env_file_path()?, false),
    };
    if is_custom_env {
        if !env_path.exists() {
            return Err(crate::base::error::EvotError::Conf(format!(
                "env file not found: {}",
                env_path.display()
            )));
        }
    } else {
        ensure_env_file(&env_path)?;
    }
    let transaction = crate::conf::env_transaction::EnvTransaction::open(&env_path)?;
    let env_file_vars = load_env_file(transaction.path())?;
    apply_env(&mut config, &env_file_vars)?;

    config.env_file_path = env_path;

    // 3. Process env (highest priority)
    let process_vars = load_process_env();
    apply_env(&mut config, &process_vars)?;

    // Default provider: if not explicitly set, use the first registered provider
    if config.llm.provider.is_empty() {
        if let Some(first) = config.providers.keys().next() {
            config.llm.provider = first.clone();
        }
    }

    apply_cloud_provider(&mut config)?;
    reconcile_cloud_env(&mut config, &env_file_vars, &transaction);
    apply_oauth_providers(&mut config)?;
    config.env_revision = Some(transaction.revision()?);

    if !config.providers.contains_key(&config.llm.provider) {
        if let Some(first) = config.providers.keys().next() {
            config.llm.provider = first.clone();
        }
    } else if !config.cloud_providers.contains(&config.llm.provider)
        && !config.oauth_providers.contains(&config.llm.provider)
        && config
            .providers
            .get(&config.llm.provider)
            .is_some_and(|profile| profile.api_key.trim().is_empty())
    {
        // When a default stub provider has no API key configured yet, land on
        // a connected OAuth subscription provider automatically.
        if let Some(oauth_provider) = config.oauth_providers.iter().next() {
            config.llm.provider = oauth_provider.clone();
            config.llm.model_override = None;
        }
    }

    // Apply instance isolation: if EVOT_ID is set, redirect fs storage
    if let Some(ref id) = config.id {
        let isolated_root = paths::state_root_dir()?.join(id);
        config.storage.fs.root_dir = isolated_root;
    }

    Ok(config)
}
