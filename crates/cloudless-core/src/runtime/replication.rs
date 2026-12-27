//! What the runtime does once a membership operation has been accepted.
//!
//! Admitting an Installation makes its parked records applicable; revoking one
//! must end its live sessions. Both reactions live here, with the promotion of
//! parked operations, so `runtime.rs` keeps only the capability surface.

use super::{CoreRuntime, MembershipTransition, PublicIdentity, RuntimeState};
use crate::WorkspaceId;
use crate::error::StorageError;
use crate::membership::replication::Disclosure;
use crate::membership_sync::{ApplyOutcome, MembershipReplica, MembershipSummary, ReplicaError};
use crate::synchronization::SynchronizationError;
use crate::synchronization::parking::{self, ParkedOperation};
use crate::synchronization::{
    RemoteInsert, RemoteInsertError, person_scope, record_scope::RecordScope,
};

/// Applies everything parked for `author` now that its admission is known.
pub(super) fn promote_author(
    state: &mut RuntimeState,
    workspace: WorkspaceId,
    author: PublicIdentity,
) -> Result<usize, SynchronizationError> {
    let parked = parking::parked_for_author(&state.connection, workspace, author)?;
    let now = state.clock.now_unix_ms();
    promote(state, workspace, parked, now)
}

/// Applies everything parked for one scope now that its content key is held.
pub(super) fn promote_scope(
    state: &mut RuntimeState,
    workspace: WorkspaceId,
    package: &str,
) -> Result<usize, SynchronizationError> {
    promote_record_scope(state, &RecordScope::workspace(package, workspace))
}

pub(super) fn promote_record_scope(
    state: &mut RuntimeState,
    scope: &RecordScope,
) -> Result<usize, SynchronizationError> {
    let parked = parking::parked_for_scope(&state.connection, scope)?;
    let now = state.clock.now_unix_ms();
    promote(state, scope.workspace, parked, now)
}

/// Each promotion is its own transaction, so a crash between the insert and the
/// delete is repaired on the next pass: the re-insert reports a duplicate and
/// the parked row is dropped then.
fn promote(
    state: &mut RuntimeState,
    workspace: WorkspaceId,
    parked: Vec<ParkedOperation>,
    now_unix_ms: i64,
) -> Result<usize, SynchronizationError> {
    let mut applied = 0;
    for item in parked {
        let Some(author) =
            crate::synchronization::key_bridge::identity(&item.operation.header.verifying_key)
        else {
            parking::remove(&state.connection, item.operation_hash)?;
            continue;
        };
        let Some(projection) = state.memberships.get(&workspace) else {
            break;
        };
        let scope = if let Some(id) = item.person_scope_id {
            // A damaged stored forwarder prevents this item from being admitted,
            // not other parked history for the author.
            let Some(forwarder) = item
                .received_from_bytes
                .try_into()
                .ok()
                .and_then(|bytes| PublicIdentity::from_bytes(bytes).ok())
            else {
                continue;
            };
            let Ok(session) = person_scope::PersonSession::authorize(
                Some(projection),
                workspace,
                PublicIdentity(state.secret_key.public()),
                forwarder,
            ) else {
                parking::remove(&state.connection, item.operation_hash)?;
                continue;
            };
            let scope = match person_scope::resolve_peer_scope(
                &state.connection,
                session,
                &item.package,
                id,
            ) {
                Ok(scope) => scope,
                Err(SynchronizationError::PersonScopeUnavailable) => {
                    parking::remove(&state.connection, item.operation_hash)?;
                    continue;
                }
                // An invalid genesis cannot admit this record, but it does not
                // prevent other scopes for this author from being promoted.
                Err(SynchronizationError::CorruptRecord) => continue,
                Err(error) => return Err(error),
            };
            match person_scope::author_is_admitted(projection, session.owner, author) {
                Some(true) => scope,
                Some(false) => {
                    parking::remove(&state.connection, item.operation_hash)?;
                    continue;
                }
                None => continue,
            }
        } else {
            let scope = RecordScope::workspace(&item.package, workspace);
            if !projection.has_membership_history(author) || scope.digest() != item.scope_digest {
                // A Person scope without its key is retried when that key arrives.
                continue;
            }
            scope
        };
        if scope.digest() != item.scope_digest {
            parking::remove(&state.connection, item.operation_hash)?;
            continue;
        }
        match crate::synchronization::insert_remote_operation_in_scope(
            &mut state.connection,
            &scope,
            &item.operation,
            now_unix_ms,
        ) {
            Ok(RemoteInsert::Applied {
                delivery_sequence, ..
            }) => {
                parking::remove(&state.connection, item.operation_hash)?;
                crate::synchronization::record_subscription::scope_head(state, scope.digest())
                    .publish(delivery_sequence);
                if scope.person.is_none()
                    && crate::synchronization::is_reserved_record_scope(&item.package)
                {
                    let _ = super::principal_sync::reconcile(state, workspace);
                }
                applied += 1;
            }
            Ok(RemoteInsert::Duplicate(_)) => {
                parking::remove(&state.connection, item.operation_hash)?;
            }
            // Still unapplicable: the scope's key has not arrived yet.
            Err(RemoteInsertError::MissingScope) => {}
            // The window may open as this scope's own heights grow, so the
            // operation is kept until its time-to-live expires.
            Err(RemoteInsertError::HeightOutOfRange) => {}
            Err(RemoteInsertError::Storage) => {
                return Err(SynchronizationError::Storage(StorageError::Database));
            }
            Err(_) => parking::remove(&state.connection, item.operation_hash)?,
        }
    }
    Ok(applied)
}

