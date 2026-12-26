//! Core commands for pairing a fresh Installation to an existing Person.

use super::*;
use crate::membership::projection::{self, ImportBoundary, RedemptionBoundary, pairing};
use crate::onboarding::wire::PairingRequest;
use crate::{DevicePairing, DevicePairingInvitation, OnboardingError};

const PAIRING_INVITATION_LIFETIME_MS: i64 = 5 * 60 * 1_000;

impl CoreRuntime {
    /// Issues a copyable pairing offer as a current device of the local Person.
    /// One fresh Installation can redeem the offer within five minutes.
    pub async fn create_device_pairing_invitation(
        &self,
        workspace: WorkspaceId,
    ) -> Result<DevicePairingInvitation, OnboardingError> {
        let operation = self.transport.begin_invitation().await?;
        let state = Arc::clone(&self.state);
        tokio::task::spawn_blocking(move || {
            let mut state = lock_pairing_state(&state)?;
            let now = state.clock.now_unix_ms();
            maintain_pairing_state(&mut state, now)?;
            let RuntimeState {
                connection,
                memberships,
                secret_key,
                ..
            } = &mut *state;
            let projection = memberships
                .get(&workspace)
                .ok_or(OnboardingError::LocalConflict)?;
            let mut nonce = [0; 32];
            getrandom::fill(&mut nonce).map_err(fault!(OnboardingError::LocalConflict))?;
            let token = crate::invitation::sign_token_for_kind(
                secret_key,
                workspace,
                now,
                now.saturating_add(PAIRING_INVITATION_LIFETIME_MS),
                nonce,
                crate::invitation::InvitationKind::Device,
            )
            .map_err(map_invitation_onboarding_error)?;
            let invitation = DevicePairingInvitation::from_parts(
                &token,
                projection.genesis_id(),
                operation.address(),
            )
            .map_err(|_| OnboardingError::InvalidInput)?;
            let result = pairing::issue(connection, projection, &token);
            mark_uncertain(&mut state, result)?;
            Ok(invitation)
        })
        .await
        .map_err(fault!(OnboardingError::UncertainStorageOutcome))?
    }

    /// Redeems the invitation and atomically imports the Workspace as the existing Person.
    /// An exact retry can recover the same still-current attachment after expiry or reopen.
    pub async fn link_device(
        &self,
        invitation: &DevicePairingInvitation,
        label: &str,
    ) -> Result<DevicePairing, OnboardingError> {
        self.link_device_inner(invitation, label, |_| Ok(())).await
    }

    async fn link_device_inner(
        &self,
        invitation: &DevicePairingInvitation,
        label: &str,
        fault: impl FnMut(ImportBoundary) -> Result<(), StorageError> + Send + 'static,
    ) -> Result<DevicePairing, OnboardingError> {
        let deadline = std::time::Instant::now() + crate::onboarding::transport::WHOLE_JOIN_TIMEOUT;
        let permit = self.transport.begin_outbound().await?;
        let verified = self.verify_pairing_invitation(invitation, deadline).await?;
        let response = self
            .transport
            .whole_join_until(
                crate::onboarding::client::pair_device(
                    &self.transport,
                    &permit,
                    verified.clone(),
                    label,
                ),
                deadline,
            )
            .await?;
        #[cfg(test)]
        self.transport
            .whole_join_until(
                async {
                    self.transport.pause_after_response().await;
                    Ok(())
                },
                deadline,
            )
            .await?;
        let local = self.public_identity;
        let bootstrap = self
            .transport
            .whole_join_until(
                async move {
                    tokio::task::spawn_blocking(move || {
                        projection::validate_pairing_bootstrap(
                            response,
                            &verified.token,
                            verified.genesis_id,
                            local,
                        )
                    })
                    .await
                    .map_err(fault!(OnboardingError::InvalidBootstrap))?
                },
                deadline,
            )
            .await?;
        let person_id = bootstrap
            .pairing_person_id()
            .ok_or(OnboardingError::InvalidBootstrap)?;
        let state = Arc::clone(&self.state);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let state = pairing_state_until(&state, deadline)?;
            let (workspace, membership) =
                import_validated_bootstrap_locked(state, &bootstrap, Some(deadline), fault)?;
            Ok(DevicePairing {
                workspace,
                membership,
                person_id,
            })
        })
        .await
        .map_err(fault!(OnboardingError::UncertainStorageOutcome))?
    }

    async fn verify_pairing_invitation(
        &self,
        invitation: &DevicePairingInvitation,
        deadline: std::time::Instant,
    ) -> Result<crate::onboarding::transfer::VerifiedWorkspaceInvitation, OnboardingError> {
        let state = Arc::clone(&self.state);
        let invitation = invitation.clone();
        self.transport
            .whole_join_until(
                async move {
                    tokio::task::spawn_blocking(move || {
                        drop(pairing_state_until(&state, deadline)?);
                        invitation
                            .verified()
                            .map_err(|_| OnboardingError::InvalidInput)
                    })
                    .await
                    .map_err(fault!(OnboardingError::UncertainStorageOutcome))?
                },
                deadline,
            )
            .await
    }
}

