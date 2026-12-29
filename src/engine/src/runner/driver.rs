//! The core agent loop: prompt → LLM stream → tool execution → repeat.
//!
//! - `agent_loop()` starts with new prompt messages
//! - `agent_loop_continue()` resumes from existing context
//!
//! Both deliver `AgentEvent`s through a bounded channel; a closed receiver
//! cancels the run.

use std::sync::Arc;

use tokio::sync::mpsc;

use super::compaction_check::check_compaction;
use super::compaction_check::CompactionCheckInput;
use super::compaction_check::CompactionCheckPhase;
use super::compaction_check::CompactionRequestShape;
use super::config::AgentLoopConfig;
use super::config::ThinkingLevelFn;
use super::event_sink::EventSink;
use super::hooks::drain_background_notifications;
use super::hooks::HookDecision;
use super::hooks::RunnerHooks;
use super::hooks::StopHookFn;
use super::llm_call::stream_assistant_response;
use super::llm_call::AssistantStreamInput;
use super::tool_exec::build_tool_definitions;
use super::tool_exec::execute_tool_calls;
use super::tool_exec::fail_tool_calls;
use super::tool_exec::skip_tool_call_doom_loop;
use super::tool_exec::ToolExecEnv;
use super::tool_plan::ToolPlan;
use crate::context::ContextTracker;
use crate::context::ExecutionTracker;
use crate::context::SharedExecutionTracker;
use crate::context::{self};
use crate::event::AgentErrorInfo;
use crate::event::AgentErrorKind;
use crate::event::AgentEvent;
use crate::time::now_ms;
use crate::types::*;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum PostTurnCompaction {
    /// Standalone engine default: run proactive 80% compaction synchronously
    /// before emitting `AgentEnd`.
    #[default]
    Inline,
    /// Host executes proactive post-turn compaction asynchronously in the
    /// background after `RunFinished`; only `will_retry` recovery runs inline.
    Background,
}

#[derive(Default)]
pub(crate) struct LoopProgress {
    pub(crate) turn_offset: usize,
    pub(crate) initial_step_seq: Option<u64>,
    pub(crate) process_manager: Option<Arc<crate::tools::ProcessManager>>,
    pub(crate) tracker: Option<SharedExecutionTracker>,
    pub(crate) live_thinking_level: Option<ThinkingLevelFn>,
    pub(crate) yield_before_request: tokio_util::sync::CancellationToken,
    pub(crate) check_context: bool,
    pub(crate) stop_hooks: Vec<StopHookFn>,
    pub(crate) post_turn_compaction: PostTurnCompaction,
}

pub(crate) struct AgentLoopOutcome {
    pub(crate) messages: Vec<AgentMessage>,
    pub(crate) compaction_state: Option<crate::context::CompactionState>,
}

/// Start an agent loop with new prompt messages.
pub async fn agent_loop(
    prompts: Vec<AgentMessage>,
    context: &mut AgentContext,
    config: &AgentLoopConfig,
    tx: mpsc::Sender<AgentEvent>,
    cancel: tokio_util::sync::CancellationToken,
) -> Vec<AgentMessage> {
    let sink = EventSink::new(tx, cancel.clone());
    agent_loop_with_state(
        prompts,
        context,
        config,
        sink,
        cancel,
        LoopProgress::default(),
    )
    .await
    .messages
}

pub(crate) async fn agent_loop_with_state(
    prompts: Vec<AgentMessage>,
    context: &mut AgentContext,
    config: &AgentLoopConfig,
    tx: EventSink,
    cancel: tokio_util::sync::CancellationToken,
    progress: LoopProgress,
) -> AgentLoopOutcome {
    tx.send(AgentEvent::AgentStart).await.ok();
    let mut new_messages = prompts.clone();
    tx.send(AgentEvent::TurnStart).await.ok();

    let compaction_state = run_loop(
        context,
        &mut new_messages,
        prompts,
        config,
        &tx,
        &cancel,
        progress,
    )
    .await;

    tx.send(AgentEvent::AgentEnd {
        messages: new_messages.clone(),
    })
    .await
    .ok();
    AgentLoopOutcome {
        messages: new_messages,
        compaction_state,
    }
}

