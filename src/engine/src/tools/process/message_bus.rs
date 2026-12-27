//! Unified session message bus for background task completions, watchdogs,
//! interactive input alerts, timer/cron firings, and idle nudges.
//!
//! Mirrors agy's unified Message Hub (`messages.Client`): every async producer
//! publishes messages tagged with its `sender_id` (`task-<step>`), and
//! conditional timers observe the same bus (including already-queued undelivered
//! messages) to cancel early without races or ad-hoc manager callbacks.

use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Deserialize;
use serde::Serialize;
use tokio::sync::broadcast;
use tokio::sync::Notify;

use super::notifications::append_before_closing_notification_tag;
use super::types::TimerCondition;

const SENDER_BROADCAST_CAPACITY: usize = 64;

/// When a queued message may enter model context.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum DeliveryPolicy {
    /// Eligible right before the next LLM call (including between tool batches).
    NextInvocation,
    /// Deferred until the active turn stops issuing tool calls.
    WhenIdle,
}

/// Relative ordering applied stably when draining a batch of messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum NotificationPriority {
    /// Explicit scheduled timer / cron wakeups (agy `MESSAGE_PRIORITY_HIGH`).
    High,
    /// Non-zero / timed-out background command failures.
    Failure,
    /// Normal background task & subagent completions.
    Normal,
    /// Passive idle nudges.
    Advisory,
}

impl NotificationPriority {
    fn to_persisted_code(self) -> u8 {
        match self {
            Self::Failure => 0,
            Self::Normal => 1,
            Self::Advisory => 2,
            Self::High => 3,
        }
    }

    fn from_persisted_code(code: u8) -> Self {
        match code {
            0 => Self::Failure,
            2 => Self::Advisory,
            3 => Self::High,
            _ => Self::Normal,
        }
    }
}

/// Serializable snapshot of an undelivered bus message so queued async
/// notifications survive process restarts without losing context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistedMessage {
    pub sender_id: String,
    pub text: String,
    pub wakes_agent: bool,
    #[serde(default = "default_mid_turn")]
    pub mid_turn_eligible: bool,
    #[serde(default)]
    pub priority: u8,
    #[serde(default)]
    pub marks_sender_claimed: bool,
    #[serde(default)]
    pub triggers_early_cancel: bool,
}

fn default_mid_turn() -> bool {
    true
}

/// Callback invoked whenever the undelivered message queue changes.
/// Calls are serialized, so it must return quickly and not touch the queue.
pub type MessagePersister = Arc<dyn Fn(Vec<PersistedMessage>) + Send + Sync>;

pub(super) struct BusMessage {
    pub(super) seq: u64,
    pub(super) sender_id: String,
    pub(super) text: String,
    pub(super) wakes_agent: bool,
    pub(super) delivery: DeliveryPolicy,
    pub(super) priority: NotificationPriority,
    pub(super) leased: bool,
    /// True for terminal completion notices; advisory/still-running/prompt/cron
    /// notices leave `notification_claimed` untouched so final completion is
    /// still delivered when the task exits.
    pub(super) marks_sender_claimed: bool,
    /// True when this message represents a task/sender update that satisfies a
    /// timer's `cancel_on` condition (e.g. a background shell finishing).
    pub(super) triggers_early_cancel: bool,
}

pub(super) struct PublishMessage {
    pub(super) sender_id: String,
    pub(super) text: String,
    pub(super) wakes_agent: bool,
    pub(super) delivery: DeliveryPolicy,
    pub(super) priority: NotificationPriority,
    pub(super) marks_sender_claimed: bool,
    pub(super) triggers_early_cancel: bool,
}

pub(super) type OnClaimedFn = Arc<dyn Fn(&[String]) + Send + Sync>;

pub(super) struct SessionMessageBus {
    next_seq: AtomicU64,
    mid_turn_wake_seq: AtomicU64,
    wake_notify: Arc<Notify>,
    messages: Mutex<Vec<BusMessage>>,
    persister: Mutex<Option<MessagePersister>>,
    sender_tx: broadcast::Sender<String>,
    closed: AtomicBool,
}

