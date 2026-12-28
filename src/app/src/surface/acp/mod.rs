//! Agent Client Protocol (ACP) v1 endpoint.
//!
//! Exposes the application agent as an ACP agent over newline-delimited
//! JSON-RPC, so editors and embedding tools can drive evot without the
//! terminal UI. Only protocol adaptation lives here; the agent loop, session
//! storage, tool execution, and cancellation stay in the application layer.

mod config_reload;
mod connection;
mod errors;
mod history;
mod mcp;
mod models;
mod options;
mod permission;
mod projection;
mod prompt;
mod server;
mod tasks;

pub use options::ask_permission;
pub use options::tool_mode;
pub use options::AcpOptions;
pub use server::serve;
pub use server::serve_stdio;
