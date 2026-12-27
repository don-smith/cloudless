//! Blob calls snapshot authority under the runtime lock, then move file work
//! onto owned blocking tasks. Only short metadata commits are fenced in Core.
use super::*;
use crate::synchronization::{
    ContentKey,
    blobs::{BlobAdmission, BlobScope, BlobStore},
    person_scope::{self, LocalPersonAuthority},
    record_scope::RecordScope,
};
use crate::{BlobDescriptor, BlobError, BlobStatus, PersonScopeId};
use std::fs::File;

/// Coalescible scope invalidations. Requery bounded status on open/reconnect;
/// notifications carry no retention authority and no content descriptors.
pub struct BlobStatusSubscription {
    changes: tokio::sync::watch::Receiver<crate::synchronization::record_subscription::HeadState>,
    revoked: Option<tokio::sync::watch::Receiver<u64>>,
}
impl BlobStatusSubscription {
    /// Independently observes removal while the Host cannot deliver changes.
    #[doc(hidden)]
    pub fn person_removal(&self) -> Option<impl std::future::Future<Output = ()> + use<>> {
        self.revoked.clone().map(|revoked| {
            crate::synchronization::peer_sessions::person_workspace_cancelled(Some(revoked))
        })
    }

    pub async fn changed(&mut self) -> Result<(), BlobError> {
        use crate::synchronization::peer_sessions::person_workspace_cancelled;
        if let Some(revoked) = &mut self.revoked {
            tokio::select! {
                biased;
                () = person_workspace_cancelled(Some(revoked.clone())) => Err(BlobError::NotAuthorized),
                result = self.changes.changed() => result.map_err(|_| BlobError::Closed),
            }
        } else {
            self.changes.changed().await.map_err(|_| BlobError::Closed)
        }
    }
}

