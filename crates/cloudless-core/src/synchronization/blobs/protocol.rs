//! `cloudless/blobs/2`: one authorized encoded-byte range per bounded session.
//! Possession is never answered before current Installation and key-origin checks.
use super::*;
use crate::{
    PublicIdentity, WorkspaceId,
    network::{Network, ProtocolRegistration},
    synchronization::{
        LogSyncHandler, SessionGrant,
        limits::SessionLimits,
        peer_sessions::{PeerSessions, SessionWork},
    },
};
use iroh::{
    endpoint::Connection,
    protocol::{AcceptError, ProtocolHandler},
};
use std::{io::Read, sync::Arc};
use tokio::time::timeout;

#[cfg(any(test, feature = "test-hooks"))]
pub(crate) mod test_peer;

pub(crate) const ALPN: &[u8] = b"cloudless/blobs/2";
#[derive(Clone)]
pub(crate) struct Authority {
    pub(crate) grant: SessionGrant,
    pub(crate) key: ContentKey,
}
pub(crate) trait BlobReceiver: Send + Sync + 'static {
    fn authority(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<Authority, BlobError>;
    fn commit(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
        grant: SessionGrant,
        publish: &mut dyn FnMut() -> Result<(), BlobError>,
    ) -> Result<(), BlobError>;
    fn mismatch(&self, workspace: WorkspaceId, peer: PublicIdentity);
}
#[derive(Clone)]
pub(crate) struct BlobServices {
    pub(crate) receiver: Arc<dyn BlobReceiver>,
    pub(crate) store: Arc<BlobStore>,
    pub(crate) sessions: Arc<PeerSessions>,
    /// The same global/per-peer slots used by record and key sessions.
    pub(crate) admission: Arc<LogSyncHandler>,
    pub(crate) limits: SessionLimits,
    pub(crate) unreachable:
        Arc<std::sync::Mutex<std::collections::BTreeSet<(WorkspaceId, PublicIdentity)>>>,
    #[cfg(any(test, feature = "test-hooks"))]
    pub(crate) response: Arc<std::sync::Mutex<Option<test_peer::Response>>>,
}
impl BlobServices {
    async fn call<T: Send + 'static>(
        &self,
        work: &Arc<SessionWork>,
        f: impl FnOnce(&dyn BlobReceiver, &Arc<BlobStore>) -> Result<T, BlobError> + Send + 'static,
    ) -> Result<T, BlobError> {
        let receiver = Arc::clone(&self.receiver);
        let store = Arc::clone(&self.store);
        let work = Arc::clone(work);
        let lease = store.begin_work()?;
        tokio::task::spawn_blocking(move || {
            let (_work, _lease) = (work, lease);
            f(receiver.as_ref(), &store)
        })
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?
    }
}
struct Handler(BlobServices);
impl std::fmt::Debug for Handler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobHandler").finish_non_exhaustive()
    }
}
pub(crate) fn registration(services: BlobServices) -> ProtocolRegistration {
    (ALPN.to_vec(), Box::new(Handler(services)))
}

