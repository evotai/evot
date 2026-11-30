//! Provider delivery port. Built-in streaming decoders await capacity instead
//! of running ahead of the runner.
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::provider::traits::StreamEvent;

#[derive(Clone)]
pub struct StreamSink {
    tx: mpsc::Sender<StreamEvent>,
    cancel: CancellationToken,
}

impl StreamSink {
    pub fn new(tx: mpsc::Sender<StreamEvent>, cancel: CancellationToken) -> Self {
        Self { tx, cancel }
    }

    /// Wait for capacity. Fails once the request is cancelled; a closed
    /// receiver cancels the request so the decoder stops reading.
    pub async fn send(&self, event: StreamEvent) -> Result<(), ()> {
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(()),
            result = self.tx.send(event) => {
                if result.is_err() { self.cancel.cancel(); }
                result.map_err(|_| ())
            }
        }
    }
}