impl SessionMessageBus {
    pub(super) fn new() -> Arc<Self> {
        let (sender_tx, _) = broadcast::channel(SENDER_BROADCAST_CAPACITY);
        Arc::new(Self {
            next_seq: AtomicU64::new(1),
            mid_turn_wake_seq: AtomicU64::new(0),
            wake_notify: Arc::new(Notify::new()),
            messages: Mutex::new(Vec::new()),
            persister: Mutex::new(None),
            sender_tx,
            closed: AtomicBool::new(false),
        })
    }

    pub(super) fn set_persister(&self, persister: MessagePersister) {
        *self.persister.lock() = Some(persister);
        self.sync_persisted();
    }

    pub(super) fn snapshot_persisted(&self) -> Vec<PersistedMessage> {
        self.messages
            .lock()
            .iter()
            .map(|msg| PersistedMessage {
                sender_id: msg.sender_id.clone(),
                text: msg.text.clone(),
                wakes_agent: msg.wakes_agent,
                mid_turn_eligible: msg.delivery == DeliveryPolicy::NextInvocation,
                priority: msg.priority.to_persisted_code(),
                marks_sender_claimed: msg.marks_sender_claimed,
                triggers_early_cancel: msg.triggers_early_cancel,
            })
            .collect()
    }

    pub(super) fn restore(&self, items: Vec<PersistedMessage>) -> usize {
        if items.is_empty() {
            return 0;
        }
        let mut restored = 0usize;
        let mut wake_mid_turn = false;
        {
            let mut guard = self.messages.lock();
            for item in items {
                if item.text.trim().is_empty() {
                    continue;
                }
                let seq = self.next_seq.fetch_add(1, Ordering::AcqRel);
                let delivery = if item.mid_turn_eligible {
                    DeliveryPolicy::NextInvocation
                } else {
                    DeliveryPolicy::WhenIdle
                };
                let priority = NotificationPriority::from_persisted_code(item.priority);
                if item.wakes_agent && delivery == DeliveryPolicy::NextInvocation {
                    wake_mid_turn = true;
                }
                guard.push(BusMessage {
                    seq,
                    sender_id: item.sender_id,
                    text: item.text,
                    wakes_agent: item.wakes_agent,
                    delivery,
                    priority,
                    leased: false,
                    marks_sender_claimed: item.marks_sender_claimed,
                    triggers_early_cancel: item.triggers_early_cancel,
                });
                restored += 1;
            }
        }
        if restored > 0 {
            self.signal_wake(wake_mid_turn);
        }
        restored
    }

    /// Hand the current queue to the persister. The persister lock is held from
    /// snapshot to hand-off so concurrent changes are saved in the order they
    /// happened; an older snapshot must never be the last one handed over.
    fn sync_persisted(&self) {
        if let Some(persister) = self.persister.lock().as_ref() {
            persister(self.snapshot_persisted());
        }
    }