#[derive(Clone)]
struct Request {
    workspace: WorkspaceId,
    package: String,
    blob: BlobDescriptor,
    offset: u64,
    grant: SessionGrant,
}
impl Request {
    fn encode(&self) -> Vec<u8> {
        let mut b = vec![1];
        b.extend_from_slice(self.workspace.as_bytes());
        b.extend_from_slice(&(self.package.len() as u16).to_be_bytes());
        b.extend_from_slice(self.package.as_bytes());
        b.extend_from_slice(&self.blob.id.0);
        b.extend_from_slice(&self.blob.sha256);
        b.extend_from_slice(&self.blob.size.to_be_bytes());
        b.extend_from_slice(&self.offset.to_be_bytes());
        b.extend_from_slice(&self.grant.membership_version);
        b.extend_from_slice(&self.grant.content_key_id.unwrap_or([0; 32]));
        b
    }
    fn decode(bytes: &[u8]) -> Result<Self, BlobError> {
        fn decode(bytes: &[u8]) -> Option<Request> {
            let mut r = crate::encoding::ByteReader::new(bytes);
            if r.take_u8()? != 1 {
                return None;
            }
            let workspace = WorkspaceId::from_bytes(r.take_array()?);
            let len = u16::from_be_bytes(r.take_array()?) as usize;
            if len == 0 || len > 256 {
                return None;
            }
            let package = std::str::from_utf8(r.take(len)?).ok()?.to_owned();
            if !package.is_ascii() || crate::synchronization::is_reserved_record_scope(&package) {
                return None;
            }
            let blob = BlobDescriptor {
                id: BlobId(r.take_array()?),
                sha256: r.take_array()?,
                size: u64::from_be_bytes(r.take_array()?),
            };
            let offset = u64::from_be_bytes(r.take_array()?);
            let grant = SessionGrant {
                membership_version: r.take_array()?,
                content_key_id: Some(r.take_array()?),
            };
            r.finish()?;
            if offset > format::encoded_size(blob.size).ok()? {
                return None;
            }
            Some(Request {
                workspace,
                package,
                blob,
                offset,
                grant,
            })
        }
        decode(bytes).ok_or(BlobError::InvalidInput)
    }
}
fn check(
    receiver: &dyn BlobReceiver,
    peer: PublicIdentity,
    request: &Request,
) -> Result<Authority, BlobError> {
    let authority = receiver.authority(peer, request.workspace, &request.package)?;
    if authority.grant != request.grant {
        receiver.mismatch(request.workspace, peer);
        return Err(BlobError::NotAuthorized);
    }
    Ok(authority)
}
async fn write_packet(
    send: &mut iroh::endpoint::SendStream,
    bytes: &[u8],
) -> Result<(), BlobError> {
    send.write_all(&(bytes.len() as u32).to_be_bytes())
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?;
    send.write_all(bytes)
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))
}
async fn read_packet(
    recv: &mut iroh::endpoint::RecvStream,
    max: usize,
) -> Result<Vec<u8>, BlobError> {
    let mut size = [0; 4];
    recv.read_exact(&mut size)
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?;
    let size = u32::from_be_bytes(size) as usize;
    if size == 0 || size > max {
        return Err(BlobError::Integrity);
    }
    let mut data = vec![0; size];
    recv.read_exact(&mut data)
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?;
    Ok(data)
}
async fn eof(recv: &mut iroh::endpoint::RecvStream) -> Result<(), BlobError> {
    let mut extra = [0; 1];
    if recv
        .read(&mut extra)
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?
        .is_some()
    {
        Err(BlobError::Integrity)
    } else {
        Ok(())
    }
}