/// The single reaction to any accepted membership transition.
///
/// Every path that accepts an operation — local authoring, invitation
/// redemption, quarantine maintenance, and remote application — goes through
/// here, so an admission always promotes and a revocation always cancels.
pub(super) fn after_membership_applied(
    state: &mut RuntimeState,
    applied: &crate::membership::projection::AppliedMembership,
) -> Option<MembershipTransition> {
    let transition = CoreRuntime::transition_from_applied(applied)?;
    let workspace = transition.workspace_id();
    for &key in &applied.delta.revoked_keys {
        state.peer_sessions.cancel(key);
        let local_revoked = key.as_bytes() == state.secret_key.public().as_bytes();
        state.forget_workspace_sync_peer(workspace, key, local_revoked);
        if local_revoked {
            state.peer_sessions.cancel_person_workspace(workspace);
        }
        if local_revoked
            && let Err(error) = state.connection.execute(
                "DELETE FROM sync_scope_key_demands WHERE workspace_id = ?1",
                [workspace.as_bytes().as_slice()],
            )
        {
            eprintln!("pending scope demand cleanup after local revocation failed: {error}");
        }
    }
    for &author in &applied.delta.admitted_authors {
        if let Err(error) = promote_author(state, workspace, author) {
            eprintln!("parked records for a newly admitted author were not applied: {error}");
        }
    }
    if !applied.delta.admitted_installations.is_empty() {
        // Dial new Installations promptly instead of waiting for the idle tick.
        let _ = state.connection.execute(
            "UPDATE durable_wakes SET wake_generation = wake_generation + 1
             WHERE scope_id IN (SELECT scope_id FROM sync_scopes WHERE workspace_id = ?1)",
            [workspace.as_bytes().as_slice()],
        );
    }
    let _ = state.connection.execute(
        "UPDATE person_scope_catalog_interests SET wake_generation = wake_generation + 1 WHERE workspace_id=?1",
        [workspace.as_bytes().as_slice()],
    );
    CoreRuntime::publish_transition(state, transition.clone());
    if let Err(error) = super::principal_sync::initialize(state, workspace) {
        eprintln!("Person name scope activation after membership transition failed: {error}");
    }
    super::principal_sync::publish_generation(state, workspace);
    // Who the peers are changed, so what every subscription of this
    // Workspace's scopes reports may have changed with it.
    crate::synchronization::record_subscription::bump_workspace_scopes(state, workspace);
    // A membership stream waits on this watch rather than polling.
    if let Some(sender) = state.membership_epochs.get(&workspace) {
        let epoch = transition.epoch().value();
        sender.send_modify(|value| *value = (*value).max(epoch));
    }
    // The peer set changed, so what is due changed; the scheduler reloads
    // rather than waiting for its idle tick.
    state.sync_wake.notify_one();
    Some(transition)
}

/// Applies quarantined operations that have become applicable and publishes
/// every transition they produce.
pub(super) fn maintain_and_publish(
    state: &mut RuntimeState,
    now_unix_ms: i64,
) -> Result<(), crate::MembershipError> {
    let applied = match crate::membership::projection::maintain_quarantine(
        &mut state.connection,
        &mut state.memberships,
        now_unix_ms,
    ) {
        Ok(applied) => applied,
        Err(error) => {
            if matches!(
                error,
                crate::MembershipError::Storage(StorageError::UncertainOutcome)
            ) {
                state.poisoned = true;
            }
            return Err(error);
        }
    };
    for applied in applied {
        after_membership_applied(state, &applied);
    }
    Ok(())
}

