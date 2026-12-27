//! The immutable record log: append, read, subscribe, and the
//! recipient-bound protection grant a scope travels under.

use super::*;
use crate::synchronization::{
    self as sync,
    person_catalog::{self, CatalogKey, CatalogScan},
    person_scope,
    record_scope::RecordScope,
    record_subscription as records,
};
use crate::{PersonScopeId, SynchronizationError};

impl CoreRuntime {
    /// Appends one authenticated, protected immutable record to the workspace journal.
    pub fn append_record(
        &self,
        workspace_id: WorkspaceId,
        package_identity: &str,
        purpose: &str,
        canonical: &[u8],
    ) -> Result<crate::ImmutableRecord, crate::SynchronizationError> {
        self.append_record_as_principal(workspace_id, package_identity, purpose, canonical, None)
    }

    /// Appends as a Workspace Agent when a Principal selector is supplied.
    /// The Agent signs for any Package Instance on this Installation while it
    /// is current, this Installation stewards it, and at least one Package is
    /// bound to it (ADR 0030); otherwise `PrincipalNotBound`.
    pub fn append_record_as_principal(
        &self,
        workspace_id: WorkspaceId,
        package_identity: &str,
        purpose: &str,
        canonical: &[u8],
        principal: Option<crate::PrincipalId>,
    ) -> Result<crate::ImmutableRecord, crate::SynchronizationError> {
        if crate::synchronization::is_reserved_record_scope(package_identity) {
            return Err(crate::SynchronizationError::InvalidInput);
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| crate::SynchronizationError::RuntimeUnavailable)?;
        if state.poisoned {
            return Err(crate::SynchronizationError::RuntimeUnavailable);
        }
        let standing = state.memberships.get(&workspace_id).map_or(
            crate::synchronization::MembershipStanding::None,
            |projection| {
                if projection.contains_member(self.public_identity) {
                    crate::synchronization::MembershipStanding::Current
                } else if projection.has_membership_history(self.public_identity) {
                    crate::synchronization::MembershipStanding::Revoked
                } else {
                    crate::synchronization::MembershipStanding::None
                }
            },
        );
        let is_creator = state
            .memberships
            .get(&workspace_id)
            .is_some_and(|projection| projection.creator() == self.public_identity);
        let secret_key = state.secret_key.clone();
        let agent_key = if let Some(id) = principal {
            let projection = state
                .memberships
                .get(&workspace_id)
                .ok_or(crate::SynchronizationError::PrincipalNotBound)?;
            let registry = crate::principals::registry(projection);
            let (_, agent_identity, kind, _, anchor) = registry
                .iter()
                .copied()
                .find(|(candidate, _, _, _, _)| *candidate == id)
                .ok_or(crate::SynchronizationError::PrincipalNotBound)?;
            if kind != crate::PrincipalKind::Agent
                || projection.agent_custodian(anchor) != Some(self.public_identity)
                || !projection.contains_installation_member(self.public_identity)
            {
                return Err(crate::SynchronizationError::PrincipalNotBound);
            }
            let bound =
                crate::principals::agent_keys::has_binding(&state.connection, workspace_id, id)
                    .map_err(crate::SynchronizationError::Storage)?;
            if !bound {
                return Err(crate::SynchronizationError::PrincipalNotBound);
            }
            let key = crate::principals::agent_keys::load(
                &state.connection,
                workspace_id,
                id,
                agent_identity,
            )
            .map_err(crate::SynchronizationError::Storage)?
            .ok_or(crate::SynchronizationError::PrincipalNotBound)?;
            Some(key)
        } else {
            None
        };
        let now = self.clock.now_unix_ms();
        let scope = RecordScope::workspace(package_identity, workspace_id);
        let (record, delivery_sequence) = match crate::synchronization::append_with_signer(
            &mut state.connection,
            &secret_key,
            agent_key.as_ref().unwrap_or(&secret_key),
            &scope,
            purpose,
            canonical,
            standing,
            is_creator,
            now,
        ) {
            Err(crate::SynchronizationError::ContentKeyUnavailable) => {
                if crate::synchronization::declare_member_key_demand(
                    &state.connection,
                    workspace_id,
                    package_identity,
                )? {
                    self.sync_worker.wake();
                }
                return Err(crate::SynchronizationError::ContentKeyUnavailable);
            }
            other => other?,
        };
        records::scope_head(&state, scope.digest()).publish(delivery_sequence);
        self.sync_worker.wake();
        Ok(record)
    }

