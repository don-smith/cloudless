//! Workspace and Person blob routes share one bounded encoded-byte range engine.
//! Possession is never answered before current Installation and key-origin checks.
use super::*;
use crate::{
    PublicIdentity, WorkspaceId,
    network::{Network, ProtocolRegistration},
    synchronization::{
        LogSyncHandler, SessionGrant, SyncReceiver,
        limits::SessionLimits,
        peer_sessions::{self, PeerSessions, PersonSendFence, SessionWork},
        person_scope::PersonSession,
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
pub(crate) const PERSON_BLOBS_ALPN: &[u8] = b"cloudless/person-blobs/1";
#[derive(Clone)]
pub(crate) struct Authority {
    pub(crate) scope: [u8; 32],
    pub(crate) grant: SessionGrant,
    pub(crate) key: ContentKey,
    pub(crate) person: Option<(PersonSession, Arc<dyn SyncReceiver>)>,
}
pub(crate) trait BlobReceiver: Send + Sync + 'static {
    fn authority(&self, peer: PublicIdentity, scope: &BlobScope) -> Result<Authority, BlobError>;
    fn commit(
        &self,
        peer: PublicIdentity,
        scope: &BlobScope,
        grant: SessionGrant,
        person: Option<PersonSession>,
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
struct Handler(BlobServices, bool);
impl std::fmt::Debug for Handler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobHandler").finish_non_exhaustive()
    }
}
pub(crate) fn registrations(services: BlobServices) -> [ProtocolRegistration; 2] {
    [
        (ALPN.to_vec(), Box::new(Handler(services.clone(), false))),
        (
            PERSON_BLOBS_ALPN.to_vec(),
            Box::new(Handler(services, true)),
        ),
    ]
}

#[derive(Clone)]
struct Request {
    scope: BlobScope,
    blob: BlobDescriptor,
    offset: u64,
    grant: SessionGrant,
}
impl Request {
    fn encode(&self) -> Vec<u8> {
        let mut b = vec![if self.scope.person.is_some() { 2 } else { 1 }];
        b.extend_from_slice(self.scope.workspace.as_bytes());
        if let Some(person) = self.scope.person {
            b.extend_from_slice(&person.0);
        }
        b.extend_from_slice(&(self.scope.package.len() as u16).to_be_bytes());
        b.extend_from_slice(self.scope.package.as_bytes());
        b.extend_from_slice(&self.blob.id.0);
        b.extend_from_slice(&self.blob.sha256);
        b.extend_from_slice(&self.blob.size.to_be_bytes());
        b.extend_from_slice(&self.offset.to_be_bytes());
        b.extend_from_slice(&self.grant.membership_version);
        b.extend_from_slice(&self.grant.content_key_id.unwrap_or([0; 32]));
        b
    }
    fn decode(bytes: &[u8], person_route: bool) -> Result<Self, BlobError> {
        fn decode(bytes: &[u8], person_route: bool) -> Option<Request> {
            let mut r = crate::encoding::ByteReader::new(bytes);
            if r.take_u8()? != if person_route { 2 } else { 1 } {
                return None;
            }
            let workspace = WorkspaceId::from_bytes(r.take_array()?);
            let person = if person_route {
                Some(crate::PersonScopeId(r.take_array()?))
            } else {
                None
            };
            let len = u16::from_be_bytes(r.take_array()?) as usize;
            if len == 0 || len > crate::synchronization::limits::MAX_PACKAGE_IDENTITY {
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
                scope: BlobScope {
                    workspace,
                    package,
                    person,
                },
                blob,
                offset,
                grant,
            })
        }
        decode(bytes, person_route).ok_or(BlobError::InvalidInput)
    }
}
fn check(
    receiver: &dyn BlobReceiver,
    peer: PublicIdentity,
    request: &Request,
) -> Result<Authority, BlobError> {
    let authority = receiver.authority(peer, &request.scope)?;
    if authority.grant != request.grant {
        receiver.mismatch(request.scope.workspace, peer);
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
fn person_fence(authority: &Authority, work: &Arc<SessionWork>) -> Option<PersonSendFence> {
    authority
        .person
        .as_ref()
        .map(|(session, receiver)| PersonSendFence {
            session: *session,
            receiver: Arc::clone(receiver),
            work: Arc::clone(work),
        })
}

async fn write_disclosure(
    mut send: iroh::endpoint::SendStream,
    bytes: &[u8],
    fence: Option<&PersonSendFence>,
    #[cfg(test)] boundary: Option<peer_sessions::person_fence_for_test::Boundary>,
) -> Result<iroh::endpoint::SendStream, BlobError> {
    if let Some(fence) = fence {
        let mut packet = (bytes.len() as u32).to_be_bytes().to_vec();
        packet.extend_from_slice(bytes);
        return fence
            .write_all(
                send,
                packet,
                #[cfg(test)]
                boundary,
            )
            .await
            .map_err(crate::diag::fault!(BlobError::Closed));
    }
    write_packet(&mut send, bytes).await?;
    Ok(send)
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
            serve(&connection, &self.0, self.1, peer, work),
        );
        tokio::select! {result=session=>{if !matches!(result,Ok(Ok(()))) {connection.close(4u8.into(),b"blob session ended");}}, ()=crate::synchronization::peer_sessions::cancelled(&mut cancel)=>{connection.close(5u8.into(),b"not authorized");}}
        Ok(())
    }
}
async fn serve(
    connection: &Connection,
    services: &BlobServices,
    person_route: bool,
    peer: PublicIdentity,
    work: Arc<SessionWork>,
) -> Result<(), BlobError> {
    let (send, mut recv) = timeout(services.limits.hello_timeout, connection.accept_bi())
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?
        .map_err(crate::diag::fault!(BlobError::Closed))?;
    let bytes = timeout(
        services.limits.hello_timeout,
        read_packet(&mut recv, services.limits.hello_bytes),
    )
    .await
    .map_err(crate::diag::fault!(BlobError::Closed))??;
    let request = Request::decode(&bytes, person_route)?;
    serve_request(send, recv, services, peer, request, work).await
}

