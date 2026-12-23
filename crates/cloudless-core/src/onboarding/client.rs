use std::sync::Arc;

use super::transfer::VerifiedWorkspaceInvitation;
use super::transport::{OutboundPermit, Transport};
use super::wire::{
    JoinRequest, MAX_ERROR_BODY_BYTES, MAX_RESPONSE_BODY_BYTES, PAIRING_ACK_FRAME, PairingRequest,
    PairingRequestAction, SuccessResponse, decode_error, decode_success, encode_pairing_request,
    encode_request,
};
use crate::OnboardingError;
use crate::invitation::VerifiedInvitationClaim;

pub(crate) async fn join(
    transport: &Arc<Transport>,
    permit: &OutboundPermit,
    invitation: VerifiedWorkspaceInvitation,
    claim: VerifiedInvitationClaim,
) -> Result<SuccessResponse, OnboardingError> {
    let request =
        encode_request(&JoinRequest { claim }).map_err(|_| OnboardingError::InvalidInput)?;
    let frame = exchange(
        transport,
        permit,
        invitation,
        request,
        MAX_RESPONSE_BODY_BYTES,
    )
    .await?;
    decode_bootstrap(transport, frame)
}

pub(crate) async fn pair_device(
    transport: &Arc<Transport>,
    permit: &OutboundPermit,
    invitation: VerifiedWorkspaceInvitation,
    action: PairingRequestAction,
) -> Result<Option<SuccessResponse>, OnboardingError> {
    let request = encode_pairing_request(&PairingRequest {
        token: invitation.token.clone(),
        genesis: invitation.genesis_id,
        action,
    })
    .map_err(|_| OnboardingError::InvalidInput)?;
    let limit = match action {
        PairingRequestAction::Claim => MAX_ERROR_BODY_BYTES,
        PairingRequestAction::Complete => MAX_RESPONSE_BODY_BYTES,
    };
    let frame = exchange(transport, permit, invitation, request, limit).await?;
    match action {
        PairingRequestAction::Claim if frame == PAIRING_ACK_FRAME => Ok(None),
        PairingRequestAction::Claim => Err(response_error(&frame)),
        PairingRequestAction::Complete => decode_bootstrap(transport, frame).map(Some),
    }
}

async fn exchange(
    transport: &Arc<Transport>,
    permit: &OutboundPermit,
    invitation: VerifiedWorkspaceInvitation,
    request: Vec<u8>,
    limit: usize,
) -> Result<Vec<u8>, OnboardingError> {
    let expected_peer = invitation.token.inviter.as_public_key();
    if invitation.endpoint_addr.id != expected_peer {
        return Err(OnboardingError::Authentication);
    }
    let connection = transport.connect(invitation.endpoint_addr, permit).await?;
    if connection.remote_id() != expected_peer {
        return Err(OnboardingError::Authentication);
    }
    let (mut send, mut receive) = transport
        .response_io(async {
            connection
                .open_bi()
                .await
                .map_err(|_| OnboardingError::Authentication)
        })
        .await?;
    transport
        .response_io(async {
            send.write_all(&request)
                .await
                .map_err(|_| OnboardingError::Authentication)?;
            send.finish().map_err(|_| OnboardingError::Authentication)?;
            receive
                .read_to_end(limit + 4)
                .await
                .map_err(|_| OnboardingError::Overload)
        })
        .await
}

fn decode_bootstrap(
    #[cfg_attr(not(test), allow(unused_variables))] transport: &Transport,
    #[allow(unused_mut)] mut frame: Vec<u8>,
) -> Result<SuccessResponse, OnboardingError> {
    #[cfg(test)]
    transport.alter_received_bootstrap(&mut frame);
    decode_success(&frame).map_err(|_| response_error(&frame))
}

fn response_error(frame: &[u8]) -> OnboardingError {
    decode_error(frame).map_or(OnboardingError::InvalidBootstrap, |response| response.error)
}
