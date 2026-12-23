//! Core commands for pairing a fresh Installation to an existing Person.

use super::*;
use crate::membership::projection::{self, ImportBoundary, RedemptionBoundary, pairing};
use crate::onboarding::wire::{PairingRequest, PairingRequestAction};
use crate::{
    DevicePairing, DevicePairingInvitation, OnboardingError, PairingClaimId, PendingDevicePairing,
};

impl CoreRuntime {
    /// Issues a copyable pairing offer as a current device of the local Person.
    /// The offer does not admit any Installation and expires in 15 minutes.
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
                now.saturating_add(INVITATION_LIFETIME_MS),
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

    /// Presents this Installation's authenticated identity for review on the issuing device.
    /// A successful claim grants no Workspace membership or bootstrap.
    pub async fn claim_device_pairing(
        &self,
        invitation: &DevicePairingInvitation,
    ) -> Result<(), OnboardingError> {
        let deadline = std::time::Instant::now() + crate::onboarding::transport::WHOLE_JOIN_TIMEOUT;
        let permit = self.transport.begin_outbound().await?;
        let verified = self.verify_pairing_invitation(invitation, deadline).await?;
        self.transport
            .whole_join_until(
                crate::onboarding::client::pair_device(
                    &self.transport,
                    &permit,
                    verified,
                    PairingRequestAction::Claim,
                ),
                deadline,
            )
            .await?;
        Ok(())
    }

    /// Returns pending claims to their issuing device only, without exposing bearer material.
    pub fn pending_device_pairings(
        &self,
        workspace: WorkspaceId,
    ) -> Result<Vec<PendingDevicePairing>, OnboardingError> {
        let mut state = lock_pairing_state(&self.state)?;
        let now = self.clock.now_unix_ms();
        maintain_pairing_state(&mut state, now)?;
        let projection = state
            .memberships
            .get(&workspace)
            .ok_or(OnboardingError::LocalConflict)?;
        pairing::pending(&state.connection, projection, self.public_identity, now)
    }

    /// Attaches the authenticated device from this exact claim to the issuer's Person.
    /// The label is bounded presentation metadata, not proof of identity.
    pub fn approve_device_pairing(
        &self,
        workspace: WorkspaceId,
        claim: PairingClaimId,
        label: &str,
    ) -> Result<(), OnboardingError> {
        self.decide_device_pairing(workspace, claim, pairing::Decision::Approve(label), |_| {
            Ok(())
        })
    }

    /// Declines this exact claim. Neither the claimant nor a different Installation can reuse it.
    pub fn decline_device_pairing(
        &self,
        workspace: WorkspaceId,
        claim: PairingClaimId,
    ) -> Result<(), OnboardingError> {
        self.decide_device_pairing(workspace, claim, pairing::Decision::Decline, |_| Ok(()))
    }

    pub(super) fn decide_device_pairing(
        &self,
        workspace: WorkspaceId,
        claim: PairingClaimId,
        decision: pairing::Decision<'_>,
        fault: impl FnMut(RedemptionBoundary) -> Result<(), StorageError>,
    ) -> Result<(), OnboardingError> {
        let _operation = self.transport.begin_pairing_decision()?;
        let mut state = lock_pairing_state(&self.state)?;
        let now = self.clock.now_unix_ms();
        maintain_pairing_state(&mut state, now)?;
        let RuntimeState {
            connection,
            secret_key,
            ..
        } = &mut *state;
        let result = pairing::decide(
            connection, secret_key, workspace, claim, decision, now, fault,
        );
        if let Some((projection, applied)) = mark_uncertain(&mut state, result)? {
            state.memberships.insert(workspace, projection);
            replication::after_membership_applied(&mut state, &applied);
        }
        Ok(())
    }

    /// Imports the approved attachment and Workspace atomically. An exact retry by this
    /// Installation can confirm a prior import after reopening, but cannot restore revocation.
    pub async fn complete_device_pairing(
        &self,
        invitation: &DevicePairingInvitation,
    ) -> Result<DevicePairing, OnboardingError> {
        self.complete_device_pairing_inner(invitation, |_| Ok(()))
            .await
    }

    pub(super) async fn complete_device_pairing_inner(
        &self,
        invitation: &DevicePairingInvitation,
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
                    PairingRequestAction::Complete,
                ),
                deadline,
            )
            .await?
            .ok_or(OnboardingError::InvalidBootstrap)?;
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
    let mut state = lock_pairing_state(state)?;
    let now = state.clock.now_unix_ms();
    maintain_pairing_state(&mut state, now)?;
    let local = PublicIdentity(state.secret_key.public());
    let result = pairing::respond(&mut state.connection, local, peer, request, now);
    mark_uncertain(&mut state, result)
}

#[cfg(test)]
mod tests;
