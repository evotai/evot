//! Ordered, coalescing persistence of per-session snapshots.
//!
//! Every save replaces the whole file, so two saves of one session running at
//! once can land in either order, and an older snapshot that lands last
//! resurrects state that was already removed. Each session therefore has at
//! most one save in flight; snapshots submitted meanwhile replace each other
//! and only the newest is written next.

use std::collections::HashMap;
use std::sync::Arc;

use futures::future::BoxFuture;
use parking_lot::Mutex;

use crate::base::error::Result;

type SaveSnapshot<T> = dyn Fn(String, T) -> BoxFuture<'static, Result<()>> + Send + Sync;

pub struct SnapshotWriter<T> {
    label: &'static str,
    save: Box<SaveSnapshot<T>>,
    /// Sessions with a running save, each with the newest snapshot to write next.
    queued: Mutex<HashMap<String, Option<T>>>,
}

impl<T: Send + 'static> SnapshotWriter<T> {
    pub fn new(
        label: &'static str,
        save: impl Fn(String, T) -> BoxFuture<'static, Result<()>> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            label,
            save: Box::new(save),
            queued: Mutex::new(HashMap::new()),
        })
    }

    /// Queue `snapshot` as the session's newest state. Without a runtime to
    /// write on and no save already running, the snapshot is dropped.
    pub fn submit(self: &Arc<Self>, session_id: String, snapshot: T) {
        let mut queued = self.queued.lock();
        if let Some(next) = queued.get_mut(&session_id) {
            *next = Some(snapshot);
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        queued.insert(session_id.clone(), Some(snapshot));
        handle.spawn(Arc::clone(self).drain(session_id));
    }

    async fn drain(self: Arc<Self>, session_id: String) {
        while let Some(snapshot) = self.take_next(&session_id) {
            if let Err(error) = (self.save)(session_id.clone(), snapshot).await {
                tracing::warn!(session_id = %session_id, %error, "failed to persist {}", self.label);
            }
        }
    }

    /// Take the newest snapshot, or mark the session idle when none is left.
    fn take_next(&self, session_id: &str) -> Option<T> {
        let mut queued = self.queued.lock();
        let next = queued.get_mut(session_id).and_then(Option::take);
        if next.is_none() {
            queued.remove(session_id);
        }
        next
    }
}