fn context(
    state: &RuntimeState,
    local: PublicIdentity,
    selection: &BlobScope,
) -> Result<(RecordScope, Option<ContentKey>), BlobError> {
    let workspace = selection.workspace;
    let package = &selection.package;
    if package.is_empty()
        || package.len() > u16::MAX as usize
        || !package.is_ascii()
        || crate::synchronization::is_reserved_record_scope(package)
    {
        return Err(BlobError::InvalidInput);
    }
    if state.poisoned {
        return Err(BlobError::Closed);
    }
    let projection = state.memberships.get(&workspace);
    if let Some(id) = selection.person {
        person_scope::validate_package(package).map_err(|_| BlobError::InvalidInput)?;
        let authority = LocalPersonAuthority::resolve(projection, workspace, local)
            .map_err(|_| BlobError::NotAuthorized)?;
        let scope = person_scope::resolve_local_scope(&state.connection, authority, package, id)
            .map_err(|_| BlobError::NotAuthorized)?;
        let key = super::blob_transfer::accepted_person_blob_key(state, &scope)?;
        return Ok((scope, key));
    }
    if !projection.is_some_and(|p| p.contains_member(local)) {
        return Err(BlobError::NotAuthorized);
    }
    let scope = RecordScope::workspace(package, workspace);
    let digest = scope.digest();
    if crate::synchronization::quarantine::is_scope_quarantined(&state.connection, digest)
        .map_err(crate::diag::fault!(BlobError::Storage))?
    {
        return Err(BlobError::NotAuthorized);
    }
    let key = state
        .connection
        .query_row(
            "SELECT content_key FROM sync_scopes WHERE scope_id=?1",
            [digest.as_slice()],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .optional()
        .map_err(crate::diag::fault!(BlobError::Storage))?
        .map(ContentKey::from_column)
        .transpose()
        .map_err(crate::diag::fault!(BlobError::Integrity))?;
    Ok((scope, key))
}

fn register_scope(state: &RuntimeState, scope: &RecordScope) -> Result<(), BlobError> {
    state.connection.execute(
        "INSERT OR IGNORE INTO blob_scopes(scope,workspace_id,package,person_scope_id) VALUES(?1,?2,?3,?4)",
        rusqlite::params![scope.digest().as_slice(), scope.workspace.as_bytes().as_slice(), scope.package, scope.person_id_bytes()],
    ).map_err(crate::diag::fault!(BlobError::Storage))?;
    Ok(())
}

impl CoreRuntime {
    /// Subscribes without making a scope key or requesting content.
    pub fn subscribe_blob_status(
        &self,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<BlobStatusSubscription, BlobError> {
        self.subscribe_scoped_blob_status(BlobScope::new(workspace, package, None))
    }

    /// Observes only the selected Person scope. No key or demand is created.
    pub fn subscribe_person_blob_status(
        &self,
        workspace: WorkspaceId,
        package: &str,
        person: PersonScopeId,
    ) -> Result<BlobStatusSubscription, BlobError> {
        self.subscribe_scoped_blob_status(BlobScope::new(workspace, package, Some(person)))
    }

    fn subscribe_scoped_blob_status(
        &self,
        selection: BlobScope,
    ) -> Result<BlobStatusSubscription, BlobError> {
        let state = self
            .state
            .lock()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        let (scope, _) = context(&state, self.public_identity, &selection)?;
        register_scope(&state, &scope)?;
        let head = crate::synchronization::record_subscription::scope_head(&state, scope.digest());
        Ok(BlobStatusSubscription {
            changes: head.subscribe(),
            revoked: scope.person.map(|_| {
                state
                    .peer_sessions
                    .subscribe_person_workspace(scope.workspace)
            }),
        })
    }

    /// Imports an already safely opened regular file using an existing Workspace key.
    pub async fn put_blob(
        &self,
        workspace: WorkspaceId,
        package: &str,
        owner: &str,
        source: File,
        sha256: [u8; 32],
        size: u64,
    ) -> Result<BlobDescriptor, BlobError> {
        self.put_scoped_blob(
            BlobScope::new(workspace, package, None),
            owner,
            source,
            sha256,
            size,
        )
        .await
    }

    /// Imports into an existing Person scope; never mints a scope or key.
    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors Workspace blob import with one explicit scope selector"
    )]
    pub async fn put_person_blob(
        &self,
        workspace: WorkspaceId,
        package: &str,
        person: PersonScopeId,
        owner: &str,
        source: File,
        sha256: [u8; 32],
        size: u64,
    ) -> Result<BlobDescriptor, BlobError> {
        self.put_scoped_blob(
            BlobScope::new(workspace, package, Some(person)),
            owner,
            source,
            sha256,
            size,
        )
        .await
    }

    async fn put_scoped_blob(
        &self,
        selection: BlobScope,
        owner: &str,
        source: File,
        sha256: [u8; 32],
        size: u64,
    ) -> Result<BlobDescriptor, BlobError> {
        let owner = owner.to_owned();
        self.blob_call(selection, move |store, scope, key, admit| {
            store.put(
                key.ok_or(BlobError::WaitingForKey)?,
                scope,
                owner,
                source,
                sha256,
                size,
                admit,
            )
        })
        .await
    }

    /// Atomically replaces only this owner's descriptors and durable fetch intent.
    pub async fn retain_blobs(
        &self,
        workspace: WorkspaceId,
        package: &str,
        owner: &str,
        blobs: Vec<BlobDescriptor>,
        fetch: bool,
    ) -> Result<(), BlobError> {
        self.retain_scoped_blobs(
            BlobScope::new(workspace, package, None),
            owner,
            blobs,
            fetch,
        )
        .await
    }

    /// Replaces one Person scope owner's desired set without creating a scope or key.
    pub async fn retain_person_blobs(
        &self,
        workspace: WorkspaceId,
        package: &str,
        person: PersonScopeId,
        owner: &str,
        blobs: Vec<BlobDescriptor>,
        fetch: bool,
    ) -> Result<(), BlobError> {
        self.retain_scoped_blobs(
            BlobScope::new(workspace, package, Some(person)),
            owner,
            blobs,
            fetch,
        )
        .await
    }

    async fn retain_scoped_blobs(
        &self,
        selection: BlobScope,
        owner: &str,
        blobs: Vec<BlobDescriptor>,
        fetch: bool,
    ) -> Result<(), BlobError> {
        let owner = owner.to_owned();
        let result = self
            .blob_call(selection, move |store, scope, _, admit| {
                store.retain(scope, &owner, &blobs, fetch, admit)
            })
            .await;
        if result.is_ok() {
            self.sync_worker.wake();
        }
        result
    }

    /// Prefers explicit foreground work for an already retained Workspace scope owner.
    pub async fn prefer_blob_fetch(
        &self,
        workspace: WorkspaceId,
        package: &str,
        owner: &str,
    ) -> Result<(), BlobError> {
        self.prefer_scoped_blob_fetch(BlobScope::new(workspace, package, None), owner)
            .await
    }

    /// Prefers explicit foreground work for an already retained Person scope owner.
    pub async fn prefer_person_blob_fetch(
        &self,
        workspace: WorkspaceId,
        package: &str,
        person: PersonScopeId,
        owner: &str,
    ) -> Result<(), BlobError> {
        self.prefer_scoped_blob_fetch(BlobScope::new(workspace, package, Some(person)), owner)
            .await
    }

    async fn prefer_scoped_blob_fetch(
        &self,
        selection: BlobScope,
        owner: &str,
    ) -> Result<(), BlobError> {
        let owner = owner.to_owned();
        let result = self
            .blob_call(selection, move |store, scope, _, admit| {
                store.foreground(scope, &owner, admit)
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

    /// Releases only the specified owner in one Person scope.
    pub async fn release_person_blobs(
        &self,
        workspace: WorkspaceId,
        package: &str,
        person: PersonScopeId,
        owner: &str,
    ) -> Result<(), BlobError> {
        self.retain_person_blobs(workspace, package, person, owner, Vec::new(), false)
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
        self.read_scoped_blob(
            BlobScope::new(workspace, package, None),
            blob,
            offset,
            max_bytes,
        )
        .await
    }

    /// Authenticates complete bytes for the selected Person scope before returning a bounded range.
    pub async fn read_person_blob(
        &self,
        workspace: WorkspaceId,
        package: &str,
        person: PersonScopeId,
        blob: BlobDescriptor,
        offset: u64,
        max_bytes: usize,
    ) -> Result<Vec<u8>, BlobError> {
        self.read_scoped_blob(
            BlobScope::new(workspace, package, Some(person)),
            blob,
            offset,
            max_bytes,
        )
        .await
    }

    async fn read_scoped_blob(
        &self,
        selection: BlobScope,
        blob: BlobDescriptor,
        offset: u64,
        max_bytes: usize,
    ) -> Result<Vec<u8>, BlobError> {
        self.blob_call(selection, move |store, scope, key, admit| {
            let bytes = store.read(
                &key.ok_or(BlobError::WaitingForKey)?,
                scope,
                blob,
                offset,
                max_bytes,
            );
            admit(&mut || Ok(()))?;
            bytes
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
        self.scoped_blob_status(BlobScope::new(workspace, package, None), blobs)
            .await
    }

    /// Queries at most 256 descriptors in one Person scope without creating demand.
    pub async fn person_blob_status(
        &self,
        workspace: WorkspaceId,
        package: &str,
        person: PersonScopeId,
        blobs: Vec<BlobDescriptor>,
    ) -> Result<Vec<BlobStatus>, BlobError> {
        self.scoped_blob_status(BlobScope::new(workspace, package, Some(person)), blobs)
            .await
    }

    async fn scoped_blob_status(
        &self,
        selection: BlobScope,
        blobs: Vec<BlobDescriptor>,
    ) -> Result<Vec<BlobStatus>, BlobError> {
        self.blob_call(selection, move |store, scope, key, admit| {
            let status = store.status(key.as_ref(), scope, &blobs);
            admit(&mut || Ok(()))?;
            status
        })
        .await
    }

    async fn blob_call<T: Send + 'static>(
        &self,
        selection: BlobScope,
        f: impl FnOnce(
            &Arc<BlobStore>,
            [u8; 32],
            Option<ContentKey>,
            &mut BlobAdmission<'_>,
        ) -> Result<T, BlobError>
        + Send
        + 'static,
    ) -> Result<T, BlobError> {
        let state = Arc::clone(&self.state);
        let local = self.public_identity;
        let store = Arc::clone(&self.blobs);
        let lease = store.begin_work()?;
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            let (scope, key) = {
                let guard = state
                    .lock()
                    .map_err(crate::diag::fault!(BlobError::Closed))?;
                let resolved = context(&guard, local, &selection)?;
                register_scope(&guard, &resolved.0)?;
                resolved
            };
            let mut admit = |change: &mut dyn FnMut() -> Result<(), BlobError>| {
                if scope.person.is_none() {
                    return change();
                }
                let guard = state
                    .lock()
                    .map_err(crate::diag::fault!(BlobError::Closed))?;
                context(&guard, local, &selection)?;
                change()
            };
            f(&store, scope.digest(), key, &mut admit)
        })
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?
    }
}