    pub(super) fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.wake_notify.notify_waiters();
    }

    pub(super) fn wake_notify(&self) -> Arc<Notify> {
        Arc::clone(&self.wake_notify)
    }

    pub(super) fn notify_waiters(&self) {
        self.wake_notify.notify_waiters();
    }

    pub(super) fn mid_turn_wake_seq(&self) -> u64 {
        self.mid_turn_wake_seq.load(Ordering::Acquire)
    }

    /// Subscribe to real-time `sender_id` events (for conditional timers).
    pub(super) fn subscribe_senders(&self) -> broadcast::Receiver<String> {
        self.sender_tx.subscribe()
    }

    /// Publish a message onto the bus and wake interested waiters/timers.
    pub(super) fn publish(&self, msg: PublishMessage) -> u64 {
        let seq = self.next_seq.fetch_add(1, Ordering::AcqRel);
        let mid_turn = msg.wakes_agent && msg.delivery == DeliveryPolicy::NextInvocation;
        let cancel_sender = msg.triggers_early_cancel.then(|| msg.sender_id.clone());
        {
            let mut guard = self.messages.lock();
            guard.push(BusMessage {
                seq,
                sender_id: msg.sender_id,
                text: msg.text,
                wakes_agent: msg.wakes_agent,
                delivery: msg.delivery,
                priority: msg.priority,
                leased: false,
                marks_sender_claimed: msg.marks_sender_claimed,
                triggers_early_cancel: msg.triggers_early_cancel,
            });
        }
        if let Some(sender_id) = cancel_sender {
            let _ = self.sender_tx.send(sender_id);
        }
        self.sync_persisted();
        self.signal_wake(mid_turn);
        seq
    }

    /// Publish a message only if no unleased message with `sender_id` is
    /// already queued (used for deduplicating advisory idle nudges).
    pub(super) fn publish_if_absent(&self, msg: PublishMessage) -> bool {
        let mid_turn = msg.wakes_agent && msg.delivery == DeliveryPolicy::NextInvocation;
        let cancel_sender = msg.triggers_early_cancel.then(|| msg.sender_id.clone());
        {
            let mut guard = self.messages.lock();
            if guard
                .iter()
                .any(|existing| existing.sender_id == msg.sender_id)
            {
                return false;
            }
            let seq = self.next_seq.fetch_add(1, Ordering::AcqRel);
            guard.push(BusMessage {
                seq,
                sender_id: msg.sender_id,
                text: msg.text,
                wakes_agent: msg.wakes_agent,
                delivery: msg.delivery,
                priority: msg.priority,
                leased: false,
                marks_sender_claimed: msg.marks_sender_claimed,
                triggers_early_cancel: msg.triggers_early_cancel,
            });
        }
        if let Some(sender_id) = cancel_sender {
            let _ = self.sender_tx.send(sender_id);
        }
        self.sync_persisted();
        self.signal_wake(mid_turn);
        true
    }

    /// Notify timer subscribers that a sender finished even if no completion
    /// notice was queued (e.g. already claimed).
    pub(super) fn broadcast_sender_event(&self, sender_id: String) {
        let _ = self.sender_tx.send(sender_id);
    }

    /// Check if an undelivered message already on the bus satisfies `condition`
    /// (agy's `pendingCancellation` anti-race check when arming a timer).
    pub(super) fn pending_cancellation_sender(&self, condition: &TimerCondition) -> Option<String> {
        if matches!(condition, TimerCondition::Never) {
            return None;
        }
        self.messages.lock().iter().find_map(|msg| {
            (msg.triggers_early_cancel && condition.matches_sender(&msg.sender_id))
                .then(|| msg.sender_id.clone())
        })
    }

    pub(super) fn retain<F: FnMut(&BusMessage) -> bool>(&self, f: F) {
        self.messages.lock().retain(f);
        self.sync_persisted();
    }

    pub(super) fn remove_sender(&self, sender_id: &str) {
        self.messages
            .lock()
            .retain(|msg| msg.sender_id != sender_id);
        self.sync_persisted();
    }

    pub(super) fn has_other_mid_turn_wake(&self, excluded_sender_id: &str) -> bool {
        self.messages.lock().iter().any(|msg| {
            !msg.leased
                && msg.wakes_agent
                && msg.delivery == DeliveryPolicy::NextInvocation
                && msg.sender_id != excluded_sender_id
        })
    }

    pub(super) fn pending_count(&self) -> usize {
        self.messages
            .lock()
            .iter()
            .filter(|msg| !msg.leased)
            .count()
    }

    pub(super) fn pending_wake_count(&self) -> usize {
        self.messages
            .lock()
            .iter()
            .filter(|msg| !msg.leased && msg.wakes_agent)
            .count()
    }

    pub(super) fn lease(
        self: &Arc<Self>,
        mid_turn_only: bool,
        remaining_tasks_block: Option<String>,
        on_claimed: OnClaimedFn,
    ) -> (Vec<String>, NotificationLease) {
        let mut leased_items: Vec<(NotificationPriority, u64, String)> = {
            let mut guard = self.messages.lock();
            let mut picked = Vec::new();
            for msg in guard.iter_mut() {
                if msg.leased {
                    continue;
                }
                if mid_turn_only && msg.delivery != DeliveryPolicy::NextInvocation {
                    continue;
                }
                msg.leased = true;
                picked.push((msg.priority, msg.seq, msg.text.clone()));
            }
            picked
        };
        leased_items.sort_by_key(|(priority, _, _)| *priority);
        let mut seqs = Vec::with_capacity(leased_items.len());
        let mut texts = Vec::with_capacity(leased_items.len());
        for (_, seq, text) in leased_items {
            seqs.push(seq);
            texts.push(text);
        }
        if let (Some(last), Some(block)) = (texts.last_mut(), remaining_tasks_block) {
            append_before_closing_notification_tag(last, &block);
        }
        (texts, NotificationLease {
            bus: Arc::clone(self),
            seqs,
            on_claimed,
        })
    }

    /// Wait until at least one agent-waking message is queued, coalescing burst
    /// completions that arrive within `coalesce` (capped at 3x `coalesce`).
    pub(super) async fn wait_for_wake(&self, coalesce: Duration, timeout: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.wake_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.closed.load(Ordering::Acquire) {
                return false;
            }
            if self.pending_wake_count() > 0 {
                if !coalesce.is_zero() {
                    let max_deadline =
                        (tokio::time::Instant::now() + coalesce.saturating_mul(3)).min(deadline);
                    loop {
                        let more = self.wake_notify.notified();
                        tokio::pin!(more);
                        more.as_mut().enable();
                        if self.closed.load(Ordering::Acquire)
                            || self.pending_wake_count() == 0
                            || tokio::time::Instant::now() >= max_deadline
                        {
                            break;
                        }
                        let window = (tokio::time::Instant::now() + coalesce).min(max_deadline);
                        if tokio::time::timeout_at(window, more).await.is_err() {
                            break;
                        }
                    }
                }
                return !self.closed.load(Ordering::Acquire) && self.pending_wake_count() > 0;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return false;
            }
        }
    }

    fn signal_wake(&self, mid_turn_wake: bool) {
        if mid_turn_wake {
            self.mid_turn_wake_seq.fetch_add(1, Ordering::AcqRel);
        }
        self.wake_notify.notify_waiters();
    }
}

