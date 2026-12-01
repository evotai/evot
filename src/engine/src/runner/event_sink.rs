//! Event delivery port. Durable/lifecycle events await bounded capacity;
//! synchronous progress callbacks are best-effort and never block tools.
//! A closed receiver cancels the run: nobody is left to persist its events.
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::event::AgentEvent;

/// Buffered events between the loop and its consumer.
pub(crate) const EVENT_CAPACITY: usize = 64;

#[derive(Clone)]
pub(crate) struct EventSink {
    tx: mpsc::Sender<AgentEvent>,
    cancel: CancellationToken,
}

impl EventSink {
    pub(crate) fn new(tx: mpsc::Sender<AgentEvent>, cancel: CancellationToken) -> Self {
        Self { tx, cancel }
    }

    pub(crate) fn bounded(cancel: CancellationToken) -> (Self, mpsc::Receiver<AgentEvent>) {
        let (tx, rx) = mpsc::channel(EVENT_CAPACITY);
        (Self::new(tx, cancel), rx)
    }

    pub(crate) async fn send(&self, event: AgentEvent) -> Result<(), ()> {
        if self.tx.send(event).await.is_err() {
            self.cancel.cancel();
            return Err(());
        }
        Ok(())
    }

    pub(crate) fn progress(&self, event: AgentEvent) {
        // Full: skip a transient progress update. Tool result, message
        // completion, and compaction snapshots use send(), never here.
        if matches!(
            self.tx.try_send(event),
            Err(mpsc::error::TrySendError::Closed(_))
        ) {
            self.cancel.cancel();
        }
    }
}