fn lock_pairing_state(
    state: &Mutex<RuntimeState>,
) -> Result<std::sync::MutexGuard<'_, RuntimeState>, OnboardingError> {
    let state = state
        .lock()
        .map_err(|_| OnboardingError::UncertainStorageOutcome)?;
    if state.poisoned {
        return Err(OnboardingError::UncertainStorageOutcome);
    }
    Ok(state)
}

fn pairing_state_until(
    state: &Mutex<RuntimeState>,
    deadline: std::time::Instant,
) -> Result<std::sync::MutexGuard<'_, RuntimeState>, OnboardingError> {
    let state = crate::blocking::lock_until(state, deadline).map_err(|error| match error {
        crate::blocking::LockUntilError::Timeout => OnboardingError::Timeout,
        crate::blocking::LockUntilError::Poisoned => OnboardingError::UncertainStorageOutcome,
    })?;
    if state.poisoned {
        return Err(OnboardingError::UncertainStorageOutcome);
    }
    Ok(state)
}

fn maintain_pairing_state(state: &mut RuntimeState, now: i64) -> Result<(), OnboardingError> {
    replication::maintain_and_publish(state, now).map_err(|error| match error {
        MembershipError::Storage(StorageError::UncertainOutcome) => {
            OnboardingError::UncertainStorageOutcome
        }
        _ => fault!(OnboardingError::LocalConflict)(error),
    })
}

fn mark_uncertain<T>(
    state: &mut RuntimeState,
    result: Result<T, OnboardingError>,
) -> Result<T, OnboardingError> {
    if matches!(result, Err(OnboardingError::UncertainStorageOutcome)) {
        state.poisoned = true;
    }
    result
}

pub(crate) fn respond_to_pairing(
    state: &Mutex<RuntimeState>,
    peer: PublicIdentity,
    request: PairingRequest,
) -> Result<Vec<u8>, OnboardingError> {
    respond_to_pairing_with_fault(state, peer, request, |_| Ok(()))
}

fn respond_to_pairing_with_fault(
    state: &Mutex<RuntimeState>,
    peer: PublicIdentity,
    request: PairingRequest,
    fault: impl FnMut(RedemptionBoundary) -> Result<(), StorageError>,
) -> Result<Vec<u8>, OnboardingError> {
    let mut state = lock_pairing_state(state)?;
    let now = state.clock.now_unix_ms();
    maintain_pairing_state(&mut state, now)?;
    let workspace = request.token.workspace_id;
    let RuntimeState {
        connection,
        secret_key,
        ..
    } = &mut *state;
    let result = pairing::redeem(connection, secret_key, peer, request, now, fault);
    let export = mark_uncertain(&mut state, result)?;
    if let Some((projection, applied)) = export.applied {
        state.memberships.insert(workspace, projection);
        replication::after_membership_applied(&mut state, &applied);
    }
    Ok(export.response)
}

#[cfg(test)]
mod tests;
