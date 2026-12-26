use std::sync::Arc;

use iroh::endpoint::ReadToEndError;

use super::transfer::VerifiedWorkspaceInvitation;
use super::transport::{OutboundPermit, Transport};
use super::wire::{
    JoinRequest, MAX_RESPONSE_BODY_BYTES, PairingRequest, SuccessResponse, decode_error,
    decode_success, encode_pairing_request, encode_request,
};
use crate::OnboardingError;
use crate::invitation::{InvitationKind, VerifiedInvitationClaim};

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
    label: &str,
) -> Result<SuccessResponse, OnboardingError> {
    crate::membership::envelope::validate_device_label(label)
        .map_err(|_| OnboardingError::InvalidInput)?;
    let request = encode_pairing_request(&PairingRequest {
        token: invitation.token.clone(),
        genesis: invitation.genesis_id,
        label: label.to_owned(),
    })
    .map_err(|_| OnboardingError::InvalidInput)?;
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
    let kind = invitation.token.kind;
    let connection = transport.connect(invitation.endpoint_addr, permit).await?;
    if connection.remote_id() != expected_peer {
        return Err(OnboardingError::Authentication);
    }
    let stream_error = match kind {
        InvitationKind::Person => OnboardingError::Authentication,
        InvitationKind::Device => OnboardingError::ConnectionInterrupted,
    };
    let (mut send, mut receive) = transport
        .response_io(async { connection.open_bi().await.map_err(|_| stream_error) })
        .await?;
    transport
        .response_io(async {
            send.write_all(&request).await.map_err(|_| stream_error)?;
            send.finish().map_err(|_| stream_error)?;
            receive
                .read_to_end(limit + 4)
                .await
                .map_err(|error| response_read_error(kind, error))
        })
        .await
}

fn response_read_error(kind: InvitationKind, error: ReadToEndError) -> OnboardingError {
    match (kind, error) {
        (InvitationKind::Device, ReadToEndError::Read(_)) => OnboardingError::ConnectionInterrupted,
        _ => OnboardingError::Overload,
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onboarding::wire::encode_error;

    /// Verifies: TEAM.SYS.TRANS-R05
    #[test]
    fn pairing_distinguishes_response_size_and_issuer_authentication_refusal() {
        assert_eq!(
            response_read_error(InvitationKind::Device, ReadToEndError::TooLong),
            OnboardingError::Overload,
        );
        assert_eq!(
            response_read_error(
                InvitationKind::Person,
                ReadToEndError::Read(iroh::endpoint::ReadError::ClosedStream),
            ),
            OnboardingError::Overload,
        );
        let refusal = response_error(&encode_error(OnboardingError::Authentication).unwrap());
        assert_eq!(refusal, OnboardingError::Authentication);
        assert!(!refusal.is_retryable());
    }
}
