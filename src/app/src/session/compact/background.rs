//! Non-blocking post-run background pre-compaction coordinator.
//!
//! Decouples proactive dual-watermark compaction lifecycle from foreground run
//! execution: once `RunFinished` is emitted, eligible sessions summarize in the
//! background and commit atomically via `Session::write_compact`'s optimistic
//! `expected_seq` compare-and-swap.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use super::orchestrator::compact_session_with_status;
use super::orchestrator::CompactSessionStatus;
use super::orchestrator::CompactSettings;
use super::orchestrator::CompactSummarizer;
use super::orchestrator::ManualCompactRequest;
use crate::conf::LlmConfig;
use crate::session::Session;
use crate::types::CompactReason;

const SETTLE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct InFlightTask {
    cancel: CancellationToken,
    done: CancellationToken,
    above_blocking_threshold: bool,
}

/// Self-contained per-agent supervisor for out-of-band background compaction.
#[derive(Default)]
pub struct BackgroundCompactor {
    tasks: Mutex<HashMap<String, InFlightTask>>,
    attempted_seq: Mutex<HashMap<String, u64>>,
}

impl Drop for BackgroundCompactor {
    fn drop(&mut self) {
        self.cancel_all();
    }
}

pub struct BackgroundCompactJob {
    pub session_id: String,
    pub session: Arc<Session>,
    pub active_llm: LlmConfig,
    pub summarizer: CompactSummarizer,
    pub system_prompt_tokens: usize,
    pub auxiliary_snapshot: Option<String>,
    pub is_busy: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl BackgroundCompactor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel_all(&self) {
        for (_, task) in self.tasks.lock().drain() {
            task.cancel.cancel();
        }
    }

    pub fn cancel(&self, session_id: &str) {
        if let Some(task) = self.tasks.lock().get(session_id) {
            task.cancel.cancel();
        }
    }

    /// Wait for any active background compaction on `session_id` to finish.
    pub async fn wait(&self, session_id: &str) -> bool {
        let Some(task) = self.tasks.lock().get(session_id).cloned() else {
            return false;
        };
        task.done.cancelled().await;
        true
    }

    /// Settle before starting a new foreground run:
    /// - When already past the blocking watermark, await completion so the new
    ///   run reuses the in-flight summary instead of restarting from zero.
    /// - When only in the proactive background zone, cancel immediately so the
    ///   new run proceeds with zero latency and preserves its warm prompt cache.
    pub async fn settle_for_run(&self, session_id: &str) {
        let Some(task) = self.tasks.lock().get(session_id).cloned() else {
            return;
        };
        if task.above_blocking_threshold {
            let _ = tokio::time::timeout(SETTLE_TIMEOUT, task.done.cancelled()).await;
            if !task.done.is_cancelled() {
                task.cancel.cancel();
                let _ = tokio::time::timeout(Duration::from_secs(2), task.done.cancelled()).await;
            }
        } else {
            task.cancel.cancel();
            let _ = tokio::time::timeout(SETTLE_TIMEOUT, task.done.cancelled()).await;
        }
    }

    /// Cancel an active background compaction and wait for clean task exit.
    pub async fn cancel_and_wait(&self, session_id: &str) {
        let Some(task) = self.tasks.lock().get(session_id).cloned() else {
            return;
        };
        task.cancel.cancel();
        let _ = tokio::time::timeout(SETTLE_TIMEOUT, task.done.cancelled()).await;
    }

    /// Cancel an active background compaction and forget its sequence watermark
    /// (used when a session is cleared or deleted).
    pub async fn cancel_and_reset(&self, session_id: &str) {
        self.cancel_and_wait(session_id).await;
        self.attempted_seq.lock().remove(session_id);
    }