/// Continue an agent loop from existing context (for retries).
pub async fn agent_loop_continue(
    context: &mut AgentContext,
    config: &AgentLoopConfig,
    tx: mpsc::Sender<AgentEvent>,
    cancel: tokio_util::sync::CancellationToken,
) -> Vec<AgentMessage> {
    let sink = EventSink::new(tx, cancel.clone());
    agent_loop_continue_with_state(context, config, sink, cancel, LoopProgress::default())
        .await
        .messages
}

pub(crate) async fn agent_loop_continue_with_state(
    context: &mut AgentContext,
    config: &AgentLoopConfig,
    tx: EventSink,
    cancel: tokio_util::sync::CancellationToken,
    progress: LoopProgress,
) -> AgentLoopOutcome {
    tx.send(AgentEvent::AgentStart).await.ok();

    let invalid_state = if context.messages.is_empty() {
        Some("Cannot continue: no messages in context")
    } else if context
        .messages
        .last()
        .is_some_and(|message| message.role() == "assistant")
    {
        Some("Cannot continue from assistant message")
    } else {
        None
    };
    if let Some(message) = invalid_state {
        tx.send(AgentEvent::Error {
            error: AgentErrorInfo {
                kind: AgentErrorKind::Runtime,
                message: message.into(),
            },
        })
        .await
        .ok();
        tx.send(AgentEvent::AgentEnd { messages: vec![] })
            .await
            .ok();
        return AgentLoopOutcome {
            messages: vec![],
            compaction_state: config.initial_compaction_state.clone(),
        };
    }

    let mut new_messages = Vec::new();
    tx.send(AgentEvent::TurnStart).await.ok();

    let compaction_state = run_loop(
        context,
        &mut new_messages,
        Vec::new(),
        config,
        &tx,
        &cancel,
        progress,
    )
    .await;

    tx.send(AgentEvent::AgentEnd {
        messages: new_messages.clone(),
    })
    .await
    .ok();
    AgentLoopOutcome {
        messages: new_messages,
        compaction_state,
    }
}