async fn serve_request(
    send: iroh::endpoint::SendStream,
    recv: iroh::endpoint::RecvStream,
    services: &BlobServices,
    peer: PublicIdentity,
    request: Request,
    work: Arc<SessionWork>,
) -> Result<(), BlobError> {
    let requested = request.clone();
    let opened = services
        .call(&work, move |receiver, store| {
            let authority = check(receiver, peer, &requested)?;
            let source = store.open_encoded(
                &authority.key,
                authority.scope,
                requested.blob,
                requested.offset,
            );
            check(receiver, peer, &requested)?;
            Ok((authority, source))
        })
        .await;
    let (fence, source) = match opened {
        Ok((authority, source)) => (person_fence(&authority, &work), source),
        Err(error) => (None, Err(error)),
    };
    let local_cancel = fence.as_ref().map(|_| {
        services
            .sessions
            .subscribe_person_workspace(request.scope.workspace)
    });
    tokio::select! {
        result = serve_opened((send, recv), services, peer, request, work, fence.as_ref(), source) => result,
        () = peer_sessions::person_workspace_cancelled(local_cancel) => Err(BlobError::NotAuthorized),
    }
}

async fn serve_opened(
    (mut send, mut recv): (iroh::endpoint::SendStream, iroh::endpoint::RecvStream),
    services: &BlobServices,
    peer: PublicIdentity,
    request: Request,
    work: Arc<SessionWork>,
    fence: Option<&PersonSendFence>,
    source: Result<std::fs::File, BlobError>,
) -> Result<(), BlobError> {
    let mut source = match source {
        Ok(source) => source,
        Err(error) => {
            // A generic refusal contains no possession signal. Even a missing
            // response requires the same final transport admission as Have.
            let tag = if error == BlobError::NotPresent { 1 } else { 0 };
            send = write_disclosure(
                send,
                &[tag],
                fence,
                #[cfg(test)]
                (tag == 1)
                    .then_some(peer_sessions::person_fence_for_test::Boundary::BlobPossession),
            )
            .await?;
            send.finish()
                .map_err(crate::diag::fault!(BlobError::Closed))?;
            let _ack = read_packet(&mut recv, 1).await?;
            return Ok(());
        }
    };
    #[cfg(any(test, feature = "test-hooks"))]
    {
        let response = *services.response.lock().expect("test response lock");
        if let Some(response) = response.filter(|_| request.scope.person.is_none()) {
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
    send = write_disclosure(
        send,
        &have,
        fence,
        #[cfg(test)]
        Some(peer_sessions::person_fence_for_test::Boundary::BlobPossession),
    )
    .await?;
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
        send = write_disclosure(
            send,
            &frame,
            fence,
            #[cfg(test)]
            (offset != request.offset)
                .then_some(peer_sessions::person_fence_for_test::Boundary::BlobContinuation),
        )
        .await?;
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
    scope: BlobScope,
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
        let local_cancel = scope.person.map(|_| services.sessions.subscribe_person_workspace(scope.workspace));
        tokio::select! {
            result=fetch_body(endpoint,&services,scope,address,generation,peers,work)=>result,
            ()=peer_sessions::cancelled(&mut cancel)=>Err(BlobError::NotAuthorized),
            ()=peer_sessions::person_workspace_cancelled(local_cancel)=>Err(BlobError::NotAuthorized),
        }
    })).await.map_err(crate::diag::fault!(BlobError::Closed))?
}
async fn fetch_body(
    endpoint: iroh::Endpoint,
    services: &BlobServices,
    scope: BlobScope,
    address: iroh_base::EndpointAddr,
    generation: i64,
    peers: Vec<PublicIdentity>,
    work: Arc<SessionWork>,
) -> Result<bool, BlobError> {
    let peer = PublicIdentity::from_bytes(*address.id.as_bytes())
        .map_err(crate::diag::fault!(BlobError::InvalidInput))?;
    let selection = scope.clone();
    let (authority, download) = services
        .call(&work, move |receiver, store| {
            let authority = receiver.authority(peer, &selection)?;
            let download = store.next_download(authority.scope, peer, generation)?;
            Ok((authority, download))
        })
        .await?;
    let Some((download, download_lease)) = download else {
        return Ok(false);
    };
    let workspace = scope.workspace;
    let person = authority.person.as_ref().map(|(session, _)| *session);
    let fence = person_fence(&authority, &work);
    let request = Request {
        scope,
        blob: download.blob,
        offset: download.offset,
        grant: authority.grant,
    };
    let exchange = async {
        let connection = timeout(
            services.limits.connect_timeout,
            endpoint.connect(
                address,
                if person.is_some() {
                    PERSON_BLOBS_ALPN
                } else {
                    ALPN
                },
            ),
        )
        .await
        .map_err(crate::diag::fault!(BlobError::Closed))?
        .map_err(|error| {
            if person.is_none() && crate::network::no_common_protocol(&error) {
                crate::diag::fault!(BlobError::Closed)(crate::OnboardingError::UpgradeRequired)
            } else {
                crate::diag::fault!(BlobError::Closed)(error)
            }
        })?;
        let (send, mut recv) = connection
            .open_bi()
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        let send = write_disclosure(
            send,
            &request.encode(),
            fence.as_ref(),
            #[cfg(test)]
            None,
        )
        .await?;
        let have = read_packet(&mut recv, 25).await?;
        if have == [0] {
            services.receiver.mismatch(workspace, peer);
            return Err(BlobError::NotAuthorized);
        }
        if have == [1] {
            eof(&mut recv).await?;
            let mut send = write_disclosure(
                send,
                &[1],
                fence.as_ref(),
                #[cfg(test)]
                None,
            )
            .await?;
            send.finish()
                .map_err(crate::diag::fault!(BlobError::Closed))?;
            let _ = send.stopped().await;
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
                    let mut admit = |change: &mut dyn FnMut() -> Result<(), BlobError>| {
                        if person.is_some() {
                            receiver.commit(peer, &requested.scope, requested.grant, person, change)
                        } else {
                            change()
                        }
                    };
                    store.receive_frame(download, offset, &frame[8..], &mut admit)
                })
                .await?;
            offset += length as u64;
        }
        // Refuse extension/truncation before any promotion.
        eof(&mut recv).await?;
        if offset == total {
            let lease = Arc::clone(&download_lease);
            let requested = request.clone();
            #[cfg(test)]
            let work_for_test = Arc::clone(&work);
            services
                .call(&work, move |receiver, store| {
                    let _lease = lease;
                    let authority = check(receiver, peer, &requested)?;
                    store.promote_download(&authority.key, download, |publish| {
                        #[cfg(test)]
                        let (_, held) = work_for_test.prepare_person_boundary(
                            person.map(|_| {
                                peer_sessions::person_fence_for_test::Boundary::PublishBlob
                            }),
                            0,
                            0,
                        );
                        let result = receiver.commit(
                            peer,
                            &requested.scope,
                            requested.grant,
                            person,
                            publish,
                        );
                        #[cfg(test)]
                        if let Some(held) = held {
                            held.admitted(result.as_ref().ok().map(|_| 1));
                        }
                        result
                    })?;
                    store.cleanup_downloads()
                })
                .await?;
        }
        let mut send = write_disclosure(
            send,
            &[1],
            fence.as_ref(),
            #[cfg(test)]
            None,
        )
        .await?;
        send.finish()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        // finish queues FIN; dropping the last connection handle here can
        // strand the responder after the ACK but before EOF. Keep it alive
        // until transport acknowledgement or peer close. The range is already
        // durable, and cancellation and the session deadline still apply.
        let _ = send.stopped().await;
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
    alpn: &[u8],
) -> Result<Vec<u8>, BlobError> {
    timeout(std::time::Duration::from_secs(10), async {
        let connection = endpoint
            .connect(address, alpn)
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

/// Captures a small fixture's complete reply to an ordinary Workspace request.
#[cfg(test)]
pub(crate) async fn workspace_reply_for_test(
    endpoint: &iroh::Endpoint,
    address: iroh_base::EndpointAddr,
    scope: BlobScope,
    blob: BlobDescriptor,
    grant: SessionGrant,
) -> Result<(Vec<u8>, Vec<u8>), BlobError> {
    assert!(scope.person.is_none());
    let request = Request {
        scope,
        blob,
        offset: 0,
        grant,
    };
    timeout(SessionLimits::CURRENT.session_timeout, async {
        let connection = endpoint
            .connect(address, ALPN)
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        let (mut send, mut recv) = connection
            .open_bi()
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        write_packet(&mut send, &request.encode()).await?;
        let reply = read_packet(&mut recv, 25).await?;
        // This fixture can fit in one data packet. Read to EOF so an extra
        // packet on a missing reply is observable rather than discarded.
        let frames = recv
            .read_to_end(4 + SessionLimits::CURRENT.frame_bytes)
            .await
            .map_err(crate::diag::fault!(BlobError::Integrity))?;
        write_packet(&mut send, &[1]).await?;
        send.finish()
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        send.stopped()
            .await
            .map_err(crate::diag::fault!(BlobError::Closed))?;
        Ok((reply, frames))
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
            scope: BlobScope::new(WorkspaceId::from_bytes([1; 16]), "dev.test.blobs", None),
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
        let mut private = request.clone();
        private.scope.person = Some(crate::PersonScopeId([6; 32]));
        let person_bytes = private.encode();
        assert!(Request::decode(&person_bytes, true).is_ok());
        assert!(Request::decode(&person_bytes, false).is_err());
        for end in 0..person_bytes.len() {
            assert!(Request::decode(&person_bytes[..end], true).is_err());
        }
        let bytes = request.encode();
        assert!(Request::decode(&bytes, true).is_err());
        assert!(bytes.len() <= SessionLimits::CURRENT.hello_bytes);
        assert!(Request::decode(&bytes, false).is_ok());
        for end in 0..bytes.len() {
            assert!(Request::decode(&bytes[..end], false).is_err());
        }
        let mut extended = bytes.clone();
        extended.push(0);
        assert!(Request::decode(&extended, false).is_err());
        let mut version = bytes.clone();
        version[0] = 2;
        assert!(Request::decode(&version, false).is_err());
        for size in [MAX_PLAIN + 1, u64::MAX] {
            let mut bad = request.clone();
            bad.blob.size = size;
            assert!(Request::decode(&bad.encode(), false).is_err());
        }
        for offset in [format::encoded_size(MAX_PLAIN).unwrap() + 1, u64::MAX] {
            let mut bad = request.clone();
            bad.offset = offset;
            assert!(Request::decode(&bad.encode(), false).is_err());
        }
        for package in [String::new(), "x".repeat(257), "dev.test.é".into()] {
            let mut bad = request.clone();
            bad.scope.package = package;
            assert!(Request::decode(&bad.encode(), false).is_err());
        }
    }
}
