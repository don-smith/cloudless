//! Open/delete admission owns its work even if the request waiter is cancelled.
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex, Weak};
use teamarness_package_sdk::BackendError;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

#[derive(Default)]
pub(crate) struct DraftViews {
    pub(crate) opening: AsyncMutex<()>,
    gates: Mutex<BTreeMap<String, Weak<AsyncMutex<()>>>>,
    handles: Mutex<VecDeque<Handle>>,
}
struct Handle {
    id: String,
    incarnation: String,
    revision: u64,
    token: String,
}
impl DraftViews {
    pub(crate) async fn admit(&self, id: &str) -> OwnedMutexGuard<()> {
        let gate = {
            let mut gates = self.gates.lock().unwrap();
            gates.retain(|_, gate| gate.strong_count() > 0);
            if let Some(gate) = gates.get(id).and_then(Weak::upgrade) {
                gate
            } else {
                let gate = Arc::new(AsyncMutex::new(()));
                gates.insert(id.to_owned(), Arc::downgrade(&gate));
                gate
            }
        };
        gate.lock_owned().await
    }
    pub(crate) fn remember(&self, id: String, incarnation: String, revision: u64, token: String) {
        let mut handles = self.handles.lock().unwrap();
        handles.push_back(Handle {
            id,
            incarnation,
            revision,
            token,
        });
    }
    pub(crate) async fn make_room(
        &self,
        views: &teamarness_package_sdk::capabilities::content_views::ContentViews,
    ) -> Result<(), BackendError> {
        let oldest = {
            let handles = self.handles.lock().unwrap();
            if handles.len() >= 32 {
                handles.front().map(|h| h.token.clone())
            } else {
                None
            }
        };
        if let Some(token) = oldest {
            views.close(&token).await?;
            self.handles.lock().unwrap().retain(|h| h.token != token);
        }
        Ok(())
    }
    /// Closes only the views of one exact revision.
    pub(crate) async fn close_revision(
        &self,
        id: &str,
        incarnation: &str,
        revision: u64,
        views: &teamarness_package_sdk::capabilities::content_views::ContentViews,
    ) -> Result<(), BackendError> {
        let tokens: Vec<_> = self
            .handles
            .lock()
            .unwrap()
            .iter()
            .filter(|h| h.id == id && h.incarnation == incarnation && h.revision == revision)
            .map(|h| h.token.clone())
            .collect();
        for token in tokens {
            views.close(&token).await?;
            self.handles.lock().unwrap().retain(|h| h.token != token);
        }
        Ok(())
    }
    pub(crate) async fn close(
        &self,
        id: &str,
        views: &teamarness_package_sdk::capabilities::content_views::ContentViews,
    ) -> Result<(), BackendError> {
        let tokens: Vec<_> = self
            .handles
            .lock()
            .unwrap()
            .iter()
            .filter(|h| h.id == id)
            .map(|h| (h.incarnation.clone(), h.revision, h.token.clone()))
            .collect();
        for (_, _, token) in tokens {
            // false confirms the token has already ended, including Host eviction.
            views.close(&token).await?;
            self.handles.lock().unwrap().retain(|h| h.token != token);
        }
        Ok(())
    }
}