/// The Core side of `cloudless/membership-sync/2`.
///
/// Every call takes the runtime lock briefly and runs on a blocking thread, so
/// a replication session never holds the runtime mutex on a Tokio worker.
pub(crate) struct RuntimeMembershipReplica {
    state: std::sync::Weak<std::sync::Mutex<RuntimeState>>,
    clock: std::sync::Arc<dyn crate::runtime::Clock>,
    #[cfg(test)]
    paused: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl std::fmt::Debug for RuntimeMembershipReplica {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RuntimeMembershipReplica")
            .finish_non_exhaustive()
    }
}

impl RuntimeMembershipReplica {
    pub(crate) fn new(
        state: std::sync::Weak<std::sync::Mutex<RuntimeState>>,
        clock: std::sync::Arc<dyn crate::runtime::Clock>,
        #[cfg(test)] paused: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self {
            state,
            clock,
            #[cfg(test)]
            paused,
        }
    }

    /// Takes the runtime lock and runs quarantine maintenance first, so every
    /// replica answer reflects the same state a local command would see.
    fn with_state<T>(
        &self,
        call: impl FnOnce(&mut RuntimeState, i64) -> Result<T, ReplicaError>,
    ) -> Result<T, ReplicaError> {
        #[cfg(test)]
        if self.paused.load(std::sync::atomic::Ordering::Acquire) {
            return Err(ReplicaError::Unavailable);
        }
        let state = self.state.upgrade().ok_or(ReplicaError::Unavailable)?;
        let mut state = state.lock().map_err(|_| ReplicaError::Unavailable)?;
        if state.poisoned {
            return Err(ReplicaError::Unavailable);
        }
        let now_unix_ms = self.clock.now_unix_ms();
        if maintain_and_publish(&mut state, now_unix_ms).is_err() {
            return Err(ReplicaError::Storage);
        }
        call(&mut state, now_unix_ms)
    }
}

impl MembershipReplica for RuntimeMembershipReplica {
    fn summary(&self, workspace: WorkspaceId) -> Result<Option<MembershipSummary>, ReplicaError> {
        self.with_state(|state, _| {
            Ok(state
                .memberships
                .get(&workspace)
                .map(|projection| MembershipSummary {
                    version: *projection.snapshot().version().as_bytes(),
                    operation_ids: crate::membership::replication::operation_ids(projection),
                }))
        })
    }

    fn disclosure(
        &self,
        workspace: WorkspaceId,
        peer: PublicIdentity,
        peer_has: std::collections::BTreeSet<crate::MembershipOperationId>,
    ) -> Result<Disclosure, ReplicaError> {
        self.with_state(|state, _| {
            let projection = state
                .memberships
                .get(&workspace)
                .ok_or(ReplicaError::Invalid)?;
            crate::membership::replication::disclosure(projection, peer, &peer_has)
                .map_err(|_| ReplicaError::Storage)
        })
    }

    fn apply(
        &self,
        _peer: PublicIdentity,
        workspace: WorkspaceId,
        canonical_envelope: Vec<u8>,
    ) -> Result<ApplyOutcome, ReplicaError> {
        self.with_state(|state, now_unix_ms| {
            let envelope = crate::membership::authenticate(&canonical_envelope)
                .map_err(|_| ReplicaError::Invalid)?;
            if envelope.workspace_id != workspace {
                return Err(ReplicaError::Invalid);
            }
            // Replication never creates a Workspace: onboarding is the only
            // path that imports one.
            if !state.memberships.contains_key(&workspace) {
                return Err(ReplicaError::Invalid);
            }
            let result = {
                let RuntimeState {
                    connection,
                    memberships,
                    ..
                } = &mut *state;
                crate::membership::projection::apply_canonical(
                    connection,
                    memberships,
                    &canonical_envelope,
                    now_unix_ms,
                )
            };
            match result {
                Ok(applied) if applied.accepted => {
                    after_membership_applied(state, &applied);
                    Ok(ApplyOutcome::Accepted)
                }
                Ok(applied) if applied.quarantined => Ok(ApplyOutcome::Quarantined),
                Ok(_) => Ok(ApplyOutcome::Duplicate),
                Err(crate::MembershipError::Storage(StorageError::UncertainOutcome)) => {
                    state.poisoned = true;
                    Err(ReplicaError::Storage)
                }
                Err(crate::MembershipError::Storage(_)) => Err(ReplicaError::Storage),
                Err(_) => Err(ReplicaError::Invalid),
            }
        })
    }
}
