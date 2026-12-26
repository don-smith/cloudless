//! The issuer's pairing offer and its single atomic attachment commit.

use super::*;
use crate::OnboardingError;
use crate::invitation::InvitationKind;
use crate::onboarding::wire::PairingRequest;

// Open offers consume a slot through expiry. Spent offers are bounded by the
// Workspace's canonical operation limit.
const MAX_OPEN_OFFERS: i64 = 32;
const STORAGE: OnboardingError = OnboardingError::LocalConflict;

struct Offer {
    issuer: PublicIdentity,
    group: MembershipOperationId,
    expires_at: i64,
    redemption: Option<(PublicIdentity, MembershipOperationId)>,
}

type OfferRow = (Vec<u8>, Vec<u8>, i64, Option<Vec<u8>>, Option<Vec<u8>>);

pub(crate) struct PairingExport {
    pub(crate) applied: Option<(WorkspaceProjection, AppliedMembership)>,
    pub(crate) response: Vec<u8>,
}

fn identity(bytes: &[u8]) -> Result<PublicIdentity, OnboardingError> {
    PublicIdentity::from_bytes(fixed(bytes).map_err(|_| STORAGE)?).map_err(|_| STORAGE)
}

fn operation(bytes: &[u8]) -> Result<MembershipOperationId, OnboardingError> {
    operation_id(bytes).map_err(|_| STORAGE)
}

fn read_offer(
    connection: &Connection,
    workspace: WorkspaceId,
    id: Hash,
) -> Result<Offer, OnboardingError> {
    let row: Option<OfferRow> = connection
        .query_row(
            "SELECT issuer, person_group, expires_at_unix_ms, recipient, attachment
         FROM device_pairing_offers WHERE workspace_id=?1 AND token_id=?2",
            params![workspace.as_bytes().as_slice(), id.as_bytes().as_slice()],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()
        .map_err(crate::diag::fault!(STORAGE))?;
    let (issuer, group, expires_at, recipient, attachment) = row.ok_or(OnboardingError::Expired)?;
    let redemption = match (recipient, attachment) {
        (None, None) => None,
        (Some(recipient), Some(attachment)) => {
            Some((identity(&recipient)?, operation(&attachment)?))
        }
        _ => return Err(STORAGE),
    };
    Ok(Offer {
        issuer: identity(&issuer)?,
        group: operation(&group)?,
        expires_at,
        redemption,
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

/// Confirms the exact operation supplies the device's effective admission.
/// Authenticated causal replay has already checked the issuer at attachment time.
pub(super) fn require_attachment(
    projection: &WorkspaceProjection,
    attachment: MembershipOperationId,
    issuer: PublicIdentity,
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
    if operation.author != issuer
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

pub(crate) fn redeem(
    connection: &mut Connection,
    secret: &SecretKey,
    peer: PublicIdentity,
    request: PairingRequest,
    now: i64,
    mut fault: impl FnMut(RedemptionBoundary) -> Result<(), StorageError>,
) -> Result<PairingExport, OnboardingError> {
    let PairingRequest {
        token,
        genesis,
        label,
    } = request;
    let issuer = identity(secret.public().as_bytes())?;
    if token.kind != InvitationKind::Device
        || token.inviter != issuer
        || token.issued_at_unix_ms > now
    {
        return Err(OnboardingError::Authentication);
    }
    let workspace = token.workspace_id;
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(crate::diag::fault!(STORAGE))?;
    let offer = read_offer(&transaction, workspace, token.id)?;
    if offer.expires_at != token.expires_at_unix_ms {
        return Err(OnboardingError::Authentication);
    }
    if let Some((recipient, _)) = offer.redemption {
        if recipient != peer {
            return Err(OnboardingError::AlreadyUsed);
        }
    } else if offer.expires_at <= now {
        return Err(OnboardingError::Expired);
    }
    let durable = load_and_replay(&transaction).map_err(crate::diag::fault!(STORAGE))?;
    verify_transition_evidence(&transaction, &durable).map_err(crate::diag::fault!(STORAGE))?;
    let projection = durable.get(&workspace).ok_or(STORAGE)?;
    if projection.genesis_id != genesis {
        return Err(OnboardingError::Authentication);
    }
    current_issuer(projection, &offer, issuer)?;
    if let Some((_, attachment)) = offer.redemption {
        require_attachment(projection, attachment, issuer, peer, Some(offer.group))?;
        let response = encode_current_bootstrap_with_limits(
            &transaction,
            projection,
            attachment,
            BootstrapLimits::CURRENT,
        )
        .map_err(map_membership)?;
        return Ok(PairingExport {
            applied: None,
            response,
        });
    }
    if projection.has_membership_history(peer) {
        return Err(OnboardingError::AdmissionNoLongerCurrent);
    }
    let envelope = MembershipEnvelope::sign(
        secret,
        workspace,
        now,
        MembershipAction::AttachDevice {
            group: offer.group,
            device: peer,
            label,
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
    require_attachment(&candidate, envelope.id, issuer, peer, Some(offer.group))?;
    persist_candidate_rows(&transaction, &envelope, &candidate).map_err(map_membership)?;
    let response = encode_current_bootstrap_with_limits(
        &transaction,
        &candidate,
        envelope.id,
        BootstrapLimits::CURRENT,
    )
    .map_err(map_membership)?;
    transaction
        .execute(
            "UPDATE device_pairing_offers SET recipient=?1, attachment=?2 WHERE token_id=?3",
            params![
                peer.as_bytes().as_slice(),
                envelope.id.as_bytes().as_slice(),
                token.id.as_bytes().as_slice()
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
    Ok(PairingExport {
        applied: Some((candidate, applied)),
        response,
    })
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