impl ProtocolHandler for Handler {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let peer = PublicIdentity::from_bytes(*connection.remote_id().as_bytes())
            .map_err(|_| AcceptError::from(std::io::Error::other("invalid blob peer")))?;
        let slot = match self.0.admission.take_slot(peer) {
            Ok(slot) => slot,
            Err((code, reason)) => {
                connection.close(code.into(), reason);
                return Ok(());
            }
        };
        let Some(work) = self.0.sessions.begin_work(slot) else {
            connection.close(1u8.into(), b"unavailable");
            return Ok(());
        };
        let mut cancel = self.0.sessions.subscribe(peer);
        let session = timeout(
            self.0.limits.session_timeout,
            serve(&connection, &self.0, peer, work),
        );
        tokio::select! {result=session=>{if !matches!(result,Ok(Ok(()))) {connection.close(4u8.into(),b"blob session ended");}}, ()=crate::synchronization::peer_sessions::cancelled(&mut cancel)=>{connection.close(5u8.into(),b"not authorized");}}
        Ok(())
    }
}
async fn serve(
    connection: &Connection,
    services: &BlobServices,
    peer: PublicIdentity,
    work: Arc<SessionWork>,
) -> Result<(), BlobError> {
    let (mut send, mut recv) = timeout(services.limits.hello_timeout, connection.accept_bi())
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?
        .map_err(crate::diag::fault!(BlobError::Closed))?;
    let bytes = timeout(
        services.limits.hello_timeout,
        read_packet(&mut recv, services.limits.hello_bytes),
    )
    .await
    .map_err(crate::diag::fault!(BlobError::Closed))??;
    let request = Request::decode(&bytes)?;
    // No distinction between wrong membership, key, origin and quarantined scope.
    let requested = request.clone();
    let source = services
        .call(&work, move |receiver, store| {
            let authority = check(receiver, peer, &requested)?;
            let scope =
                crate::synchronization::scope_digest(&requested.package, requested.workspace);
            let source =
                store.open_encoded(&authority.key, scope, requested.blob, requested.offset)?;
            check(receiver, peer, &requested)?;
            Ok(source)
        })
        .await;
    let mut source = match source {
        Ok(source) => source,
        Err(error) => {
            let tag = if error == BlobError::NotPresent { 1 } else { 0 };
            write_packet(&mut send, &[tag]).await?;
            send.finish()
                .map_err(crate::diag::fault!(BlobError::Closed))?;
            let _ack = read_packet(&mut recv, 1).await?;
            return Ok(());
        }
    };
    #[cfg(any(test, feature = "test-hooks"))]
    {
        let response = *services.response.lock().expect("test response lock");
        if let Some(response) = response {
            return test_peer::respond(
                &mut send, &mut recv, services, peer, request, source, &work, response,
            )
            .await;
        }
    }
    let total = format::encoded_size(request.blob.size)?;
    let payload = (total - request.offset).min(services.limits.operation_bytes as u64);
    let mut have = vec![2];
    have.extend_from_slice(&total.to_be_bytes());
    have.extend_from_slice(&request.offset.to_be_bytes());
    have.extend_from_slice(&payload.to_be_bytes());
    write_packet(&mut send, &have).await?;
    let mut offset = request.offset;
    let end = offset + payload;
    while offset < end {
        let requested = request.clone();
        let max = (end - offset).min((services.limits.frame_bytes - 8) as u64) as usize;
        let result = services
            .call(&work, move |receiver, _| {
                check(receiver, peer, &requested)?;
                let mut data = vec![0; max];
                source.read_exact(&mut data)?;
                Ok((source, data))
            })
            .await?;
        source = result.0;
        let mut frame = offset.to_be_bytes().to_vec();
        frame.extend_from_slice(&result.1);
        write_packet(&mut send, &frame).await?;
        offset += result.1.len() as u64;
    }
    send.finish()
        .map_err(crate::diag::fault!(BlobError::Closed))?;
    if read_packet(&mut recv, 1).await? != [1] {
        return Err(BlobError::Integrity);
    }
    eof(&mut recv).await
}