    /// Spawn a non-blocking pre-compaction check and execution for a settled run.
    pub fn spawn(self: &Arc<Self>, job: BackgroundCompactJob) {
        if (job.is_busy)() {
            return;
        }
        let ctx_cfg = evot_engine::context::ContextConfig::from_model(
            &job.active_llm.model_config,
            job.active_llm.thinking_level,
        );
        let compaction_cfg = evot_engine::context::CompactionConfig::from_context_config(&ctx_cfg);
        if compaction_cfg.context_window == 0 {
            return;
        }

        let cancel = CancellationToken::new();
        let done = CancellationToken::new();
        if let Some(previous) = self
            .tasks
            .lock()
            .insert(job.session_id.clone(), InFlightTask {
                cancel: cancel.clone(),
                done: done.clone(),
                above_blocking_threshold: false,
            })
        {
            previous.cancel.cancel();
        }

        let this = Arc::clone(self);
        tokio::spawn(async move {
            struct TaskCleanup {
                compactor: Arc<BackgroundCompactor>,
                session_id: String,
                done: CancellationToken,
            }
            impl Drop for TaskCleanup {
                fn drop(&mut self) {
                    self.done.cancel();
                    let mut tasks = self.compactor.tasks.lock();
                    if tasks
                        .get(&self.session_id)
                        .is_some_and(|entry| entry.done.is_cancelled())
                    {
                        tasks.remove(&self.session_id);
                    }
                }
            }
            let _cleanup = TaskCleanup {
                compactor: Arc::clone(&this),
                session_id: job.session_id.clone(),
                done,
            };

            let (engine_messages, previous_state, expected_seq) =
                job.session.context_snapshot().await;
            if cancel.is_cancelled() || (job.is_busy)() {
                return;
            }

            let current_model = evot_engine::context::ModelId {
                provider: job.active_llm.provider.clone(),
                model: job.active_llm.model.clone(),
            };
            let Some(trigger) = evot_engine::context::evaluate_background(
                &engine_messages,
                previous_state.as_ref(),
                &current_model,
                job.system_prompt_tokens,
                &compaction_cfg,
            ) else {
                return;
            };

            if let Some(entry) = this.tasks.lock().get_mut(&job.session_id) {
                if !entry.done.is_cancelled() {
                    entry.above_blocking_threshold = trigger.above_blocking_threshold;
                }
            }

            {
                let mut attempted = this.attempted_seq.lock();
                if attempted
                    .get(&job.session_id)
                    .is_some_and(|&seq| seq >= expected_seq)
                {
                    return;
                }
                attempted.insert(job.session_id.clone(), expected_seq);
            }

            if cancel.is_cancelled() || (job.is_busy)() {
                this.attempted_seq.lock().remove(&job.session_id);
                return;
            }

            let request = ManualCompactRequest {
                reason: CompactReason::Threshold,
                custom_instructions: None,
                summary_override: None,
                summarizer: Some(job.summarizer),
                settings: CompactSettings {
                    keep_recent_tokens: compaction_cfg
                        .retained_tail_budget(job.system_prompt_tokens),
                    context_window: compaction_cfg.context_window,
                },
                observer: None,
                auxiliary_snapshot: job.auxiliary_snapshot,
            };

            tracing::info!(
                stage = "compact",
                status = "background_started",
                session_id = %job.session_id,
                context_tokens = trigger.context_tokens,
                threshold = compaction_cfg.post_turn_trigger_threshold(),
                blocking_threshold = compaction_cfg.trigger_threshold(),
            );

            match compact_session_with_status(&job.session, request, cancel).await {
                Ok(outcome) => match outcome.status {
                    CompactSessionStatus::Compacted => {
                        let _ = job.session.save().await;
                        tracing::info!(
                            stage = "compact",
                            status = "background_completed",
                            session_id = %job.session_id,
                        );
                    }
                    CompactSessionStatus::Cancelled => {
                        this.attempted_seq.lock().remove(&job.session_id);
                    }
                    CompactSessionStatus::NothingToCompact => {}
                },
                Err(error) => {
                    tracing::debug!(
                        stage = "compact",
                        status = "background_skipped",
                        session_id = %job.session_id,
                        %error,
                    );
                }
            }
        });
    }
}
