//! Script only a real authorized holder's response, not its identity or gate.
//! A second Endpoint with the same key is unsuitable: Iroh can choose either
//! authenticated path and accidentally deliver honest bytes during a fault case.
use super::*;
#[derive(Clone, Copy, Debug)]
pub(crate) enum Response {
    Offset,
    Size,
    FrameSize,
    Fragmented,
    Truncated,
    Extended,
    Corrupt,
    Valid,
    Silent,
}
#[expect(
    clippy::too_many_arguments,
    reason = "fault injection keeps the real holder's admitted request, source and work lease"
)]
pub(super) async fn respond(
    send: &mut iroh::endpoint::SendStream,
    recv: &mut iroh::endpoint::RecvStream,
    services: &BlobServices,
    peer: PublicIdentity,
    request: Request,
    mut source: std::fs::File,
    work: &Arc<SessionWork>,
    response: Response,
) -> Result<(), BlobError> {
    if matches!(response, Response::Silent) {
        return std::future::pending().await;
    }
    let total = format::encoded_size(request.blob.size)?;
    assert!(
        total as usize + 8 <= services.limits.frame_bytes,
        "adversarial fixture is one small frame"
    );
    let offset = request.offset;
    let encoded = services
        .call(work, move |receiver, _| {
            check(receiver, peer, &request)?;
            let mut bytes = Vec::new();
            source.read_to_end(&mut bytes)?;
            Ok(bytes)
        })
        .await?;
    let mut have = vec![2];
    have.extend_from_slice(&(total + u64::from(matches!(response, Response::Size))).to_be_bytes());
    have.extend_from_slice(&offset.to_be_bytes());
    have.extend_from_slice(&(total - offset).to_be_bytes());
    write_packet(send, &have).await?;
    if matches!(response, Response::FrameSize) {
        send.write_all(&((services.limits.frame_bytes + 1) as u32).to_be_bytes())
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
    } else if matches!(response, Response::Fragmented) {
        let middle = encoded.len() / 2;
        for (at, data) in [
            (offset, &encoded[..middle]),
            (offset + middle as u64, &encoded[middle..]),
        ] {
            let mut frame = at.to_be_bytes().to_vec();
            frame.extend_from_slice(data);
            write_packet(send, &frame).await?;
        }
    } else {
        let mut frame = (offset + u64::from(matches!(response, Response::Offset)))
            .to_be_bytes()
            .to_vec();
        frame.extend_from_slice(&encoded);
        if matches!(response, Response::Corrupt) {
            *frame.last_mut().unwrap() ^= 1;
        }
        if matches!(response, Response::Truncated) {
            send.write_all(&(frame.len() as u32).to_be_bytes())
                .await
                .map_err(crate::diag::fault!(BlobError::Closed))?;
            send.write_all(&frame[..frame.len() - 1])
                .await
                .map_err(crate::diag::fault!(BlobError::Closed))?;
        } else {
            write_packet(send, &frame).await?;
        }
        if matches!(response, Response::Extended) {
            send.write_all(&[0])
                .await
                .map_err(crate::diag::fault!(BlobError::Closed))?;
        }
    }
    send.finish()
        .map_err(crate::diag::fault!(BlobError::Closed))?;
    let _ack = read_packet(recv, 1).await?;
    Ok(())
}
