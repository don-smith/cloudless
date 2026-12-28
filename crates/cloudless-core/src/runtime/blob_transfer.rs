//! Short authority snapshots and the final admission/metadata fence for blobs.
use super::*;
use crate::{
    BlobError,
    synchronization::{
        ContentKey, SessionGrant,
        blobs::{
            BlobScope,
            protocol::{Authority, BlobReceiver},
        },
        person_scope::{self, PersonSession},
        record_scope::RecordScope,
    },
};

pub(super) fn accepted_person_blob_key(
    state: &RuntimeState,
    scope: &RecordScope,
) -> Result<Option<ContentKey>, BlobError> {
    let person = scope.person.ok_or(BlobError::NotAuthorized)?;
    if crate::synchronization::quarantine::is_scope_quarantined(&state.connection, scope.digest())
        .map_err(crate::diag::fault!(BlobError::Storage))?
    {
        return Err(BlobError::NotAuthorized);
    }
    let row: Option<(Vec<u8>, Vec<u8>)> = state.connection.query_row(
        "SELECT content_key,content_key_id FROM sync_scopes WHERE scope_id=?1 AND person_scope_id=?2 AND workspace_id=?3 AND package_identity=?4",
        rusqlite::params![scope.digest().as_slice(),person.id.0.as_slice(),scope.workspace.as_bytes().as_slice(),scope.package],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional().map_err(crate::diag::fault!(BlobError::Storage))?;
    row.map(|(key, id)| {
        let key =
            ContentKey::from_column(key).map_err(crate::diag::fault!(BlobError::Integrity))?;
        if key.id() != person.first_key_id || id != person.first_key_id {
            return Err(BlobError::Integrity);
        }
        Ok(key)
    })
    .transpose()
}

fn authority(
    state: &RuntimeState,
    peer: PublicIdentity,
    selection: &BlobScope,
) -> Result<(RecordScope, SessionGrant, ContentKey, Option<PersonSession>), BlobError> {
    let workspace = selection.workspace;
    let package = &selection.package;
    if state.poisoned || person_scope::validate_package(package).is_err() {
        return Err(BlobError::NotAuthorized);
    }
    let local = PublicIdentity(state.secret_key.public());
    let projection = state
        .memberships
        .get(&workspace)
        .ok_or(BlobError::NotAuthorized)?;
    let (resolved, key, session) = if let Some(id) = selection.person {
        // Never look up the supplied ID (or the key) until the transport peer
        // and this Installation are current siblings.
        let session = PersonSession::authorize(Some(projection), workspace, local, peer)
            .map_err(|_| BlobError::NotAuthorized)?;
        let resolved = person_scope::resolve_peer_scope(&state.connection, session, package, id)
            .map_err(|_| BlobError::NotAuthorized)?;
        let key = accepted_person_blob_key(state, &resolved)?.ok_or(BlobError::WaitingForKey)?;
        (resolved, key, Some(session))
    } else {
        if !projection.contains_installation_member(local)
            || !projection.contains_installation_member(peer)
        {
            return Err(BlobError::NotAuthorized);
        }
        let resolved = RecordScope::workspace(package, workspace);
        let scope = resolved.digest();
        if crate::synchronization::quarantine::is_scope_quarantined(&state.connection, scope)
            .map_err(crate::diag::fault!(BlobError::Storage))?
        {
            return Err(BlobError::NotAuthorized);
        }
        // Workspace origins are verified at creation/import and append-only.
        let row:Option<(Vec<u8>,Vec<u8>)>=state.connection.query_row("SELECT s.content_key,s.content_key_id FROM sync_scopes s JOIN protection_control_operations c ON c.scope_id=s.scope_id AND c.operation_kind='create' AND c.content_key_id=s.content_key_id WHERE s.scope_id=?1 AND c.author_public_identity=?2",rusqlite::params![scope.as_slice(),projection.creator().as_bytes().as_slice()],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(crate::diag::fault!(BlobError::Storage))?;
        let (key, id) = row.ok_or(BlobError::WaitingForKey)?;
        let key =
            ContentKey::from_column(key).map_err(crate::diag::fault!(BlobError::Integrity))?;
        if key.id().as_slice() != id {
            return Err(BlobError::Integrity);
        }
        (resolved, key, None)
    };
    let grant = SessionGrant {
        membership_version: *projection.snapshot().version().as_bytes(),
        content_key_id: Some(key.id()),
    };
    Ok((resolved, grant, key, session))
}

impl BlobReceiver for RuntimeSyncReceiver {
    fn authority(
        &self,
        peer: PublicIdentity,
        selection: &BlobScope,
    ) -> Result<Authority, BlobError> {
        let state = self.state.upgrade().ok_or(BlobError::Closed)?;
        let state = state
            .lock()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        let result = authority(&state, peer, selection);
        if selection.person.is_none() && matches!(result, Err(BlobError::NotAuthorized)) {
            self.demand.note(selection.workspace, peer);
        }
        let (scope, grant, key, session) = result?;
        let digest = scope.digest();
        let person = session.map(|session| {
            let receiver: Arc<dyn crate::synchronization::SyncReceiver> = Arc::new(Self {
                person: Some((session, scope)),
                ..self.clone()
            });
            (session, receiver)
        });
        Ok(Authority {
            scope: digest,
            grant,
            key,
            person,
        })
    }

    fn commit(
        &self,
        peer: PublicIdentity,
        selection: &BlobScope,
        grant: SessionGrant,
        session: Option<PersonSession>,
        publish: &mut dyn FnMut() -> Result<(), BlobError>,
    ) -> Result<(), BlobError> {
        let state = self.state.upgrade().ok_or(BlobError::Closed)?;
        let state = state
            .lock()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        if let Some(session) = session {
            session
                .recheck(
                    state.memberships.get(&selection.workspace),
                    PublicIdentity(state.secret_key.public()),
                )
                .map_err(|_| BlobError::NotAuthorized)?;
        }
        let (_, current, _, _) = authority(&state, peer, selection)?;
        if current != grant {
            self.demand.note(selection.workspace, peer);
            return Err(BlobError::NotAuthorized);
        }
        publish()
    }
    fn mismatch(&self, workspace: WorkspaceId, peer: PublicIdentity) {
        self.demand.note(workspace, peer)
    }
}