/// RAII lease guarding queued background messages between turn assembly and
/// durable transcript persistence. Call [`NotificationLease::ack`] once
/// persisted; dropping an un-acked lease returns messages to the bus.
pub struct NotificationLease {
    bus: Arc<SessionMessageBus>,
    seqs: Vec<u64>,
    on_claimed: OnClaimedFn,
}

impl NotificationLease {
    pub fn is_empty(&self) -> bool {
        self.seqs.is_empty()
    }

    pub fn ack(mut self) {
        if self.seqs.is_empty() {
            return;
        }
        let seqs = std::mem::take(&mut self.seqs);
        let claimed = {
            let mut guard = self.bus.messages.lock();
            let mut acked = Vec::new();
            let mut remaining = Vec::with_capacity(guard.len());
            for msg in guard.drain(..) {
                if seqs.contains(&msg.seq) {
                    if msg.marks_sender_claimed {
                        acked.push(msg.sender_id);
                    }
                } else {
                    remaining.push(msg);
                }
            }
            *guard = remaining;
            acked
        };
        self.bus.sync_persisted();
        if !claimed.is_empty() {
            (self.on_claimed)(&claimed);
        }
    }
}

impl Drop for NotificationLease {
    fn drop(&mut self) {
        if self.seqs.is_empty() {
            return;
        }
        let mut released_any = false;
        let mut mid_turn_wake = false;
        {
            let mut guard = self.bus.messages.lock();
            for msg in guard.iter_mut() {
                if self.seqs.contains(&msg.seq) && msg.leased {
                    msg.leased = false;
                    released_any = true;
                    if msg.wakes_agent && msg.delivery == DeliveryPolicy::NextInvocation {
                        mid_turn_wake = true;
                    }
                }
            }
        }
        if released_any {
            self.bus.signal_wake(mid_turn_wake);
        }
    }
}
