//! Pluggable 5-layer runner hook pipeline (aligned with agy's `oneharness`
//! `PreInvocation` / `PreTool` / `PostTool` / `PostInvocation` / `Stop` hooks).
//!
//! Keeps `driver.rs` focused on core loop transitions while isolating policy
//! guards (doom-loop, thinking-only, message delivery & continuation,
//! steer framing, incomplete-steps, and extensible stop hooks) into clean
//! composable units.

use std::sync::Arc;

use super::config::AgentLoopConfig;
use super::doom_loop::DoomLoopDetector;
use super::doom_loop::DoomLoopIntervention;
use super::incomplete_steps_guard::IncompleteStepsGuard;
use super::inline_tool_call_guard::InlineToolCallGuard;
use super::steer_framing;
use super::thinking_only_guard::ThinkingOnlyGuard;
use crate::event::AgentErrorInfo;
use crate::event::AgentErrorKind;
use crate::types::AgentMessage;
use crate::types::AgentTool;
use crate::types::InputDelivery;
use crate::types::InputProvenance;
use crate::types::InputSource;
use crate::types::Message;

/// Outcome returned by a hook evaluation.
pub(crate) enum HookDecision {
    /// No intervention; continue normal phase transition.
    Pass,
    /// Inject messages into the active run and continue looping.
    Inject(Vec<AgentMessage>),
    /// Abort the turn with a visible runtime error.
    Fail(AgentErrorInfo),
}

/// Read-only context exposed to extensible `StopHook` callbacks before a run
/// settles cleanly.
pub struct StopHookContext<'a> {
    pub assistant_message: &'a Message,
    pub messages: &'a [AgentMessage],
    pub tools: &'a [Box<dyn AgentTool>],
    pub has_running_background_tasks: bool,
    pub turn_settled: bool,
}