    /// Imports a welcome bundle that traces to the Workspace creator's origin.
    #[cfg(test)]
    pub(crate) fn import_protection_grant(
        &self,
        workspace_id: WorkspaceId,
        package_identity: &str,
        origin: &[u8],
        grant: &[u8],
    ) -> Result<usize, crate::SynchronizationError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| crate::SynchronizationError::RuntimeUnavailable)?;
        if state.poisoned {
            return Err(crate::SynchronizationError::RuntimeUnavailable);
        }
        let (author, _) = crate::synchronization::protection_grant_binding(grant)?;
        let projection = state
            .memberships
            .get(&workspace_id)
            .ok_or(crate::SynchronizationError::WorkspaceNotFound)?;
        if !projection.contains_member(author) {
            return Err(crate::SynchronizationError::NotCurrentMember);
        }
        let creator = projection.creator();
        let secret = state.secret_key.clone();
        let imported = crate::synchronization::import_protection_grant(
            &mut state.connection,
            &secret,
            workspace_id,
            package_identity,
            creator,
            origin,
            grant,
        )?;
        crate::synchronization::record_subscription::publish_scope_exists(
            &state,
            workspace_id,
            package_identity,
        );
        self.sync_worker.wake();
        Ok(imported)
    }

    /// Opens sealed records in request order after authenticating their scope and contents.
    pub fn open_records(
        &self,
        workspace_id: WorkspaceId,
        package_identity: &str,
        sealed_records: &[Vec<u8>],
    ) -> Result<Vec<crate::OpenedRecord>, crate::SynchronizationError> {
        if crate::synchronization::is_reserved_record_scope(package_identity) {
            return Err(crate::SynchronizationError::InvalidInput);
        }
        let state = self
            .state
            .lock()
            .map_err(|_| crate::SynchronizationError::RuntimeUnavailable)?;
        if state.poisoned {
            return Err(crate::SynchronizationError::RuntimeUnavailable);
        }
        let now_unix_ms = state.clock.now_unix_ms();
        crate::synchronization::open_records(
            &state.connection,
            workspace_id,
            package_identity,
            sealed_records,
            now_unix_ms,
        )
    }

    /// Replays the installation-local immutable-record journal from an optional cursor.
    ///
    /// The subscription holds no queue: it remembers a position and reads pages
    /// of committed records. A current creator's subscription initializes an
    /// empty scope; a Member without its key waits for history access.
    ///
    /// # Errors
    ///
    /// Returns [`crate::SynchronizationError::CursorScopeMismatch`] for a cursor
    /// from another delivery journal and
    /// [`crate::SynchronizationError::CursorAhead`] for one beyond the journal's
    /// head.
    pub fn subscribe_records(
        &self,
        workspace_id: WorkspaceId,
        package_identity: &str,
        after: Option<crate::Cursor>,
    ) -> Result<crate::RecordSubscription, crate::SynchronizationError> {
        if crate::synchronization::is_reserved_record_scope(package_identity) {
            return Err(crate::SynchronizationError::InvalidInput);
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| crate::SynchronizationError::RuntimeUnavailable)?;
        if state.poisoned {
            return Err(crate::SynchronizationError::RuntimeUnavailable);
        }
        let scope = RecordScope::workspace(package_identity, workspace_id);
        let journal = records::journal_of(&state.connection, scope.digest())?;
        // Refuse a bad cursor before a legacy subscription can mint or demand a key.
        records::validate_cursor(&state.connection, scope.digest(), journal, after)?;
        let is_current_creator = state
            .memberships
            .get(&workspace_id)
            .is_some_and(|projection| {
                projection.creator() == self.public_identity
                    && projection.contains_member(self.public_identity)
            });
        if is_current_creator {
            let secret = state.secret_key.clone();
            if crate::synchronization::declare_creator_scope(
                &mut state.connection,
                &secret,
                workspace_id,
                package_identity,
            )? {
                records::publish_scope_exists(&state, workspace_id, package_identity);
                self.sync_worker.wake();
            }
        } else if state
            .memberships
            .get(&workspace_id)
            .is_some_and(|projection| projection.contains_member(self.public_identity))
            && crate::synchronization::declare_member_key_demand(
                &state.connection,
                workspace_id,
                package_identity,
            )?
        {
            self.sync_worker.wake();
        }
        self.subscribe_in_scope(&state, scope, after)
    }

    /// Creates a local Person scope or recovers the result of this Installation's
    /// exact create retry. The caller persists the 32-lowercase-hex token before calling.
    pub fn create_person_scope(
        &self,
        workspace: WorkspaceId,
        package: &str,
        creation_token: &str,
    ) -> Result<PersonScopeId, SynchronizationError> {
        let mut state = self.lock_record_state(package)?;
        let RuntimeState {
            connection,
            memberships,
            secret_key,
            ..
        } = &mut *state;
        let id = person_scope::create(
            connection,
            secret_key,
            memberships.get(&workspace),
            workspace,
            package,
            self.public_identity,
            creation_token,
        )?;
        let key = self.person_catalog_key(&state, workspace, package)?;
        if let Some(head) = records::lookup_head(&state.record_heads, key.digest()) {
            head.bump_revision();
        }
        self.sync_worker.wake();
        Ok(id)
    }

    /// Lists this Installation's locally known Person scopes without requesting discovery.
    pub fn list_person_scopes(
        &self,
        workspace: WorkspaceId,
        package: &str,
        after: Option<PersonScopeId>,
    ) -> Result<(Vec<PersonScopeId>, Option<PersonScopeId>), SynchronizationError> {
        self.list_person_scopes_with_waiter(workspace, package, after, None)
    }

    /// Host adapter: stop scanning when the capability waiter drops the call.
    #[doc(hidden)]
    pub fn list_person_scopes_cancellable(
        &self,
        workspace: WorkspaceId,
        package: &str,
        after: Option<PersonScopeId>,
        waiter: &tokio::sync::oneshot::Sender<()>,
    ) -> Result<(Vec<PersonScopeId>, Option<PersonScopeId>), SynchronizationError> {
        self.list_person_scopes_with_waiter(workspace, package, after, Some(waiter))
    }

    fn list_person_scopes_with_waiter(
        &self,
        workspace: WorkspaceId,
        package: &str,
        after: Option<PersonScopeId>,
        waiter: Option<&tokio::sync::oneshot::Sender<()>>,
    ) -> Result<(Vec<PersonScopeId>, Option<PersonScopeId>), SynchronizationError> {
        let cancelled = || waiter.is_some_and(tokio::sync::oneshot::Sender::is_closed);
        person_scope::validate_package(package)?;
        let mut scan = CatalogScan::new(after, records::MAX_PAGE);
        let mut admitted = None;
        loop {
            let state = self.lock_record_state(package)?;
            if cancelled() {
                return Err(SynchronizationError::RuntimeUnavailable);
            }
            let authority = person_scope::LocalPersonAuthority::resolve(
                state.memberships.get(&workspace),
                workspace,
                self.public_identity,
            )?;
            let key = CatalogKey::new(workspace, package, authority.owner);
            match admitted {
                Some(prior) if prior != authority => {
                    return Err(SynchronizationError::PersonScopeUnavailable);
                }
                Some(_) => {}
                None => {
                    person_catalog::validate_local_after(&state.connection, &key, after)?;
                    admitted = Some(authority);
                }
            }
            let batch = scan.scan_batch(&state.connection, &key, |id, _| id)?;
            if batch.complete {
                if cancelled() {
                    return Err(SynchronizationError::RuntimeUnavailable);
                }
                return Ok(scan.finish());
            }
        }
    }

    /// Declares durable discovery interest and returns a coalesced re-list notification.
    /// This does not create a scope or report that history has arrived.
    pub fn subscribe_person_scopes(
        &self,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<crate::RecordSubscriptionChanges, SynchronizationError> {
        let state = self.lock_record_state(package)?;
        let key = self.person_catalog_key(&state, workspace, package)?;
        let changes = records::RecordSubscriptionChanges::person_catalog(
            &records::scope_head(&state, key.digest()),
            state.peer_sessions.subscribe_person_workspace(workspace),
        );
        if person_catalog::subscribe(&state.connection, &key)? {
            self.sync_worker.wake();
        }
        Ok(changes)
    }

    fn person_catalog_key(
        &self,
        state: &RuntimeState,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<CatalogKey, SynchronizationError> {
        person_scope::validate_package(package)?;
        let authority = person_scope::LocalPersonAuthority::resolve(
            state.memberships.get(&workspace),
            workspace,
            self.public_identity,
        )?;
        Ok(CatalogKey::new(workspace, package, authority.owner))
    }

    /// Appends as this Installation's current Workspace Person. The trusted caller
    /// supplies Package and Workspace context; no Agent selector is accepted.
    pub fn append_person_record(
        &self,
        workspace: WorkspaceId,
        package: &str,
        scope_id: PersonScopeId,
        purpose: &str,
        canonical: &[u8],
    ) -> Result<crate::ImmutableRecord, SynchronizationError> {
        let mut state = self.lock_record_state(package)?;
        let scope = self.resolve_person_record_scope(&state, workspace, package, scope_id)?;
        let now = self.clock.now_unix_ms();
        let RuntimeState {
            connection,
            memberships,
            secret_key,
            ..
        } = &mut *state;
        let (record, sequence) = sync::append_in_scope(
            connection,
            secret_key,
            &scope,
            purpose,
            canonical,
            sync::AppendAuthority::Person(memberships.get(&workspace), self.public_identity),
            now,
        )?;
        records::scope_head(&state, scope.digest()).publish(sequence);
        self.sync_worker.wake();
        Ok(record)
    }

    /// Opens envelopes in the exact Person scope for this trusted Package context.
    pub fn open_person_records(
        &self,
        workspace: WorkspaceId,
        package: &str,
        scope_id: PersonScopeId,
        sealed_records: &[Vec<u8>],
    ) -> Result<Vec<crate::OpenedRecord>, SynchronizationError> {
        let state = self.lock_record_state(package)?;
        let scope = self.resolve_person_record_scope(&state, workspace, package, scope_id)?;
        sync::open_records_in_scope(
            &state.connection,
            &scope,
            sealed_records,
            state.clock.now_unix_ms(),
        )
    }

    /// Replays the selected Person scope's local journal. Never creates a scope or key.
    pub fn subscribe_person_records(
        &self,
        workspace: WorkspaceId,
        package: &str,
        scope_id: PersonScopeId,
        after: Option<crate::Cursor>,
    ) -> Result<crate::RecordSubscription, SynchronizationError> {
        let state = self.lock_record_state(package)?;
        let scope = self.resolve_person_record_scope(&state, workspace, package, scope_id)?;
        let subscription = self.subscribe_in_scope(&state, scope.clone(), after)?;
        if sync::declare_key_demand(&state.connection, &scope)? {
            self.sync_worker.wake();
        }
        Ok(subscription)
    }

    fn subscribe_in_scope(
        &self,
        state: &RuntimeState,
        scope: RecordScope,
        after: Option<crate::Cursor>,
    ) -> Result<crate::RecordSubscription, SynchronizationError> {
        let digest = scope.digest();
        let journal = records::journal_of(&state.connection, digest)?;
        let position = records::validate_cursor(&state.connection, digest, journal, after)?;
        let head = records::scope_head(state, digest);
        let initial_high_water = after.is_none().then(|| head.subscribe().borrow().sequence);
        let initial_gap_free = journal.is_some();
        // Admission and registration share the Runtime lock with accepted removal.
        let revoked = scope.person.map(|_| {
            state
                .peer_sessions
                .subscribe_person_workspace(scope.workspace)
        });
        Ok(records::RecordSubscription::new(
            Arc::downgrade(&self.state),
            scope,
            journal,
            position,
            initial_high_water,
            initial_gap_free,
            head,
            revoked,
            self.public_identity,
            Arc::clone(&self.health),
        ))
    }

    fn lock_record_state(
        &self,
        package: &str,
    ) -> Result<std::sync::MutexGuard<'_, RuntimeState>, SynchronizationError> {
        if sync::is_reserved_record_scope(package) {
            return Err(SynchronizationError::InvalidInput);
        }
        let state = self.state.lock().map_err(crate::diag::fault!(
            SynchronizationError::RuntimeUnavailable
        ))?;
        if state.poisoned {
            return Err(SynchronizationError::RuntimeUnavailable);
        }
        Ok(state)
    }

    fn resolve_person_record_scope(
        &self,
        state: &RuntimeState,
        workspace: WorkspaceId,
        package: &str,
        scope_id: PersonScopeId,
    ) -> Result<RecordScope, SynchronizationError> {
        let authority = person_scope::LocalPersonAuthority::resolve(
            state.memberships.get(&workspace),
            workspace,
            self.public_identity,
        )?;
        person_scope::resolve_local_scope(&state.connection, authority, package, scope_id)
    }
}