/// One peer pass is finite; a range cut at 8 MiB remains due without consuming
/// the generation. Missing or failing holders are remembered for this pass.
pub(crate) async fn fetch(
    network: &Network,
    services: &BlobServices,
    workspace: WorkspaceId,
    package: String,
    address: iroh_base::EndpointAddr,
    generation: i64,
    peers: Vec<PublicIdentity>,
) -> Result<bool, BlobError> {
    let peer = PublicIdentity::from_bytes(*address.id.as_bytes())
        .map_err(crate::diag::fault!(BlobError::InvalidInput))?;
    let services = services.clone();
    timeout(services.limits.session_timeout,network.run_outbound(BlobError::Capacity,move|endpoint,permit|async move{
        let work=services.sessions.begin_outbound_work(peer,permit).ok_or(BlobError::Capacity)?;
        let mut cancel=services.sessions.subscribe(peer);
        tokio::select!{result=fetch_body(endpoint,&services,workspace,package,address,generation,peers,work)=>result,()=crate::synchronization::peer_sessions::cancelled(&mut cancel)=>Err(BlobError::NotAuthorized)}
    })).await.map_err(crate::diag::fault!(BlobError::Closed))?
}
#[expect(
    clippy::too_many_arguments,
    reason = "one bounded blob peer pass carries its durable generation and admission lease"
)]
async fn fetch_body(
    endpoint: iroh::Endpoint,
    services: &BlobServices,
    workspace: WorkspaceId,
    package: String,
    address: iroh_base::EndpointAddr,
    generation: i64,
    peers: Vec<PublicIdentity>,
    work: Arc<SessionWork>,
) -> Result<bool, BlobError> {
    let peer = PublicIdentity::from_bytes(*address.id.as_bytes())
        .map_err(crate::diag::fault!(BlobError::InvalidInput))?;
    let scoped_package = package.clone();
    let (authority, download) = services
        .call(&work, move |receiver, store| {
            let authority = receiver.authority(peer, workspace, &scoped_package)?;
            let scope = crate::synchronization::scope_digest(&scoped_package, workspace);
            Ok((authority, store.next_download(scope, peer, generation)?))
        })
        .await?;
    let Some((download, download_lease)) = download else {
        return Ok(false);
    };
    let request = Request {
        workspace,
        package,
        blob: download.blob,
        offset: download.offset,
        grant: authority.grant,
    };
    let exchange = async {
        let connection = timeout(
            services.limits.connect_timeout,
            endpoint.connect(address, ALPN),
        )
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?
        .map_err(|error| {
            if crate::network::no_common_protocol(&error) {
                crate::diag::fault!(BlobError::Closed)(crate::OnboardingError::UpgradeRequired)
            } else {
                crate::diag::fault!(BlobError::Closed)(error)
            }
        })?;
        let (mut send, mut recv) = connection
            .open_bi()
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        write_packet(&mut send, &request.encode()).await?;
        let have = read_packet(&mut recv, 25).await?;
        if have == [0] {
            services.receiver.mismatch(workspace, peer);
            return Err(BlobError::NotAuthorized);
        }
        if have == [1] {
            eof(&mut recv).await?;
            write_packet(&mut send, &[1]).await?;
            send.finish()
                .map_err(crate::diag::fault!(BlobError::Closed))?;
            return Err(BlobError::NotPresent);
        }
        if have.len() != 25 || have[0] != 2 {
            return Err(BlobError::Integrity);
        }
        let total = u64::from_be_bytes(have[1..9].try_into().unwrap());
        let offset = u64::from_be_bytes(have[9..17].try_into().unwrap());
        let payload = u64::from_be_bytes(have[17..25].try_into().unwrap());
        if total != format::encoded_size(download.blob.size)?
            || offset != download.offset
            || payload != (total - offset).min(services.limits.operation_bytes as u64)
        {
            return Err(BlobError::Integrity);
        }
        let mut offset = offset;
        let end = offset + payload;
        while offset < end {
            let frame = read_packet(&mut recv, services.limits.frame_bytes).await?;
            if frame.len() <= 8
                || u64::from_be_bytes(frame[..8].try_into().unwrap()) != offset
                || frame.len() - 8 != ((end - offset) as usize).min(services.limits.frame_bytes - 8)
            {
                return Err(BlobError::Integrity);
            }
            let length = frame.len() - 8;
            let lease = Arc::clone(&download_lease);
            let requested = request.clone();
            services
                .call(&work, move |receiver, store| {
                    let _lease = lease;
                    check(receiver, peer, &requested)?;
                    store.receive_frame(download, offset, &frame[8..])
                })
                .await?;
            offset += length as u64;
        }
        // Refuse extension/truncation before any promotion.
        eof(&mut recv).await?;
        if offset == total {
            let lease = Arc::clone(&download_lease);
            let requested = request.clone();
            services
                .call(&work, move |receiver, store| {
                    let _lease = lease;
                    let authority = check(receiver, peer, &requested)?;
                    store.promote_download(&authority.key, download, |publish| {
                        receiver.commit(
                            peer,
                            workspace,
                            &requested.package,
                            requested.grant,
                            publish,
                        )
                    })?;
                    store.cleanup_downloads()
                })
                .await?;
        }
        write_packet(&mut send, &[1]).await?;
        send.finish()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        Ok(())
    };
    let cancelled = async {
        loop {
            let changed = services.store.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if services
                .call(&work, move |_, store| store.download_cancelled(download))
                .await?
            {
                return Err(BlobError::Closed);
            }
            changed.await;
        }
    };
    let result = tokio::select! {result=exchange=>result,result=cancelled=>result};
    if let Err(error) = result {
        services
            .call(&work, move |_, store| {
                store.finish_attempt(download, peer, generation, &peers, Some(error))
            })
            .await?;
        if matches!(
            error,
            BlobError::Storage
                | BlobError::Capacity
                | BlobError::Integrity
                | BlobError::NotAuthorized
                | BlobError::Closed
        ) {
            return Err(error);
        }
    }
    // Another descriptor in this finite peer pass, or a resumable range, is due.
    Ok(true)
}

