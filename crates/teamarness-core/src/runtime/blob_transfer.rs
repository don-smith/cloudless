//! Short authority snapshots and the final admission/metadata fence for blobs.
use super::*;
use crate::{
    BlobError,
    synchronization::{
        ContentKey, SessionGrant,
        blobs::protocol::{Authority, BlobReceiver},
    },
};
fn authority(
    state: &RuntimeState,
    peer: PublicIdentity,
    workspace: WorkspaceId,
    package: &str,
) -> Result<Authority, BlobError> {
    if state.poisoned
        || package.is_empty()
        || package.len() > 256
        || !package.is_ascii()
        || crate::synchronization::is_reserved_record_scope(package)
    {
        return Err(BlobError::NotAuthorized);
    }
    let local = PublicIdentity(state.secret_key.public());
    let projection = state
        .memberships
        .get(&workspace)
        .ok_or(BlobError::NotAuthorized)?;
    if !projection.contains_installation_member(local)
        || !projection.contains_installation_member(peer)
    {
        return Err(BlobError::NotAuthorized);
    }
    let scope = crate::synchronization::scope_digest(package, workspace);
    if crate::synchronization::quarantine::is_scope_quarantined(&state.connection, scope)
        .map_err(crate::diag::fault!(BlobError::Storage))?
    {
        return Err(BlobError::NotAuthorized);
    }
    // Origins are verified at creation/import and append-only. The creator and
    // key must still match this accepted Workspace, not a caller's key claim.
    let row:Option<(Vec<u8>,Vec<u8>)>=state.connection.query_row("SELECT s.content_key,s.content_key_id FROM sync_scopes s JOIN protection_control_operations c ON c.scope_id=s.scope_id AND c.operation_kind='create' AND c.content_key_id=s.content_key_id WHERE s.scope_id=?1 AND c.author_public_identity=?2",rusqlite::params![scope.as_slice(),projection.creator().as_bytes().as_slice()],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(crate::diag::fault!(BlobError::Storage))?;
    let (key, id) = row.ok_or(BlobError::WaitingForKey)?;
    let key = ContentKey::from_column(key).map_err(crate::diag::fault!(BlobError::Integrity))?;
    if key.id().as_slice() != id {
        return Err(BlobError::Integrity);
    }
    Ok(Authority {
        grant: SessionGrant {
            membership_version: *projection.snapshot().version().as_bytes(),
            content_key_id: Some(key.id()),
        },
        key,
    })
}
impl BlobReceiver for RuntimeSyncReceiver {
    fn authority(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<Authority, BlobError> {
        let state = self.state.upgrade().ok_or(BlobError::Closed)?;
        let state = state
            .lock()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        let result = authority(&state, peer, workspace, package);
        if matches!(result, Err(BlobError::NotAuthorized)) {
            self.demand.note(workspace, peer)
        }
        result
    }
    fn commit(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
        grant: SessionGrant,
        publish: &mut dyn FnMut() -> Result<(), BlobError>,
    ) -> Result<(), BlobError> {
        let state = self.state.upgrade().ok_or(BlobError::Closed)?;
        let state = state
            .lock()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        let current = authority(&state, peer, workspace, package)?;
        if current.grant != grant {
            self.demand.note(workspace, peer);
            return Err(BlobError::NotAuthorized);
        }
        // No hashing, file writes, rename or sync under RuntimeState. Revocation
        // and erasure cannot interleave with the short final metadata commit.
        publish()
    }
    fn mismatch(&self, workspace: WorkspaceId, peer: PublicIdentity) {
        self.demand.note(workspace, peer)
    }
}