/// Optional callback invoked before a run stops cleanly. Returning `Some(msg)`
/// injects the message and continues the loop instead of stopping.
pub type StopHookFn = Arc<dyn Fn(&StopHookContext<'_>) -> Option<AgentMessage> + Send + Sync>;

/// Stateful hook bundle owned by one `run_loop` execution.
pub(crate) struct RunnerHooks {
    doom_detector: DoomLoopDetector,
    thinking_only_guard: ThinkingOnlyGuard,
    inline_tool_call_guard: InlineToolCallGuard,
    incomplete_steps_guard: IncompleteStepsGuard,
    stop_hooks: Vec<StopHookFn>,
}

impl RunnerHooks {
    pub(crate) fn new(stop_hooks: Vec<StopHookFn>) -> Self {
        Self {
            doom_detector: DoomLoopDetector::new(3),
            thinking_only_guard: ThinkingOnlyGuard::new(),
            inline_tool_call_guard: InlineToolCallGuard::new(),
            incomplete_steps_guard: IncompleteStepsGuard::new(),
            stop_hooks,
        }
    }

    /// Observe incoming user/runtime messages so per-user-turn guards reset cleanly.
    pub(crate) fn on_message(&mut self, msg: &AgentMessage) {
        self.incomplete_steps_guard.on_message(msg);
    }

    /// PreTool hook: detect repeated identical tool-call batches.
    pub(crate) fn pre_tool_check(
        &mut self,
        tool_calls: &[(String, String, serde_json::Value)],
    ) -> Option<DoomLoopIntervention> {
        // A real tool call ends a streak of calls written as text.
        self.inline_tool_call_guard.reset();
        self.doom_detector.check(tool_calls)
    }

    /// PreInvocation hook: frame newly delivered mid-turn user steering when a
    /// real user steering message interrupted an unfinished foreground tool
    /// batch or arrived while an active step checklist is open.
    pub(crate) fn frame_steering(
        &self,
        steering: Vec<AgentMessage>,
        interrupted_foreground_tool_batch: bool,
        skipped_tool_calls: bool,
        context_messages: &[AgentMessage],
        config: &AgentLoopConfig,
    ) -> Vec<AgentMessage> {
        let has_active_steps = crate::tools::has_active_steps(context_messages);
        if !steer_framing::should_frame_steer(
            &steering,
            interrupted_foreground_tool_batch,
            has_active_steps,
        ) {
            return steering;
        }
        let has_running_bg = config
            .has_running_background_tasks
            .as_ref()
            .is_some_and(|f| f());
        steer_framing::frame(
            steering,
            skipped_tool_calls,
            has_active_steps,
            has_running_bg,
        )
    }

    /// PostInvocation hooks:
    /// 1. `ThinkingOnlyGuard` — retry once if model emitted only reasoning, or
    ///    fail visibly when retries are exhausted.
    /// 2. `InlineToolCallGuard` — retry when the model wrote a tool call as
    ///    text instead of calling the tool, or fail visibly when exhausted.
    /// 3. Background task notifications — drain completions belonging to the
    ///    current request before evaluating stop hooks or queued follow-ups.
    pub(crate) fn post_invocation_check(
        &mut self,
        assistant_message: &Message,
        config: &AgentLoopConfig,
        can_drain_bg: bool,
    ) -> HookDecision {
        if let Some(nudge) = self.thinking_only_guard.check(assistant_message, false) {
            return HookDecision::Inject(vec![nudge]);
        }
        if self.thinking_only_guard.exhausted()
            && super::thinking_only_guard::is_thinking_only(assistant_message)
        {
            return HookDecision::Fail(AgentErrorInfo {
                kind: AgentErrorKind::Runtime,
                message: "The model produced only internal reasoning and no visible \
                          answer after retries. Retry the turn, or switch models."
                    .into(),
            });
        }

        if let Some(nudge) = self.inline_tool_call_guard.check(assistant_message) {
            return HookDecision::Inject(vec![nudge]);
        }
        if self.inline_tool_call_guard.exhausted()
            && super::inline_tool_call_guard::is_inline_tool_call(assistant_message)
        {
            return HookDecision::Fail(AgentErrorInfo {
                kind: AgentErrorKind::Runtime,
                message: "The model kept writing tool calls as plain text instead of calling \
                          the tools, so nothing was executed. Retry the turn, or switch models."
                    .into(),
            });
        }

        if can_drain_bg {
            let notifications = drain_background_notifications(config);
            if !notifications.is_empty() {
                return HookDecision::Inject(notifications);
            }
        }

        HookDecision::Pass
    }

    /// Drain queued `follow_up` messages only after the current request has
    /// settled (`stop_check` passed), stamping untagged user inputs with
    /// `InputDelivery::FollowUp` (`mid_run = false`) so the follow-up starts a
    /// clean request and checklist scope.
    pub(crate) fn follow_up_check(&self, config: &AgentLoopConfig) -> HookDecision {
        let mut follow_ups = config
            .get_follow_up_messages
            .as_ref()
            .map(|f| f())
            .unwrap_or_default();
        stamp_follow_ups(&mut follow_ups);
        if !follow_ups.is_empty() {
            return HookDecision::Inject(follow_ups);
        }
        HookDecision::Pass
    }

    /// Stop hooks: run before the turn exits cleanly.
    /// Includes built-in `IncompleteStepsGuard` plus any caller-registered
    /// stop hooks (e.g. `IdleSubagentGuardStopHook`).
    pub(crate) fn stop_check(
        &mut self,
        assistant_message: &Message,
        messages: &[AgentMessage],
        tools: &[Box<dyn AgentTool>],
        config: &AgentLoopConfig,
        can_drain_bg: bool,
        turn_settled: bool,
    ) -> HookDecision {
        let has_running_bg = config
            .has_running_background_tasks
            .as_ref()
            .is_some_and(|f| f());

        if can_drain_bg && !turn_settled {
            if let Some(nudge) = self.incomplete_steps_guard.check(
                assistant_message,
                messages,
                tools,
                has_running_bg,
            ) {
                return HookDecision::Inject(vec![nudge]);
            }
        }

        if !self.stop_hooks.is_empty() {
            let ctx = StopHookContext {
                assistant_message,
                messages,
                tools,
                has_running_background_tasks: has_running_bg,
                turn_settled,
            };
            let mut injected = Vec::new();
            for hook in &self.stop_hooks {
                if let Some(msg) = hook(&ctx) {
                    injected.push(msg);
                }
            }
            if !injected.is_empty() {
                return HookDecision::Inject(injected);
            }
        }

        HookDecision::Pass
    }
}

pub(crate) fn drain_background_notifications(config: &AgentLoopConfig) -> Vec<AgentMessage> {
    config
        .get_background_notifications
        .as_ref()
        .map(|f| f())
        .unwrap_or_default()
}

pub(crate) fn stamp_follow_ups(messages: &mut [AgentMessage]) {
    for msg in messages {
        if let AgentMessage::Llm(Message::User {
            content,
            provenance,
            ..
        }) = msg
        {
            let input = provenance.get_or_insert_with(|| {
                InputProvenance::new(vec![InputSource::User; content.len()])
            });
            input.apply_delivery(InputDelivery::FollowUp);
        }
    }
}