/// Raw opening-message probe, still using the caller's real authenticated
/// Endpoint. This never substitutes a test authority for the responder.
#[cfg(any(test, feature = "test-hooks"))]
pub(crate) async fn probe(
    endpoint: &iroh::Endpoint,
    address: iroh_base::EndpointAddr,
    bytes: Vec<u8>,
) -> Result<Vec<u8>, BlobError> {
    timeout(std::time::Duration::from_secs(10), async {
        let connection = endpoint
            .connect(address, ALPN)
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        let (mut send, mut recv) = connection
            .open_bi()
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        write_packet(&mut send, &bytes).await?;
        let reply = read_packet(&mut recv, 25).await?;
        write_packet(&mut send, &[1]).await?;
        send.finish()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        Ok(reply)
    })
    .await
    .map_err(crate::diag::fault!(BlobError::Closed))?
}

#[cfg(test)]
mod tests {
    use super::*;
    // Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R09
    #[test]
    fn blob_hello_refuses_truncation_extension_versions_sizes_offsets_and_scope_bounds() {
        let request = Request {
            workspace: WorkspaceId::from_bytes([1; 16]),
            package: "dev.test.blobs".into(),
            blob: BlobDescriptor {
                id: BlobId([2; 32]),
                sha256: [3; 32],
                size: MAX_PLAIN,
            },
            offset: 0,
            grant: SessionGrant {
                membership_version: [4; 32],
                content_key_id: Some([5; 32]),
            },
        };
        let bytes = request.encode();
        assert!(bytes.len() <= SessionLimits::CURRENT.hello_bytes);
        assert!(Request::decode(&bytes).is_ok());
        for end in 0..bytes.len() {
            assert!(Request::decode(&bytes[..end]).is_err());
        }
        let mut extended = bytes.clone();
        extended.push(0);
        assert!(Request::decode(&extended).is_err());
        let mut version = bytes.clone();
        version[0] = 2;
        assert!(Request::decode(&version).is_err());
        for size in [MAX_PLAIN + 1, u64::MAX] {
            let mut bad = request.clone();
            bad.blob.size = size;
            assert!(Request::decode(&bad.encode()).is_err());
        }
        for offset in [format::encoded_size(MAX_PLAIN).unwrap() + 1, u64::MAX] {
            let mut bad = request.clone();
            bad.offset = offset;
            assert!(Request::decode(&bad.encode()).is_err());
        }
        for package in [String::new(), "x".repeat(257), "dev.test.é".into()] {
            let mut bad = request.clone();
            bad.package = package;
            assert!(Request::decode(&bad.encode()).is_err());
        }
    }
}
