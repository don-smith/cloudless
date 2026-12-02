//! Blob calls snapshot authority under the runtime lock, then move all file
//! work onto owned blocking tasks. No file hash or read holds RuntimeState.
use super::*;
use crate::synchronization::{ContentKey, blobs::BlobStore};
use crate::{BlobDescriptor, BlobError, BlobStatus};
use std::fs::File;

/// Coalescible scope invalidations. Requery bounded status on open/reconnect;
/// notifications carry no retention authority and no content descriptors.
pub struct BlobStatusSubscription {
    changes: tokio::sync::watch::Receiver<crate::synchronization::record_subscription::HeadState>,
}
impl BlobStatusSubscription {
    pub async fn changed(&mut self) -> Result<(), BlobError> {
        self.changes.changed().await.map_err(|_| BlobError::Closed)
    }
}
fn context(
    state: &Mutex<RuntimeState>,
    local: PublicIdentity,
    workspace: WorkspaceId,
    package: &str,
) -> Result<([u8; 32], Option<ContentKey>), BlobError> {
    if package.is_empty()
        || package.len() > u16::MAX as usize
        || !package.is_ascii()
        || crate::synchronization::is_reserved_record_scope(package)
    {
        return Err(BlobError::InvalidInput);
    }
    let state = state.lock().map_err(|_| BlobError::Closed)?;
    if state.poisoned {
        return Err(BlobError::Closed);
    }
    let projection = state
        .memberships
        .get(&workspace)
        .ok_or(BlobError::NotAuthorized)?;
    if !projection.contains_member(local) {
        return Err(BlobError::NotAuthorized);
    }
    let scope = crate::synchronization::scope_digest(package, workspace);
    if crate::synchronization::quarantine::is_scope_quarantined(&state.connection, scope)
        .map_err(|_| BlobError::Storage)?
    {
        return Err(BlobError::NotAuthorized);
    }
    state
        .connection
        .execute(
            "INSERT OR IGNORE INTO blob_scopes(scope,workspace_id,package) VALUES(?1,?2,?3)",
            rusqlite::params![scope.as_slice(), workspace.as_bytes().as_slice(), package],
        )
        .map_err(|_| BlobError::Storage)?;
    let key = state
        .connection
        .query_row(
            "SELECT content_key FROM sync_scopes WHERE scope_id=?1",
            [scope.as_slice()],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .optional()
        .map_err(|_| BlobError::Storage)?
        .map(ContentKey::from_column)
        .transpose()
        .map_err(|_| BlobError::Integrity)?;
    Ok((scope, key))
}
impl CoreRuntime {
    /// Subscribes without making a scope key or requesting content.
    pub fn subscribe_blob_status(
        &self,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<BlobStatusSubscription, BlobError> {
        let (scope, _) = context(&self.state, self.public_identity, workspace, package)?;
        let state = self.state.lock().map_err(|_| BlobError::Closed)?;
        let head = crate::synchronization::record_subscription::scope_head(&state, scope);
        Ok(BlobStatusSubscription {
            changes: head.subscribe(),
        })
    }

    /// Imports an already safely opened regular file into one scoped owner.
    /// This never creates a Content Key; initialize the existing record scope first.
    pub async fn put_blob(
        &self,
        workspace: WorkspaceId,
        package: &str,
        owner: &str,
        source: File,
        sha256: [u8; 32],
        size: u64,
    ) -> Result<BlobDescriptor, BlobError> {
        let state = Arc::clone(&self.state);
        let local = self.public_identity;
        let store = Arc::clone(&self.blobs);
        let package = package.to_owned();
        let owner = owner.to_owned();
        let lease = store.begin_work()?;
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            let (scope, key) = context(&state, local, workspace, &package)?;
            store.put(
                key.ok_or(BlobError::WaitingForKey)?,
                scope,
                owner,
                source,
                sha256,
                size,
            )
        })
        .await
        .map_err(|_| BlobError::Closed)?
    }
    /// Atomically replaces only this owner's descriptors and durable fetch intent.
    /// Empty sets release the owner. Other owners and read leases are unaffected.
    pub async fn retain_blobs(
        &self,
        workspace: WorkspaceId,
        package: &str,
        owner: &str,
        blobs: Vec<BlobDescriptor>,
        fetch: bool,
    ) -> Result<(), BlobError> {
        let state = Arc::clone(&self.state);
        let local = self.public_identity;
        let store = Arc::clone(&self.blobs);
        let package = package.to_owned();
        let owner = owner.to_owned();
        let lease = store.begin_work()?;
        let result = tokio::task::spawn_blocking(move || {
            let _lease = lease;
            let (scope, _) = context(&state, local, workspace, &package)?;
            store.retain(scope, &owner, &blobs, fetch)
        })
        .await
        .map_err(|_| BlobError::Closed)?;
        if result.is_ok() {
            self.sync_worker.wake();
        }
        result
    }
    /// Prefers explicit foreground work for an already retained scoped owner.
    /// This cannot create ownership; passive reads/status never call it.
    pub async fn prefer_blob_fetch(
        &self,
        workspace: WorkspaceId,
        package: &str,
        owner: &str,
    ) -> Result<(), BlobError> {
        let owner = owner.to_owned();
        let result = self
            .blob_call(workspace, package, move |store, scope, _| {
                store.foreground(scope, &owner)
            })
            .await;
        if result == Ok(true) {
            self.sync_worker.wake();
        }
        result.map(|_| ())
    }
    /// Releases one owner, retaining all other desired sets.
    pub async fn release_blobs(
        &self,
        workspace: WorkspaceId,
        package: &str,
        owner: &str,
    ) -> Result<(), BlobError> {
        self.retain_blobs(workspace, package, owner, Vec::new(), false)
            .await
    }
    /// Authenticates complete bytes before copying a range of at most 512 KiB.
    pub async fn read_blob(
        &self,
        workspace: WorkspaceId,
        package: &str,
        blob: BlobDescriptor,
        offset: u64,
        max_bytes: usize,
    ) -> Result<Vec<u8>, BlobError> {
        self.blob_call(workspace, package, move |store, scope, key| {
            let key = key.ok_or(BlobError::WaitingForKey)?;
            store.read(&key, scope, blob, offset, max_bytes)
        })
        .await
    }
    /// Queries at most 256 descriptors without creating demand or key authority.
    pub async fn blob_status(
        &self,
        workspace: WorkspaceId,
        package: &str,
        blobs: Vec<BlobDescriptor>,
    ) -> Result<Vec<BlobStatus>, BlobError> {
        self.blob_call(workspace, package, move |store, scope, key| {
            store.status(key.as_ref(), scope, &blobs)
        })
        .await
    }
    async fn blob_call<T: Send + 'static>(
        &self,
        workspace: WorkspaceId,
        package: &str,
        f: impl FnOnce(&BlobStore, [u8; 32], Option<ContentKey>) -> Result<T, BlobError>
        + Send
        + 'static,
    ) -> Result<T, BlobError> {
        let state = Arc::clone(&self.state);
        let local = self.public_identity;
        let store = Arc::clone(&self.blobs);
        let package = package.to_owned();
        let lease = store.begin_work()?;
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            let (scope, key) = context(&state, local, workspace, &package)?;
            f(&store, scope, key)
        })
        .await
        .map_err(|_| BlobError::Closed)?
    }
}
