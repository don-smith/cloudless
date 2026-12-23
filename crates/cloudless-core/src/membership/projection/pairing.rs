//! The issuer's pairing offer and its single atomic attachment commit.

use super::*;
use crate::onboarding::wire::{PAIRING_ACK_FRAME, PairingRequest, PairingRequestAction};
use crate::{OnboardingError, PairingClaimId, PendingDevicePairing};

// Uncompleted offers consume a slot through expiry, including declined offers.
// Completed offers are bounded by the Workspace's canonical operation limit.
const MAX_OPEN_OFFERS: i64 = 32;
const STORAGE: OnboardingError = OnboardingError::LocalConflict;

struct Offer {
    issuer: PublicIdentity,
    group: MembershipOperationId,
    expires_at: i64,
    claimant: Option<PublicIdentity>,
    declined: bool,
    attachment: Option<MembershipOperationId>,
}

type OfferRow = (
    Vec<u8>,
    Vec<u8>,
    i64,
    Option<Vec<u8>>,
    bool,
    Option<Vec<u8>>,
);

fn identity(bytes: &[u8]) -> Result<PublicIdentity, OnboardingError> {
    PublicIdentity::from_bytes(fixed(bytes).map_err(|_| STORAGE)?).map_err(|_| STORAGE)
}

fn operation(bytes: &[u8]) -> Result<MembershipOperationId, OnboardingError> {
    operation_id(bytes).map_err(|_| STORAGE)
}