/// Main response loop shared by `agent_loop` and `agent_loop_continue`.
///
/// Tool calls, steering, retries, and follow-ups all continue this loop. The
/// compaction check runs only after those sources are drained.
async fn run_loop(
    context: &mut AgentContext,
    new_messages: &mut Vec<AgentMessage>,
    initial_prompts: Vec<AgentMessage>,
    config: &AgentLoopConfig,
    tx: &EventSink,
    cancel: &tokio_util::sync::CancellationToken,
    progress: LoopProgress,
) -> Option<crate::context::CompactionState> {
    let LoopProgress {
        turn_offset,
        initial_step_seq,
        process_manager,
        tracker,
        live_thinking_level,
        yield_before_request,
        check_context,
        stop_hooks,
        post_turn_compaction,
    } = progress;
    let mut step_seq = initial_step_seq.unwrap_or(context.messages.len() as u64);
    if let Some(manager) = process_manager.as_ref() {
        manager.sync_step_floor(step_seq);
    }
    let thinking_level = || {
        live_thinking_level
            .as_ref()
            .map_or(config.thinking_level, |level| level())
    };
    let mut first_turn = true;
    let mut turn_number = turn_offset;
    let tracker = tracker.or_else(|| {
        config
            .execution_limits
            .clone()
            .map(|limits| Arc::new(parking_lot::Mutex::new(ExecutionTracker::new(limits))))
    });
    let idle_clock = tracker.as_ref().map(|tracker| tracker.lock().idle_clock());
    let mut hooks = RunnerHooks::new(stop_hooks);
    let mut context_tracker = ContextTracker::new();
    if let Some(timestamp) = config
        .initial_compaction_state
        .as_ref()
        .map(|state| state.timestamp)
        .filter(|timestamp| *timestamp > 0)
    {
        context_tracker.record_compaction_done(timestamp);
    }
    let mut compaction_controller = config.context_config.as_ref().map(|ctx_cfg| {
        let phase_tx = tx.clone();
        let observer: crate::context::CompactionObserver = Arc::new(move |update| {
            phase_tx.progress(AgentEvent::ContextCompactionPhase {
                phase: update.phase,
                activity: update.activity,
            });
        });
        let external_aux = config.compaction_auxiliary_snapshot.clone();
        let auxiliary_snapshot: crate::context::AuxiliarySnapshotFn =
            Arc::new(move |messages: &[AgentMessage]| {
                crate::context::combine_auxiliary_sections([
                    external_aux.as_ref().and_then(|f| f(messages)),
                    crate::tools::format_active_steps_snapshot(messages),
                ])
            });
        let controller = crate::context::CompactionController::new(
            crate::context::CompactionConfig::from_context_config(ctx_cfg),
        )
        .with_observer(observer)
        .with_auxiliary_snapshot(auxiliary_snapshot);
        match config.initial_compaction_state.clone() {
            Some(state) => controller.with_state(state),
            None => controller,
        }
    });

    // Match pi's prompt-time compaction check: inspect the previous assistant
    // before the new explicit prompt enters context. This runs once per agent
    // prompt, not before every provider call in the tool/retry loop.
    if (!initial_prompts.is_empty() || check_context)
        && !cancel.is_cancelled()
        && !yield_before_request.is_cancelled()
    {
        let previous_assistant = context
            .messages
            .iter()
            .rev()
            .find_map(|message| match message {
                AgentMessage::Llm(message @ Message::Assistant { .. }) => Some(message.clone()),
                _ => None,
            });
        if let Some(previous_assistant) = previous_assistant {
            let tool_defs = build_tool_definitions(context, &config.model);
            check_compaction(
                &mut compaction_controller,
                &mut context_tracker,
                &mut context.messages,
                &context.tools,
                CompactionCheckInput {
                    assistant_message: &previous_assistant,
                    config,
                    thinking_level: thinking_level(),
                    request_shape: CompactionRequestShape {
                        system_prompt: &context.system_prompt,
                        tools: &tool_defs,
                        prompt_cache_key: context.prompt_cache_key.as_deref(),
                    },
                    phase: if check_context {
                        CompactionCheckPhase::BeforeResume
                    } else {
                        CompactionCheckPhase::BeforePrompt
                    },
                },
                cancel.clone(),
                tx,
            )
            .await;
        }
    }

    let original_initial_len = initial_prompts.len();
    let initial_prompts = if has_steered_user_message(&initial_prompts) {
        hooks.frame_steering(initial_prompts, false, false, &context.messages, config)
    } else {
        initial_prompts
    };
    for (idx, prompt) in initial_prompts.into_iter().enumerate() {
        if matches!(prompt, AgentMessage::Llm(Message::User { .. })) {
            if let Some(controller) = compaction_controller.as_mut() {
                controller.on_user_message();
            }
        }
        hooks.on_message(&prompt);
        tx.send(AgentEvent::MessageStart {
            message: prompt.clone(),
        })
        .await
        .ok();
        tx.send(AgentEvent::MessageEnd {
            message: prompt.clone(),
        })
        .await
        .ok();
        context.messages.push(prompt.clone());
        if idx >= original_initial_len {
            new_messages.push(prompt);
        }
        step_seq = step_seq.saturating_add(1);
    }

    // Check for steering messages and ready background notifications at start.
    let mut pending: Vec<AgentMessage> = config
        .get_steering_messages
        .as_ref()
        .map(|f| f())
        .unwrap_or_default();
    if !cancel.is_cancelled() && !yield_before_request.is_cancelled() {
        pending.extend(drain_background_notifications(config));
    }

    // Process provider turns until tools, steering, and follow-ups are drained.
    loop {
        if cancel.is_cancelled() {
            requeue_if_any(config, &mut pending);
            break;
        }

        // Any messages already drained from the host queues must be written
        // to history before yielding so the receiving segment can replay them.
        if !first_turn && pending.is_empty() && yield_before_request.is_cancelled() {
            tx.send(AgentEvent::SegmentYielded).await.ok();
            break;
        }
        let mut steering_after_tools: Option<Vec<AgentMessage>> = None;
        let mut turn_settled = false;

        if !first_turn {
            tx.send(AgentEvent::TurnStart).await.ok();
        } else {
            first_turn = false;
        }

        // Initial prompts were committed above. Preserve the distinction between
        // mid-run steering (`mid_run: true`) and post-settlement follow-ups
        // (`delivery: FollowUp`, `mid_run: false`) through compaction and replay.
        let injected_count = pending.len();
        let mut user_injected_count = 0usize;
        if !pending.is_empty() {
            for mut msg in pending.drain(..) {
                if let AgentMessage::Llm(Message::User {
                    content,
                    provenance,
                    ..
                }) = &mut msg
                {
                    let input = provenance.get_or_insert_with(|| {
                        InputProvenance::new(vec![InputSource::User; content.len()])
                    });
                    if input.has_authored_user_input() {
                        user_injected_count += 1;
                        let delivery = if input.delivery == InputDelivery::FollowUp {
                            InputDelivery::FollowUp
                        } else {
                            InputDelivery::Steer
                        };
                        input.apply_delivery(delivery);
                    }
                    if let Some(controller) = compaction_controller.as_mut() {
                        controller.on_user_message();
                    }
                }
                hooks.on_message(&msg);
                tx.send(AgentEvent::MessageStart {
                    message: msg.clone(),
                })
                .await
                .ok();
                tx.send(AgentEvent::MessageEnd {
                    message: msg.clone(),
                })
                .await
                .ok();
                context.messages.push(msg.clone());
                new_messages.push(msg);
                step_seq = step_seq.saturating_add(1);
            }
        }

        // Check execution limits
        if let Some(reason) = tracker
            .as_ref()
            .and_then(|tracker| tracker.lock().check_limits())
        {
            let limit_msg = AgentMessage::Llm(Message::User {
                provenance: Some(crate::InputProvenance::runtime(1, "execution_limit", None)),
                content: vec![Content::Text {
                    text: format!("[Agent stopped: {}]", reason),
                }],
                timestamp: now_ms(),
            });
            tx.send(AgentEvent::MessageStart {
                message: limit_msg.clone(),
            })
            .await
            .ok();
            tx.send(AgentEvent::MessageEnd {
                message: limit_msg.clone(),
            })
            .await
            .ok();
            context.messages.push(limit_msg.clone());
            new_messages.push(limit_msg);
            break;
        }

        // before_turn callback — abort if it returns false
        if let Some(ref before_turn) = config.before_turn {
            if !before_turn(&context.messages, turn_number) {
                break;
            }
        }
        turn_number += 1;

        let tool_defs = build_tool_definitions(context, &config.model);
        context_tracker.record_request_overhead(&context.system_prompt, &tool_defs);

        // Build budget snapshot for observability. Compaction itself follows
        // pi's response-driven policy and does not run before every tool or
        // retry call.
        let budget_snapshot = context_tracker.budget_snapshot(
            &context.messages,
            config.context_config.as_ref(),
            config.model_config.as_ref().map(|model| model.provider()),
            Some(&config.model),
        );

        // Stream assistant response
        let assistant_result =
            stream_assistant_response(context, config, tx, cancel, AssistantStreamInput {
                turn: turn_number,
                injected_count,
                user_injected_count,
                budget: budget_snapshot,
                idle_clock: idle_clock.clone(),
                thinking_level: &thinking_level,
                yield_before_request: &yield_before_request,
            })
            .await;
        let Some(message) = assistant_result else {
            tx.send(AgentEvent::SegmentYielded).await.ok();
            break;
        };

        // Preserve provider text so finalization cannot erase streamed content.
        let agent_msg: AgentMessage = message.clone().into();
        context.messages.push(agent_msg.clone());
        new_messages.push(agent_msg.clone());
        step_seq = step_seq.saturating_add(1);

        // Tool calls are extracted before compaction. A tool-use assistant
        // message must stay adjacent to its tool results; compacting before
        // results are appended creates orphaned pairs that provider APIs
        // reject.
        let tool_calls: Vec<_> = match &message {
            Message::Assistant { content, .. } => content
                .iter()
                .filter_map(|c| match c {
                    Content::ToolCall {
                        id,
                        name,
                        arguments,
                        ..
                    } => Some((id.clone(), name.clone(), arguments.clone())),
                    _ => None,
                })
                .collect(),
            _ => vec![],
        };

        let has_tool_calls = !tool_calls.is_empty();

        // Assistant responses always complete before run-end compaction is
        // evaluated, matching pi's agent_end-driven lifecycle. Overflow
        // recovery may remove the failed response from active context, but
        // the completed event remains available for transcript persistence.
        tx.send(AgentEvent::MessageEnd {
            message: agent_msg.clone(),
        })
        .await
        .ok();

        // Match pi's message_end lifecycle: every non-error assistant response
        // clears a prior overflow-recovery attempt before run-end compaction.
        if !matches!(message, Message::Assistant {
            stop_reason: StopReason::Error,
            ..
        }) {
            if let Some(controller) = compaction_controller.as_mut() {
                controller.on_non_error_response();
            }
        }

        // Check for error/abort
        if let Message::Assistant {
            ref stop_reason,
            ref error_message,
            ref usage,
            ..
        } = message
        {
            if *stop_reason == StopReason::Error || *stop_reason == StopReason::Aborted {
                // Emit unified Error event for provider errors (but not cancellations)
                if *stop_reason == StopReason::Error && !cancel.is_cancelled() {
                    let err_str = error_message
                        .as_deref()
                        .unwrap_or("Unknown error")
                        .to_string();
                    tx.send(AgentEvent::Error {
                        error: AgentErrorInfo {
                            kind: AgentErrorKind::Provider,
                            message: err_str,
                        },
                    })
                    .await
                    .ok();
                }
                // Call after_turn even on error/abort so callers tracking usage don't miss this turn
                if let Some(ref after_turn) = config.after_turn {
                    after_turn(&context.messages, usage);
                }
                tx.send(AgentEvent::TurnEnd {
                    message: agent_msg,
                    tool_results: vec![],
                })
                .await
                .ok();

                let should_retry = check_compaction(
                    &mut compaction_controller,
                    &mut context_tracker,
                    &mut context.messages,
                    &context.tools,
                    CompactionCheckInput {
                        assistant_message: &message,
                        config,
                        thinking_level: thinking_level(),
                        request_shape: CompactionRequestShape {
                            system_prompt: &context.system_prompt,
                            tools: &tool_defs,
                            prompt_cache_key: context.prompt_cache_key.as_deref(),
                        },
                        phase: CompactionCheckPhase::RunEnd,
                    },
                    cancel.clone(),
                    tx,
                )
                .await;
                if should_retry {
                    // The failed assistant remains in emitted transcript
                    // events, but not in active context or this run's result.
                    new_messages.pop();
                    continue;
                }
                break;
            }
        }

        // PreTool hook: doom-loop detection.
        if has_tool_calls {
            if let Some(intervention) = hooks.pre_tool_check(&tool_calls) {
                let mut tool_results = Vec::new();
                for (id, name, args) in &tool_calls {
                    let result = skip_tool_call_doom_loop(id, name, args, tx).await;
                    let am: AgentMessage = result.clone().into();
                    context.messages.push(am.clone());
                    new_messages.push(am);
                    tool_results.push(result);
                }
                step_seq = step_seq.saturating_add(tool_results.len() as u64);
                pending.push(intervention.steering_message);

                // Track turn + emit TurnEnd, then continue inner loop.
                record_execution_turn(tracker.as_ref(), &message, &agent_msg);
                if let Some(ref after_turn) = config.after_turn {
                    let usage = match &message {
                        Message::Assistant { usage, .. } => usage.clone(),
                        _ => Usage::default(),
                    };
                    after_turn(&context.messages, &usage);
                }
                tx.send(AgentEvent::TurnEnd {
                    message: agent_msg,
                    tool_results,
                })
                .await
                .ok();
                continue;
            }
        }

        let mut segment_ended = false;
        let mut tool_results = Vec::new();
        let mut skipped_tool_calls = false;
        if has_tool_calls {
            let plan = ToolPlan::select(&message, &context.tools, &tool_calls);
            if let ToolPlan::Reject(reason) = plan {
                tool_results = fail_tool_calls(&tool_calls, tx, reason).await;
            } else {
                let execution = execute_tool_calls(
                    ToolExecEnv {
                        tools: &context.tools,
                        tx,
                        cancel,
                        cwd: &context.cwd,
                        path_guard: &context.path_guard,
                        spill: &config.spill,
                        idle_clock: idle_clock.as_ref(),
                        supports_image: config
                            .model_config
                            .as_ref()
                            .map(|m| m.supports_image())
                            .unwrap_or(true),
                        step_seq_base: step_seq,
                    },
                    &tool_calls,
                    config
                        .get_steering_messages
                        .as_ref()
                        .filter(|_| plan != ToolPlan::EndSegment),
                    &config.tool_execution,
                )
                .await;

                tool_results = execution.tool_results;
                steering_after_tools = execution.steering_messages;
                skipped_tool_calls = execution.skipped_tool_calls;
            }

            turn_settled = plan.settled(&tool_calls, &tool_results);
            segment_ended = plan == ToolPlan::EndSegment && turn_settled;

            for result in &tool_results {
                let am: AgentMessage = result.clone().into();
                context.messages.push(am.clone());
                new_messages.push(am);
            }
            step_seq = step_seq.saturating_add(tool_results.len() as u64);
            if let Some(manager) = process_manager.as_ref() {
                manager.sync_step_floor(step_seq);
            }

            if !segment_ended && steering_after_tools.is_none() {
                let steering = config
                    .get_steering_messages
                    .as_ref()
                    .map(|f| f())
                    .unwrap_or_default();
                if !steering.is_empty() {
                    steering_after_tools = Some(steering);
                }
            }
            // PreInvocation steer framing: frame mid-run user steering when it
            // interrupted an unfinished foreground tool batch or arrived while
            // an active step checklist is open.
            steering_after_tools = steering_after_tools.map(|steering| {
                hooks.frame_steering(
                    steering,
                    !turn_settled,
                    skipped_tool_calls,
                    &context.messages,
                    config,
                )
            });
        }

        // Track turn for execution limits
        record_execution_turn(tracker.as_ref(), &message, &agent_msg);

        // after_turn callback
        if let Some(ref after_turn) = config.after_turn {
            let usage = match &message {
                Message::Assistant { usage, .. } => usage.clone(),
                _ => Usage::default(),
            };
            after_turn(&context.messages, &usage);
        }

        tx.send(AgentEvent::TurnEnd {
            message: agent_msg,
            tool_results,
        })
        .await
        .ok();

        if segment_ended {
            requeue_if_any(config, &mut pending);
            if let Some(mut steering) = steering_after_tools.take() {
                requeue_if_any(config, &mut steering);
            }
            break;
        }

        // A tool turn that has grown the active context to the summary
        // threshold compacts here, before the next provider call, instead of
        // waiting for run end or a provider overflow. Threshold compaction
        // never asks for a retry; the fresh tool results stay in context.
        // Below the line the controller only sees the usage, which re-arms
        // threshold compaction after a previous one.
        if has_tool_calls && !cancel.is_cancelled() && !yield_before_request.is_cancelled() {
            if super::compaction_check::tool_turn_needs_compaction_check(
                &compaction_controller,
                &context_tracker,
                &context.messages,
                config,
                &message,
            ) {
                check_compaction(
                    &mut compaction_controller,
                    &mut context_tracker,
                    &mut context.messages,
                    &context.tools,
                    CompactionCheckInput {
                        assistant_message: &message,
                        config,
                        thinking_level: thinking_level(),
                        request_shape: CompactionRequestShape {
                            system_prompt: &context.system_prompt,
                            tools: &tool_defs,
                            prompt_cache_key: context.prompt_cache_key.as_deref(),
                        },
                        phase: CompactionCheckPhase::ToolTurn,
                    },
                    cancel.clone(),
                    tx,
                )
                .await;
            } else {
                super::compaction_check::note_tool_turn_usage(
                    &mut compaction_controller,
                    config,
                    &message,
                );
            }
        }

        let can_drain_bg = !cancel.is_cancelled() && !yield_before_request.is_cancelled();

        // Continue the current run while tool work or steering remains, folding
        // in any background task notifications ready before the next LLM call.
        if let Some(mut steering) = steering_after_tools.take() {
            if !steering.is_empty() {
                if can_drain_bg {
                    steering.extend(drain_background_notifications(config));
                }
                pending = steering;
                continue;
            }
        }
        if !pending.is_empty() {
            if can_drain_bg {
                pending.extend(drain_background_notifications(config));
            }
            continue;
        }
        // Steering that arrived after a foreground tool batch, during
        // tool-turn compaction, or while a step checklist is active joins
        // framed; steering after an idle text-only response without active
        // steps joins unframed.
        let steering = config
            .get_steering_messages
            .as_ref()
            .map(|f| f())
            .unwrap_or_default();
        pending = hooks.frame_steering(
            steering,
            has_tool_calls && !turn_settled,
            false,
            &context.messages,
            config,
        );
        if !pending.is_empty() || (has_tool_calls && !turn_settled) {
            if can_drain_bg {
                pending.extend(drain_background_notifications(config));
            }
            continue;
        }

        // PostInvocation hooks (ThinkingOnlyGuard + background notifications).
        match hooks.post_invocation_check(&message, config, can_drain_bg) {
            HookDecision::Pass => {}
            HookDecision::Inject(injected) => {
                pending = injected;
                continue;
            }
            HookDecision::Fail(error) => {
                tx.send(AgentEvent::Error { error }).await.ok();
                break;
            }
        }

        // Stop hooks (IncompleteStepsGuard + custom stop hooks) run BEFORE
        // queued follow-ups so the current request finishes and closes its
        // checklist cleanly before the next queued request begins.
        match hooks.stop_check(
            &message,
            &context.messages,
            &context.tools,
            config,
            can_drain_bg,
            turn_settled,
        ) {
            HookDecision::Pass => {}
            HookDecision::Inject(injected) => {
                pending = injected;
                continue;
            }
            HookDecision::Fail(error) => {
                tx.send(AgentEvent::Error { error }).await.ok();
                break;
            }
        }

        if !cancel.is_cancelled() && !yield_before_request.is_cancelled() {
            match hooks.follow_up_check(config) {
                HookDecision::Pass => {}
                HookDecision::Inject(injected) => {
                    pending = injected;
                    continue;
                }
                HookDecision::Fail(error) => {
                    tx.send(AgentEvent::Error { error }).await.ok();
                    break;
                }
            }
        }

        if yield_before_request.is_cancelled() {
            break; // No further work: keep the selection without another answer.
        }
        let run_end_phase = match post_turn_compaction {
            PostTurnCompaction::Inline => CompactionCheckPhase::RunEnd,
            PostTurnCompaction::Background => CompactionCheckPhase::RunEndRecoveryOnly,
        };
        let should_retry = check_compaction(
            &mut compaction_controller,
            &mut context_tracker,
            &mut context.messages,
            &context.tools,
            CompactionCheckInput {
                assistant_message: &message,
                config,
                thinking_level: thinking_level(),
                request_shape: CompactionRequestShape {
                    system_prompt: &context.system_prompt,
                    tools: &tool_defs,
                    prompt_cache_key: context.prompt_cache_key.as_deref(),
                },
                phase: run_end_phase,
            },
            cancel.clone(),
            tx,
        )
        .await;
        if should_retry {
            // Keep the completed failed response in transcript events, but
            // retry from the compacted active context.
            new_messages.pop();
            continue;
        }
        // Messages may have arrived while run-end compaction was running.
        // Drain them before exiting so an admitted mid-run message is never
        // dropped at the tail of the loop.
        if !cancel.is_cancelled() && !yield_before_request.is_cancelled() {
            let late_steering = config
                .get_steering_messages
                .as_ref()
                .map(|f| f())
                .unwrap_or_default();
            if !late_steering.is_empty() {
                pending =
                    hooks.frame_steering(late_steering, false, false, &context.messages, config);
                continue;
            }
            let late_bg = drain_background_notifications(config);
            if !late_bg.is_empty() {
                pending = late_bg;
                continue;
            }
            if let HookDecision::Inject(late_follow_ups) = hooks.follow_up_check(config) {
                pending = late_follow_ups;
                continue;
            }
        }
        break;
    }

    requeue_if_any(config, &mut pending);

    compaction_controller
        .map(|controller| controller.state().clone())
        .or_else(|| config.initial_compaction_state.clone())
}

fn has_steered_user_message(messages: &[AgentMessage]) -> bool {
    messages.iter().any(|msg| {
        matches!(
            msg,
            AgentMessage::Llm(Message::User {
                provenance: Some(provenance),
                ..
            }) if provenance.is_mid_run_steer()
        )
    })
}

fn requeue_if_any(config: &AgentLoopConfig, messages: &mut Vec<AgentMessage>) {
    if messages.is_empty() {
        return;
    }
    let drained = std::mem::take(messages);
    if let Some(ref requeue) = config.requeue_unadmitted {
        requeue(drained);
    }
}

fn record_execution_turn(
    tracker: Option<&SharedExecutionTracker>,
    message: &Message,
    agent_msg: &AgentMessage,
) {
    if let Some(tracker) = tracker {
        let tokens = match message {
            Message::Assistant { usage, .. } => usage.context_tokens() as usize,
            _ => context::message_tokens(agent_msg),
        };
        tracker.lock().record_turn(tokens);
    }
}
