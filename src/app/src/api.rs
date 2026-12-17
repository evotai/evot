//! The NAPI addon's only door into this crate (guard:
//! `tests/base/architecture_test.rs`). Items are re-exported by name; a
//! cohesive service namespace whose functions only read well qualified
//! (`privacy::settings`, `acp::serve_stdio`) is re-exported as a module.

pub use crate::agent::bootstrap::build_agent;
pub use crate::agent::models::cycle_thinking_level;
pub use crate::agent::models::model_catalog;
pub use crate::agent::models::pin_default_model;
pub use crate::agent::models::set_thinking_level;
pub use crate::agent::models::ModelSelection;
pub use crate::agent::models::PinOutcome;
pub use crate::agent::models::SelectionReload;
pub use crate::agent::Agent;
pub use crate::agent::BackgroundReason;
pub use crate::agent::BackgroundWakeHandler;
pub use crate::agent::ForkRequest;
pub use crate::agent::ForkedAgent;
pub use crate::agent::HostTools;
pub use crate::agent::QueryRequest;
pub use crate::agent::Run;
pub use crate::agent::RunControl;
pub use crate::agent::SubmitOutcome;
pub use crate::agent::ToolMode;
pub use crate::auth;
pub use crate::base::error::EvotError;
pub use crate::base::error::Result;
pub use crate::cloud::share;
pub use crate::cloud::share::parse_session_share_link;
pub use crate::cloud::sync;
pub use crate::cloud::sync::import_shared_session;
pub use crate::conf::persist_default_thinking_level;
pub use crate::conf::thinking_level_from_str;
pub use crate::conf::Config;
pub use crate::conf::LlmConfig;
pub use crate::privacy;
pub use crate::session::compact::orchestrator::ManualCompactionObserver;
pub use crate::session::compact::orchestrator::ManualCompactionPhase;
pub use crate::session::conversation::input::transcript_views;
pub use crate::session::conversation::RunEvent;
pub use crate::session::Session;
pub use crate::suggestion;
pub use crate::surface::acp;
pub use crate::surface::contracts::ConfigInfo;
pub use crate::surface::contracts::HostEvent;
pub use crate::surface::gateway::channel_tasks::ChannelTasks;
pub use crate::surface::gateway::channels::http::Server;
pub use crate::surface::gateway::registry::configured_names;
pub use crate::surface::service::spawn_runtime_tasks;
pub use crate::surface::service::start;
pub use crate::types::CloudAccess;
pub use crate::types::CloudSync;
pub use crate::types::CloudVisibility;
