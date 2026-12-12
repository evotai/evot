mod compaction_check;
mod config;
mod driver;
pub(crate) mod event_sink;

pub(crate) mod doom_loop;
mod incomplete_steps_guard;
mod llm_call;
mod steer_framing;
mod thinking_only_guard;
mod tool_exec;
mod tool_plan;

pub use config::AfterTurnFn;
pub use config::AgentLoopConfig;
pub use config::BeforeTurnFn;
pub use config::ConvertToLlmFn;
pub use config::GetMessagesFn;
pub use config::HasRunningTasksFn;
pub use config::ThinkingLevelFn;
pub use config::TransformContextFn;
pub use doom_loop::DoomLoopDetector;
pub use driver::agent_loop;
pub use driver::agent_loop_continue;
pub(crate) use driver::agent_loop_continue_with_state;
pub(crate) use driver::agent_loop_with_state;
pub(crate) use driver::LoopProgress;
pub use thinking_only_guard::ThinkingOnlyGuard;