fn read_offer(
    connection: &Connection,
    workspace: WorkspaceId,
    id: PairingClaimId,
) -> Result<Offer, OnboardingError> {
    let row: Option<OfferRow> = connection
        .query_row(
            "SELECT issuer, person_group, expires_at_unix_ms, claimant, declined, attachment
         FROM device_pairing_offers WHERE workspace_id=?1 AND token_id=?2",
            params![workspace.as_bytes().as_slice(), id.as_bytes().as_slice()],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(crate::diag::fault!(STORAGE))?;
    let (issuer, group, expires_at, claimant, declined, attachment) =
        row.ok_or(OnboardingError::Expired)?;
    Ok(Offer {
        issuer: identity(&issuer)?,
        group: operation(&group)?,
        expires_at,
        claimant: claimant.as_deref().map(identity).transpose()?,
        declined,
        attachment: attachment.as_deref().map(operation).transpose()?,
    })
}

fn current_issuer(
    projection: &WorkspaceProjection,
    offer: &Offer,
    local: PublicIdentity,
) -> Result<(), OnboardingError> {
    if offer.issuer != local {
        return Err(OnboardingError::Authentication);
    }
    if projection.person_group(local) != Some(offer.group) {
        return Err(OnboardingError::AdmissionNoLongerCurrent);
    }
    Ok(())
}

pub(crate) fn issue(
    connection: &mut Connection,
    projection: &WorkspaceProjection,
    token: &VerifiedInvitationToken,
) -> Result<(), OnboardingError> {
    let issuer = token.inviter;
    let group = projection
        .person_group(issuer)
        .ok_or(OnboardingError::Authentication)?;
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(crate::diag::fault!(STORAGE))?;
    transaction
        .execute(
            "DELETE FROM device_pairing_offers WHERE attachment IS NULL AND expires_at_unix_ms<=?1",
            [token.issued_at_unix_ms],
        )
        .map_err(crate::diag::fault!(STORAGE))?;
    let open: i64 = transaction
        .query_row(
            "SELECT COUNT(*) FROM device_pairing_offers WHERE attachment IS NULL",
            [],
            |row| row.get(0),
        )
        .map_err(crate::diag::fault!(STORAGE))?;
    if open >= MAX_OPEN_OFFERS {
        return Err(OnboardingError::Overload);
    }
    transaction.execute(
        "INSERT INTO device_pairing_offers (token_id, workspace_id, issuer, person_group, expires_at_unix_ms)
         VALUES (?1,?2,?3,?4,?5)",
        params![token.id.as_bytes().as_slice(), token.workspace_id.as_bytes().as_slice(),
            issuer.as_bytes().as_slice(), group.as_bytes().as_slice(), token.expires_at_unix_ms],
    ).map_err(crate::diag::fault!(STORAGE))?;
    transaction.commit().map_err(crate::diag::fault!(
        OnboardingError::UncertainStorageOutcome
    ))
}

pub(crate) fn pending(
    connection: &Connection,
    projection: &WorkspaceProjection,
    issuer: PublicIdentity,
    now: i64,
) -> Result<Vec<PendingDevicePairing>, OnboardingError> {
    let group = projection
        .person_group(issuer)
        .ok_or(OnboardingError::Authentication)?;
    let mut query = connection.prepare(
        "SELECT token_id, claimant, expires_at_unix_ms FROM device_pairing_offers
         WHERE workspace_id=?1 AND issuer=?2 AND person_group=?3 AND expires_at_unix_ms>?4
         AND claimant IS NOT NULL AND declined=0 AND attachment IS NULL ORDER BY expires_at_unix_ms, token_id",
    ).map_err(crate::diag::fault!(STORAGE))?;
    let rows = query
        .query_map(
            params![
                projection.workspace_id.as_bytes().as_slice(),
                issuer.as_bytes().as_slice(),
                group.as_bytes().as_slice(),
                now
            ],
            |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .map_err(crate::diag::fault!(STORAGE))?;
    rows.map(|row| {
        let (id, device, expires_at_unix_ms) = row.map_err(crate::diag::fault!(STORAGE))?;
        Ok(PendingDevicePairing {
            id: PairingClaimId::from_bytes(fixed(&id).map_err(|_| STORAGE)?),
            device: identity(&device)?,
            expires_at_unix_ms,
        })
    })
    .collect()
}

pub(crate) fn respond(
    connection: &mut Connection,
    local: PublicIdentity,
    peer: PublicIdentity,
    request: PairingRequest,
    now: i64,
) -> Result<Vec<u8>, OnboardingError> {
    let PairingRequest {
        token,
        genesis,
        action,
    } = request;
    if token.inviter != local || token.issued_at_unix_ms > now {
        return Err(OnboardingError::Authentication);
    }
    let workspace = token.workspace_id;
    let id = PairingClaimId::from_bytes(*token.id.as_bytes());
    let behavior = match action {
        PairingRequestAction::Claim => TransactionBehavior::Immediate,
        PairingRequestAction::Complete => TransactionBehavior::Deferred,
    };
    let transaction = connection
        .transaction_with_behavior(behavior)
        .map_err(crate::diag::fault!(STORAGE))?;
    let offer = read_offer(&transaction, workspace, id)?;
    if let Some(claimant) = offer.claimant
        && claimant != peer
    {
        return Err(OnboardingError::AlreadyUsed);
    }
    if offer.declined {
        return Err(OnboardingError::PairingDeclined);
    }
    if offer.attachment.is_none() && offer.expires_at <= now {
        return Err(OnboardingError::Expired);
    }
    let durable = load_and_replay(&transaction).map_err(crate::diag::fault!(STORAGE))?;
    let projection = durable.get(&workspace).ok_or(STORAGE)?;
    if projection.genesis_id != genesis {
        return Err(OnboardingError::Authentication);
    }
    current_issuer(projection, &offer, local)?;
    if let Some(attachment) = offer.attachment {
        require_attachment(projection, attachment, local, peer, Some(offer.group))?;
        return match action {
            PairingRequestAction::Claim => Ok(PAIRING_ACK_FRAME.to_vec()),
            PairingRequestAction::Complete => encode_current_bootstrap_with_limits(
                &transaction,
                projection,
                attachment,
                BootstrapLimits::CURRENT,
            )
            .map_err(map_membership),
        };
    }
    if projection.has_membership_history(peer) {
        return Err(OnboardingError::AdmissionNoLongerCurrent);
    }
    if action == PairingRequestAction::Complete {
        return Err(if offer.claimant.is_some() {
            OnboardingError::PairingPending
        } else {
            OnboardingError::InvalidInput
        });
    }
    if offer.claimant.is_none() {
        transaction
            .execute(
                "UPDATE device_pairing_offers SET claimant=?1 WHERE token_id=?2",
                params![peer.as_bytes().as_slice(), id.as_bytes().as_slice()],
            )
            .map_err(crate::diag::fault!(STORAGE))?;
        transaction.commit().map_err(crate::diag::fault!(
            OnboardingError::UncertainStorageOutcome
        ))?;
    }
    Ok(PAIRING_ACK_FRAME.to_vec())
}

/// Confirms the exact operation supplies the device's effective admission.
/// Authenticated causal replay has already checked the approver at attachment time.
pub(super) fn require_attachment(
    projection: &WorkspaceProjection,
    attachment: MembershipOperationId,
    approver: PublicIdentity,
    device: PublicIdentity,
    expected_group: Option<MembershipOperationId>,
) -> Result<MembershipOperationId, OnboardingError> {
    let operation = projection
        .operations
        .get(&attachment)
        .ok_or(OnboardingError::InvalidBootstrap)?;
    let MembershipAction::AttachDevice {
        group,
        device: attached,
        ..
    } = operation.action
    else {
        return Err(OnboardingError::InvalidBootstrap);
    };
    if operation.author != approver
        || attached != device
        || expected_group.is_some_and(|expected| expected != group)
    {
        return Err(OnboardingError::InvalidBootstrap);
    }
    if projection.current_installation_admission(device) != Some(attachment) {
        return Err(OnboardingError::AdmissionNoLongerCurrent);
    }
    Ok(group)
}

pub(crate) enum Decision<'a> {
    Approve(&'a str),
    Decline,
}

pub(crate) fn decide(
    connection: &mut Connection,
    secret: &SecretKey,
    workspace: WorkspaceId,
    claim_id: PairingClaimId,
    decision: Decision<'_>,
    now: i64,
    mut fault: impl FnMut(RedemptionBoundary) -> Result<(), StorageError>,
) -> Result<Option<(WorkspaceProjection, AppliedMembership)>, OnboardingError> {
    let issuer = identity(secret.public().as_bytes())?;
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(crate::diag::fault!(STORAGE))?;
    let offer = read_offer(&transaction, workspace, claim_id)?;
    let durable = load_and_replay(&transaction).map_err(crate::diag::fault!(STORAGE))?;
    let projection = durable.get(&workspace).ok_or(STORAGE)?;
    current_issuer(projection, &offer, issuer)?;
    if offer.attachment.is_some() {
        return Err(OnboardingError::AlreadyUsed);
    }
    if offer.declined {
        return Err(OnboardingError::PairingDeclined);
    }
    if offer.expires_at <= now {
        return Err(OnboardingError::Expired);
    }
    let claimant = offer.claimant.ok_or(OnboardingError::InvalidInput)?;
    let Decision::Approve(label) = decision else {
        transaction
            .execute(
                "UPDATE device_pairing_offers SET declined=1 WHERE token_id=?1",
                [claim_id.as_bytes().as_slice()],
            )
            .map_err(crate::diag::fault!(STORAGE))?;
        transaction.commit().map_err(crate::diag::fault!(
            OnboardingError::UncertainStorageOutcome
        ))?;
        return Ok(None);
    };
    if projection.has_membership_history(claimant) {
        return Err(OnboardingError::AdmissionNoLongerCurrent);
    }
    let envelope = MembershipEnvelope::sign(
        secret,
        workspace,
        now,
        MembershipAction::AttachDevice {
            group: offer.group,
            device: claimant,
            label: label.to_owned(),
        },
        projection.heads(),
    )
    .map_err(|_| OnboardingError::InvalidInput)?;
    let context =
        dependency_context(&transaction, projection, &envelope).map_err(map_membership)?;
    validate_context(&envelope, workspace, projection.genesis_id, &context, now)
        .map_err(map_membership)?;
    let mut operations = projection.operations.clone();
    operations.insert(envelope.id, envelope.clone());
    let candidate = replay(
        workspace,
        projection.creator,
        projection.genesis_id,
        operations,
    )
    .map_err(map_membership)?;
    require_attachment(&candidate, envelope.id, issuer, claimant, Some(offer.group))?;
    persist_candidate_rows(&transaction, &envelope, &candidate).map_err(map_membership)?;
    encode_current_bootstrap_with_limits(
        &transaction,
        &candidate,
        envelope.id,
        BootstrapLimits::CURRENT,
    )
    .map_err(map_membership)?;
    transaction
        .execute(
            "UPDATE device_pairing_offers SET attachment=?1 WHERE token_id=?2",
            params![
                envelope.id.as_bytes().as_slice(),
                claim_id.as_bytes().as_slice()
            ],
        )
        .map_err(crate::diag::fault!(STORAGE))?;
    fault(RedemptionBoundary::BeforeCommit).map_err(crate::diag::fault!(STORAGE))?;
    transaction.commit().map_err(crate::diag::fault!(
        OnboardingError::UncertainStorageOutcome
    ))?;
    fault(RedemptionBoundary::AfterCommit).map_err(crate::diag::fault!(
        OnboardingError::UncertainStorageOutcome
    ))?;
    let applied = applied_result(&candidate, &envelope, Some(projection), false);
    Ok(Some((candidate, applied)))
}

fn map_membership(error: MembershipError) -> OnboardingError {
    match error {
        MembershipError::DecodeLimit => OnboardingError::Overload,
        MembershipError::Storage(StorageError::UncertainOutcome) => {
            OnboardingError::UncertainStorageOutcome
        }
        MembershipError::Storage(_) => crate::diag::fault!(STORAGE)(error),
        _ => OnboardingError::InvalidInput,
    }
}
