use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use super::{
    PersonScopeId,
    person_catalog::{CatalogBatch, CatalogPage, CatalogScan},
    person_scope::PersonSession,
    record_scope::RecordScope,
};
use crate::synchronization::SyncServices;
use crate::synchronization::exchange::{ExchangeContext, ExchangeReport, Role, run_exchange};
use crate::synchronization::frames::{
    FrameError, FrameFailure, FramePhase, FrameReader, FrameSource, LogSyncWire,
    ProtectionBundleWire, encode_frame, write_error,
};
use crate::synchronization::limits::{
    MAX_PACKAGE_IDENTITY, PERSON_CATALOG_PAGE_ENTRIES, SessionLimits,
};
use crate::synchronization::parking::ParkReason;
use crate::synchronization::peer_sessions::{self, PeerSessions, PersonSendFence, SessionWork};
use crate::{PublicIdentity, WorkspaceId};
use futures_util::{Sink, SinkExt};
use p2panda_core::Operation;

#[cfg(test)]
use super::frames::frame_sink;
use iroh::endpoint::{Connection, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler};
use tokio::sync::Semaphore;
use tokio::time::timeout;

pub(crate) const LOG_SYNC_ALPN: &[u8] = b"cloudless/package-sync/3";

pub(crate) const PERSON_RECORDS_ALPN: &[u8] = b"cloudless/person-records/1";
const APPLICATION_ACK_REQUEST: &[u8] = b"cloudless/log-sync/applied/2";
const APPLICATION_ACK: &[u8] = b"cloudless/log-sync/applied/2/ok";

/// QUIC close codes for `cloudless/package-sync/3` (design §5.6). A `Refused`
/// frame reason is a different value space and is never used as a close code.
const CLOSE_UNAVAILABLE: u8 = 1;
const CLOSE_OVERLOADED: u8 = 2;
const CLOSE_PEER_BUSY: u8 = 3;
const CLOSE_INVALID: u8 = 4;
const CLOSE_NOT_AUTHORIZED: u8 = 5;
const CLOSE_KEY_MISMATCH: u8 = 6;
const CLOSE_BUDGET_EXCEEDED: u8 = 7;

/// A QUIC receive stream that this side refuses is stopped with the session's
/// own close code, so the peer never sees the implicit `STOP_SENDING(0)` of a
/// dropped stream before the connection's close code.
impl FrameSource for iroh::endpoint::RecvStream {
    fn refuse(&mut self, error: &FrameError) {
        let code = match error {
            FrameError::BudgetExceeded => CLOSE_BUDGET_EXCEEDED,
            _ => CLOSE_INVALID,
        };
        // A stream the connection already closed has nothing left to stop.
        let _ = self.stop(code.into());
    }
}

/// One operation as LogSync serves it: the operation and its header bytes.
pub(crate) type ReplicationEntry = (Operation<()>, Vec<u8>);

/// What one session advertises about the log it can serve.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SessionSeed {
    pub(crate) authors: Vec<PublicIdentity>,
    pub(crate) heights: std::collections::BTreeMap<PublicIdentity, u32>,
}

/// Why one page of a served log could not be loaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RangeLoadError {
    Unavailable,
    /// The stored projection no longer authenticates, so the scope is
    /// quarantined and this session ends.
    ScopeCorrupt,
}

/// Why a responder, or the local gate, refuses a package synchronization
/// session. These are frame reasons, not QUIC close codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    NotAuthorized = 1,
    Unavailable = 2,
    KeyMismatch = 3,
}

/// Why a [`SyncReceiver`] could not answer a session question.
///
/// The wire behaviour does not depend on the variant: a session that cannot get
/// a protection bundle or a range of sizes offers nothing and carries on. The
/// variant exists so the cause reaches one diagnostic line instead of being
/// erased into `()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SyncRejection {
    /// The named Workspace has no local membership projection.
    UnknownWorkspace,
    /// Either this Installation or the peer is not a current Member.
    NotMember,
    /// A protection control did not prove what it claims.
    InvalidProof,
    /// A protection grant could not be exported or imported.
    Grant,
    /// Stored state could not be read or written.
    Storage,
    /// The runtime state is gone or poisoned.
    RuntimeGone,
}

impl SyncRejection {
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::UnknownWorkspace => "unknown_workspace",
            Self::NotMember => "not_member",
            Self::InvalidProof => "invalid_proof",
            Self::Grant => "grant",
            Self::Storage => "storage",
            Self::RuntimeGone => "runtime_gone",
        }
    }
}

impl std::fmt::Display for SyncRejection {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.name())
    }
}

/// Records why a receiver refused a session question and returns what the
/// session offers instead. The wire behaviour is unchanged: a rejection means
/// "nothing to offer", as the erased `()` did.
fn note_rejection<T>(
    outcome: Result<Result<T, SyncRejection>, crate::blocking::StateUnavailable>,
) -> Option<T> {
    match outcome {
        Ok(Ok(value)) => Some(value),
        Ok(Err(rejection)) => {
            crate::diag::record(concat!(file!(), ":", line!()), &rejection);
            None
        }
        Err(_) => None,
    }
}

impl Refusal {
    const fn reason(self) -> u8 {
        self as u8
    }

    const fn from_reason(reason: u8) -> Option<Self> {
        match reason {
            1 => Some(Self::NotAuthorized),
            2 => Some(Self::Unavailable),
            3 => Some(Self::KeyMismatch),
            _ => None,
        }
    }

    /// The design's close-code table (§5.6), read back. The `Refused` frame
    /// reason is a different value space and never doubles as a close code.
    const fn from_close_code(code: u64) -> Option<Self> {
        match code {
            5 => Some(Self::NotAuthorized),
            1 => Some(Self::Unavailable),
            6 => Some(Self::KeyMismatch),
            _ => None,
        }
    }
}

/// Why one received operation was refused outright.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RejectReason {
    Invalid,
    KeyMismatch,
    Conflict,
    WrongScope,
    /// The order key claimed a causal height far beyond this scope's own.
    HeightOutOfRange,
}

/// What happened to one operation received in a session.
///
/// Only [`FatalSyncError`] ends a session: a rejected or unparkable operation
/// skips its author for the rest of this session and is redelivered later.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OperationOutcome {
    Applied,
    Duplicate,
    Parked(ParkReason),
    ParkRefused,
    Rejected(RejectReason),
}

/// The only two conditions that end a session instead of skipping an author.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FatalSyncError {
    PeerRevoked,
    Storage,
}

/// What the membership gate grants one authorized session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SessionGrant {
    pub(crate) membership_version: [u8; 32],
    pub(crate) content_key_id: Option<[u8; 32]>,
}

/// A content-key grant together with the Workspace creator's signed origin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProtectionBundle {
    pub(crate) origin: Vec<u8>,
    pub(crate) grant: Vec<u8>,
}

/// How one package synchronization session ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LogSessionError {
    UpgradeRequired,
    Refused(Refusal),
    /// The local gate refused before anything was dialled, so the peer was
    /// never contacted.
    LocalNotAuthorized,
    Cancelled,
    /// The peer is already running as many sessions as it allows, globally or
    /// with this Installation. Trying again later is the right response.
    PeerBusy,
    /// The peer sent more than its session budget allows.
    BudgetExceeded,
    /// The peer claimed a frame larger than the phase allows.
    FrameTooLarge,
    Transport(String),
    Protocol(String),
}

impl std::fmt::Display for LogSessionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(refusal) => write!(formatter, "package sync refused: {refusal:?}"),
            Self::LocalNotAuthorized => {
                formatter.write_str("package sync is not authorized locally")
            }
            Self::Cancelled => formatter.write_str("package sync session cancelled"),
            Self::PeerBusy => formatter.write_str("package sync peer is busy"),
            Self::BudgetExceeded => formatter.write_str("package sync session budget exceeded"),
            Self::FrameTooLarge => formatter.write_str("package sync frame exceeds its bound"),
            Self::UpgradeRequired => crate::OnboardingError::UpgradeRequired.fmt(formatter),
            Self::Transport(error) => write!(formatter, "package sync transport: {error}"),
            Self::Protocol(error) => write!(formatter, "package sync protocol: {error}"),
        }
    }
}

impl LogSessionError {
    /// The close code this failure ends the connection with.
    const fn close_code(&self) -> u8 {
        match self {
            Self::BudgetExceeded => CLOSE_BUDGET_EXCEEDED,
            _ => CLOSE_INVALID,
        }
    }

    const fn close_reason(&self) -> &'static [u8] {
        match self {
            Self::BudgetExceeded => b"package sync session budget exceeded",
            Self::Cancelled => b"session cancelled",
            _ => b"log sync invalid or timed out",
        }
    }
}

/// The Core seam every package synchronization session speaks to. The session
/// itself never names runtime state, storage, or membership types.
pub(crate) trait SyncReceiver: Send + Sync {
    /// Decides whether this peer may synchronize this Package scope at all.
    ///
    /// Both the local Installation and the remote peer must be current Members
    /// of the named Workspace. Nothing is loaded or advertised before this.
    fn authorize_session(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<SessionGrant, Refusal>;

    fn authorize_person(
        &self,
        _peer: PublicIdentity,
        _workspace: WorkspaceId,
    ) -> Result<PersonSession, Refusal> {
        Err(Refusal::NotAuthorized)
    }

    fn open_person_records(
        &self,
        _session: PersonSession,
        _package: &str,
        _id: PersonScopeId,
    ) -> Result<(RecordScope, Arc<dyn SyncReceiver>), Refusal> {
        Err(Refusal::NotAuthorized)
    }

    fn scan_person_catalog(
        &self,
        _session: PersonSession,
        _package: &str,
        _scan: &mut CatalogScan<Vec<u8>>,
    ) -> Result<CatalogBatch, Refusal> {
        Err(Refusal::NotAuthorized)
    }

    fn import_catalog_page(
        &self,
        _session: PersonSession,
        _package: &str,
        _generation: i64,
        _after: Option<PersonScopeId>,
        _page: CatalogPage,
    ) -> Result<bool, LogSessionError> {
        Err(LogSessionError::Refused(Refusal::NotAuthorized))
    }

    /// Runs only a nonblocking transport write, ordered by current membership.
    fn admit_person_send(
        &self,
        _session: PersonSession,
        _write: &mut dyn FnMut(),
    ) -> Result<(), Refusal> {
        Err(Refusal::NotAuthorized)
    }

    fn protection_bundle_for(
        &self,
        workspace: WorkspaceId,
        package: &str,
        recipient: PublicIdentity,
    ) -> Result<Option<ProtectionBundle>, SyncRejection>;

    fn import_protection_bundle(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
        bundle: ProtectionBundle,
    ) -> Result<usize, SyncRejection>;

    /// Records that the peer's membership view differs from the local one, so
    /// the worker can run a membership session with it.
    fn note_membership_mismatch(&self, _workspace: WorkspaceId, _peer: PublicIdentity) {}

    /// The author list and heights one session advertises, loaded once.
    ///
    /// This re-checks the membership gate, and reports an author's height as
    /// one below its lowest quarantined sequence, so a peer is never offered a
    /// log with a hole in it.
    fn session_seed(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
    ) -> Result<SessionSeed, Refusal>;

    /// The sizes of one author's operations in sequence order, for planning
    /// what fits in this session's send budget.
    #[allow(clippy::too_many_arguments)]
    fn range_sizes(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
        author: PublicIdentity,
        after: Option<u32>,
        until: Option<u32>,
        limit: usize,
    ) -> Result<Vec<(u32, usize)>, SyncRejection>;

    /// One page of an author's operations, authenticated against the stored
    /// projection as it is read.
    #[allow(clippy::too_many_arguments)]
    fn load_range_page(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
        author: PublicIdentity,
        from: u32,
        until: u32,
        rows: usize,
    ) -> Result<Vec<ReplicationEntry>, RangeLoadError>;

    fn receive_operation(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
        operation: Operation<()>,
    ) -> Result<OperationOutcome, FatalSyncError>;

    /// Applies a batch of operations in one lock hold, in order.
    ///
    /// The default is the per-operation path, so fakes stay small; the runtime
    /// overrides it to take the state lock once per batch.
    fn receive_operations(
        &self,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        package: &str,
        operations: Vec<Operation<()>>,
    ) -> Result<Vec<OperationOutcome>, FatalSyncError> {
        operations
            .into_iter()
            .map(|operation| self.receive_operation(peer, workspace, package, operation))
            .collect()
    }
}

async fn write_transport(
    mut send: SendStream,
    frame: Vec<u8>,
    fence: Option<&PersonSendFence>,
    #[cfg(test)] boundary: Option<super::peer_sessions::person_fence_for_test::Boundary>,
) -> Result<SendStream, FrameError> {
    if let Some(fence) = fence {
        fence
            .write_all(
                send,
                frame,
                #[cfg(test)]
                boundary,
            )
            .await
    } else {
        tokio::io::AsyncWriteExt::write_all(&mut send, &frame)
            .await
            .map_err(write_error)?;
        Ok(send)
    }
}

fn transport_sink(
    send: SendStream,
    limits: SessionLimits,
    fence: Option<PersonSendFence>,
) -> impl Sink<LogSyncWire, Error = FrameError> + Unpin + Send + 'static {
    Box::pin(futures_util::sink::unfold(
        (send, fence),
        move |(send, fence), wire| async move {
            #[cfg(test)]
            let boundary = super::peer_sessions::person_fence_for_test::Boundary::of(&wire);
            let frame = encode_frame(&wire, limits)?;
            Ok((
                write_transport(
                    send,
                    frame,
                    fence.as_ref(),
                    #[cfg(test)]
                    boundary,
                )
                .await?,
                fence,
            ))
        },
    ))
}

/// Requests the application acknowledgement and learns whether the peer had
/// more to send than its own budget allowed.
async fn request_application_ack(
    connection: &Connection,
    truncated: bool,
    fence: Option<&PersonSendFence>,
) -> Result<bool, LogSessionError> {
    let (send, mut receive) = connection
        .open_bi()
        .await
        .map_err(|error| transport_error(connection, &error))?;
    let mut request = APPLICATION_ACK_REQUEST.to_vec();
    request.push(u8::from(truncated));
    let mut send = write_transport(
        send,
        request,
        fence,
        #[cfg(test)]
        None,
    )
    .await
    .map_err(|error| transport_error(connection, &error))?;
    send.finish()
        .map_err(|error| transport_error(connection, &error))?;
    let ack = receive
        .read_to_end(APPLICATION_ACK.len() + 1)
        .await
        .map_err(|error| transport_error(connection, &error))?;
    parse_truncated_suffix(&ack, APPLICATION_ACK)
}

#[cfg(test)]
pub(crate) async fn complete_workspace_exchange_for_test(
    connection: &Connection,
) -> Result<bool, LogSessionError> {
    request_application_ack(connection, false, None).await
}

/// Answers the application acknowledgement and reports this side's own state.
async fn acknowledge_application(
    connection: &Connection,
    truncated: bool,
    fence: Option<&PersonSendFence>,
) -> Result<bool, LogSessionError> {
    let (send, mut receive) = connection
        .accept_bi()
        .await
        .map_err(|error| transport_error(connection, &error))?;
    let request = receive
        .read_to_end(APPLICATION_ACK_REQUEST.len() + 1)
        .await
        .map_err(|error| transport_error(connection, &error))?;
    let peer_truncated = parse_truncated_suffix(&request, APPLICATION_ACK_REQUEST)?;
    let mut reply = APPLICATION_ACK.to_vec();
    reply.push(u8::from(truncated));
    let mut send = write_transport(
        send,
        reply,
        fence,
        #[cfg(test)]
        None,
    )
    .await
    .map_err(|error| transport_error(connection, &error))?;
    send.finish()
        .map_err(|error| transport_error(connection, &error))?;
    send.stopped()
        .await
        .map_err(|error| transport_error(connection, &error))?;
    Ok(peer_truncated)
}

/// Parses an acknowledgement of exactly `prefix` followed by one boolean byte.
fn parse_truncated_suffix(bytes: &[u8], prefix: &[u8]) -> Result<bool, LogSessionError> {
    if bytes.len() != prefix.len() + 1 || &bytes[..prefix.len()] != prefix {
        return Err(LogSessionError::Protocol(
            "invalid log sync application acknowledgement".to_owned(),
        ));
    }
    match bytes[prefix.len()] {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(LogSessionError::Protocol(
            "invalid log sync truncation flag".to_owned(),
        )),
    }
}

fn keys_conflict(scope: &RecordScope, local: Option<[u8; 32]>, remote: Option<[u8; 32]>) -> bool {
    let expected = scope.person.map(|person| person.first_key_id).or(local);
    matches!((expected, remote), (Some(expected), Some(remote)) if expected != remote)
}

/// The protection bundle this side offers, when it holds the scope's content
/// key and the peer does not. Both roles offer on the same condition; only the
/// frame it travels in differs.
async fn protection_offer(
    receiver: &Arc<dyn SyncReceiver>,
    grant: &SessionGrant,
    remote_key: Option<[u8; 32]>,
    workspace: WorkspaceId,
    package: &str,
    peer: PublicIdentity,
    work: &Arc<super::peer_sessions::SessionWork>,
) -> Option<ProtectionBundle> {
    if grant.content_key_id.is_none() || remote_key.is_some() {
        return None;
    }
    let scope = package.to_owned();
    note_rejection(
        work.receiver_call(receiver, move |receiver| {
            receiver.protection_bundle_for(workspace, &scope, peer)
        })
        .await,
    )
    .flatten()
}

/// Imports the protection bundle the peer offered, if it offered one. A bundle
/// this Installation cannot use is not a session failure: the session simply
/// carries no content it can open.
async fn import_offered_bundle(
    receiver: &Arc<dyn SyncReceiver>,
    offered: Option<ProtectionBundleWire>,
    workspace: WorkspaceId,
    package: &str,
    peer: PublicIdentity,
    work: &Arc<super::peer_sessions::SessionWork>,
    #[cfg(test)] person: bool,
) -> Result<(), LogSessionError> {
    let Some(offered) = offered else {
        return Ok(());
    };
    let bundle = offered.validated().map_err(LogSessionError::Protocol)?;
    let scope = package.to_owned();
    #[cfg(test)]
    let work_for_test = Arc::clone(work);
    note_rejection(
        work.receiver_call(receiver, move |receiver| {
            #[cfg(test)]
            let (_, held) = work_for_test.prepare_person_boundary(
                person.then_some(super::peer_sessions::person_fence_for_test::Boundary::ApplyGrant),
                0,
                0,
            );
            let result = receiver.import_protection_bundle(peer, workspace, &scope, bundle);
            #[cfg(test)]
            if let Some(held) = held {
                held.admitted(result.as_ref().ok().copied());
            }
            result
        })
        .await,
    );
    Ok(())
}

/// Two Installations that disagree about membership are exactly the case a
/// membership session resolves, so the worker is asked to run one.
async fn note_membership_mismatch(
    receiver: &Arc<dyn SyncReceiver>,
    remote_version: [u8; 32],
    grant: &SessionGrant,
    workspace: WorkspaceId,
    peer: PublicIdentity,
    work: &Arc<super::peer_sessions::SessionWork>,
) {
    if remote_version == grant.membership_version {
        return;
    }
    let _ = work
        .receiver_call(receiver, move |receiver| {
            receiver.note_membership_mismatch(workspace, peer);
        })
        .await;
}

/// Loads what this side will offer and runs the exchange.
#[allow(clippy::too_many_arguments)]
async fn exchange_and_acknowledge(
    connection: &Connection,
    reader: FrameReader,
    sink: impl futures_util::Sink<LogSyncWire, Error = FrameError> + Unpin + Send + 'static,
    receiver: &Arc<dyn SyncReceiver>,
    health: &Arc<crate::synchronization::SyncHealthRegistry>,
    context: ExchangeContext,
    limits: SessionLimits,
    fence: Option<&PersonSendFence>,
) -> Result<ExchangeReport, LogSessionError> {
    let peer = context.peer;
    let workspace = context.scope.workspace;
    let package = context.scope.package.clone();
    // The author list and heights are read once; the operations themselves are
    // read lazily, in pages, only for what fits this session's send budget.
    let seed = context
        .work
        .receiver_call(receiver, move |receiver| {
            receiver.session_seed(peer, workspace, &package)
        })
        .await
        .map_err(|_| LogSessionError::Transport("runtime state is unavailable".to_owned()))?
        .map_err(LogSessionError::Refused)?;
    let log_id = crate::synchronization::operation_store::log_id(context.scope.digest());
    let mut logs = std::collections::BTreeMap::new();
    for author in &seed.authors {
        let author = crate::synchronization::key_bridge::p2panda_verifying_key(*author)
            .ok_or_else(|| LogSessionError::Protocol("invalid author key".to_owned()))?;
        logs.insert(author, vec![log_id]);
    }
    let view = crate::synchronization::log_view::SqliteLogView::new(
        Arc::clone(receiver),
        crate::synchronization::log_view::ViewContext {
            peer,
            scope: context.scope.clone(),
            log_id,
            work: Arc::clone(&context.work),
        },
        seed,
        limits,
    );
    let role = context.role;
    let scope = context.scope.digest();
    let (outcomes, _sink, _reader) = run_exchange(
        reader,
        sink,
        view.clone(),
        logs,
        Arc::clone(receiver),
        context,
        limits,
        Some(health.session_incoming(scope)),
    )
    .await?;
    let sent_truncated = view.truncated();
    let peer_truncated = match role {
        Role::Initiator => request_application_ack(connection, sent_truncated, fence).await?,
        Role::Responder => acknowledge_application(connection, sent_truncated, fence).await?,
    };
    Ok(ExchangeReport {
        outcomes,
        sent_truncated,
        peer_truncated,
    })
}

/// The initiator half of `cloudless/package-sync/3`.
///
/// The local gate runs before dialling, so an Installation never opens a
/// session for a Workspace it or the peer has left.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn outbound_log_session(
    endpoint: &iroh::Endpoint,
    address: iroh_base::EndpointAddr,
    receiver: Arc<dyn SyncReceiver>,
    sessions: Arc<PeerSessions>,
    health: Arc<crate::synchronization::SyncHealthRegistry>,
    workspace: WorkspaceId,
    package: String,
    peer: PublicIdentity,
    limits: SessionLimits,
    work: Arc<super::peer_sessions::SessionWork>,
) -> Result<ExchangeReport, LogSessionError> {
    outbound_records(
        endpoint,
        address,
        receiver,
        sessions,
        health,
        RecordScope::workspace(&package, workspace),
        peer,
        limits,
        work,
        None,
    )
    .await
}

/// Starts an exact-scope session. On this route the client never falls back or
/// turns a missing ALPN into a Workspace upgrade warning.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn outbound_person_records(
    endpoint: &iroh::Endpoint,
    address: iroh_base::EndpointAddr,
    services: &SyncServices,
    workspace: WorkspaceId,
    package: String,
    id: PersonScopeId,
    peer: PublicIdentity,
    work: Arc<SessionWork>,
) -> Result<ExchangeReport, LogSessionError> {
    let receiver = &services.receiver;
    let session = authorize_person(receiver, &work, workspace, peer).await?;
    let (scope, scoped) = open_person_records(receiver, &work, session, package, id)
        .await
        .map_err(|_| LogSessionError::LocalNotAuthorized)?;
    let fence = PersonSendFence {
        session,
        receiver: Arc::clone(receiver),
        work: Arc::clone(&work),
    };
    outbound_records(
        endpoint,
        address,
        scoped,
        Arc::clone(&services.sessions),
        Arc::clone(&services.health),
        scope,
        peer,
        services.limits,
        work,
        Some(fence),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn outbound_records(
    endpoint: &iroh::Endpoint,
    address: iroh_base::EndpointAddr,
    receiver: Arc<dyn SyncReceiver>,
    sessions: Arc<PeerSessions>,
    health: Arc<crate::synchronization::SyncHealthRegistry>,
    resolved: RecordScope,
    peer: PublicIdentity,
    limits: SessionLimits,
    work: Arc<SessionWork>,
    fence: Option<PersonSendFence>,
) -> Result<ExchangeReport, LogSessionError> {
    let workspace = resolved.workspace;
    let package = resolved.package.clone();
    let mut cancellation = sessions.subscribe(peer);
    let local_cancellation = fence
        .as_ref()
        .map(|_| sessions.subscribe_person_workspace(workspace));
    let scope = package.clone();
    let grant = work
        .receiver_call(&receiver, move |receiver| {
            receiver.authorize_session(peer, workspace, &scope)
        })
        .await
        .map_err(|_| LogSessionError::Transport("runtime state is unavailable".to_owned()))?
        .map_err(|_| LogSessionError::LocalNotAuthorized)?;
    tokio::select! {
        result = outbound_session_body(
            endpoint, address, &receiver, &health, grant, &resolved, peer, limits, work, fence,
        ) => result,
        () = peer_sessions::cancelled(&mut cancellation) => Err(LogSessionError::Cancelled),
        () = peer_sessions::person_workspace_cancelled(local_cancellation) => Err(LogSessionError::Cancelled),
    }
}

#[allow(clippy::too_many_arguments)]
async fn outbound_session_body(
    endpoint: &iroh::Endpoint,
    address: iroh_base::EndpointAddr,
    receiver: &Arc<dyn SyncReceiver>,
    health: &Arc<crate::synchronization::SyncHealthRegistry>,
    grant: SessionGrant,
    resolved: &RecordScope,
    peer: PublicIdentity,
    limits: SessionLimits,
    work: Arc<super::peer_sessions::SessionWork>,
    fence: Option<PersonSendFence>,
) -> Result<ExchangeReport, LogSessionError> {
    let workspace = resolved.workspace;
    let package = &resolved.package;
    let deadline = tokio::time::Instant::now() + limits.session_timeout;
    // A peer that has gone away must be discovered well inside the session
    // budget, so the dial has its own, shorter deadline.
    let connection = timeout(
        limits.connect_timeout,
        endpoint.connect(
            address,
            if resolved.person.is_some() {
                PERSON_RECORDS_ALPN
            } else {
                LOG_SYNC_ALPN
            },
        ),
    )
    .await
    .map_err(|_| LogSessionError::Transport("package sync dial timed out".to_owned()))?
    .map_err(|error| {
        if resolved.person.is_some() {
            private_connect_error(error)
        } else {
            connect_error(error)
        }
    })?;
    if fence.is_some() && connection.remote_id() != peer.as_public_key() {
        return Err(LogSessionError::LocalNotAuthorized);
    }
    let (send, receive) = connection
        .open_bi()
        .await
        .map_err(|error| transport_error(&connection, &error))?;
    let mut reader = FrameReader::spawn(receive, limits);
    let read_failure = reader.failure_handle();
    // The initiator's next inbound frame is the `Welcome`.
    reader.set_phase(FramePhase::Handshake);
    let write_failure = FrameFailure::new();
    let mut sink = transport_sink(send, limits, fence.clone()).sink_map_err({
        let write_failure = write_failure.clone();
        move |error| write_failure.record(error)
    });
    let hello = if let Some(person) = resolved.person {
        LogSyncWire::PersonHello {
            workspace: *workspace.as_bytes(),
            package: package.to_owned(),
            scope: person.id,
            membership_version: grant.membership_version,
            content_key_id: grant.content_key_id,
        }
    } else {
        LogSyncWire::Hello {
            workspace: *workspace.as_bytes(),
            package: package.to_owned(),
            membership_version: grant.membership_version,
            content_key_id: grant.content_key_id,
        }
    };
    sink.send(hello)
        .await
        .map_err(|error| transport_error(&connection, &error))?;
    let welcome = match reader.next_wire().await {
        Ok(wire) => wire,
        Err(error) => return Err(refusal_from_close(&connection, error).await),
    };
    let (remote_version, remote_key, welcome_bundle) = match welcome {
        LogSyncWire::Welcome {
            membership_version,
            content_key_id,
            protection,
        } => (membership_version, content_key_id, protection),
        LogSyncWire::Refused { reason } => {
            return Err(LogSessionError::Refused(
                Refusal::from_reason(reason).unwrap_or(Refusal::Unavailable),
            ));
        }
        _ => return Err(LogSessionError::Protocol("expected a welcome".to_owned())),
    };
    if keys_conflict(resolved, grant.content_key_id, remote_key) {
        let _ = sink
            .send(LogSyncWire::Refused {
                reason: Refusal::KeyMismatch.reason(),
            })
            .await;
        connection.close(CLOSE_KEY_MISMATCH.into(), b"key mismatch");
        return Err(LogSessionError::Refused(Refusal::KeyMismatch));
    }
    import_offered_bundle(
        receiver,
        welcome_bundle,
        workspace,
        package,
        peer,
        &work,
        #[cfg(test)]
        fence.is_some(),
    )
    .await?;
    note_membership_mismatch(receiver, remote_version, &grant, workspace, peer, &work).await;
    let offer = protection_offer(
        receiver, &grant, remote_key, workspace, package, peer, &work,
    )
    .await;
    sink.send(LogSyncWire::Ready {
        protection: offer.map(ProtectionBundleWire::from_bundle),
    })
    .await
    .map_err(|error| transport_error(&connection, &error))?;
    reader.set_phase(if fence.is_some() {
        FramePhase::PersonSession
    } else {
        FramePhase::Session
    });
    let result = exchange_and_acknowledge(
        &connection,
        reader,
        sink,
        receiver,
        health,
        ExchangeContext {
            peer,
            scope: resolved.clone(),
            role: Role::Initiator,
            work,
        },
        limits,
        fence.as_ref(),
    )
    .await;
    match result {
        Ok(report) => Ok(report),
        // The peer's close code says why it stopped; the local stream error is
        // only the symptom.
        Err(error) => Err(exchange_failure_reason(
            &connection,
            error,
            read_failure.take(),
            write_failure.take(),
            deadline,
        )
        .await),
    }
}

/// Names why an exchange failed, preferring the reason the peer gave.
///
/// A peer that refuses a session ends its streams before its close code
/// arrives: a stop or the end of its stream reaches this side first. When the
/// failure is that symptom, the close code is awaited, within the session
/// deadline, instead of being read once and missed. A failure this side found
/// on its own is mapped at once, because then the peer is waiting for this
/// side, not the other way round.
async fn exchange_failure_reason(
    connection: &Connection,
    error: LogSessionError,
    read: Option<FrameError>,
    written: Option<FrameError>,
    deadline: tokio::time::Instant,
) -> LogSessionError {
    if let Some(FrameError::Stopped(code)) = written
        && let Some(reason) = close_code_reason(code)
    {
        return reason;
    }
    let refused_here = read.as_ref().is_some_and(FrameError::is_refusal);
    let peer_ended =
        written.is_some() || matches!(read, Some(FrameError::Closed | FrameError::Io(_)));
    let closed = match connection.close_reason() {
        Some(reason) => Some(reason),
        None if peer_ended && !refused_here => {
            tokio::time::timeout_at(deadline, connection.closed())
                .await
                .ok()
        }
        None => None,
    };
    if let Some(iroh::endpoint::ConnectionError::ApplicationClosed(close)) = closed
        && let Some(reason) = close_code_reason(u64::from(close.error_code))
    {
        return reason;
    }
    error
}

/// Reads the reason a peer gave for closing, when it gave one this side knows.
fn peer_close_reason(connection: &Connection) -> Option<LogSessionError> {
    let iroh::endpoint::ConnectionError::ApplicationClosed(close) = connection.close_reason()?
    else {
        return None;
    };
    close_code_reason(u64::from(close.error_code))
}

/// Maps a stream failure onto the reason the peer gave for closing, when it
/// gave one. A write or read that fails because the peer closed the connection
/// says nothing useful on its own.
fn transport_error(connection: &Connection, error: &impl std::fmt::Display) -> LogSessionError {
    peer_close_reason(connection).unwrap_or_else(|| LogSessionError::Transport(error.to_string()))
}

/// Maps a dial that the responder refused onto the reason it gave.
///
/// A responder that is at its concurrency bound closes the connection during
/// the dial, so the reason arrives as a connect failure rather than as a frame.
fn connect_error(error: iroh::endpoint::ConnectError) -> LogSessionError {
    if crate::network::no_common_protocol(&error) {
        return LogSessionError::UpgradeRequired;
    }
    if let iroh::endpoint::ConnectError::Connection {
        source: iroh::endpoint::ConnectionError::ApplicationClosed(close),
        ..
    } = &error
        && let Some(reason) = close_code_reason(u64::from(close.error_code))
    {
        return reason;
    }
    LogSessionError::Transport(error.to_string())
}

fn private_connect_error(error: iroh::endpoint::ConnectError) -> LogSessionError {
    if crate::network::no_common_protocol(&error) {
        return LogSessionError::Transport("peer does not support Person records".to_owned());
    }
    connect_error(error)
}

async fn authorize_person(
    receiver: &Arc<dyn SyncReceiver>,
    work: &Arc<SessionWork>,
    workspace: WorkspaceId,
    peer: PublicIdentity,
) -> Result<PersonSession, LogSessionError> {
    work.receiver_call(receiver, move |receiver| {
        receiver.authorize_person(peer, workspace)
    })
    .await
    .map_err(|_| LogSessionError::LocalNotAuthorized)?
    .map_err(|_| LogSessionError::LocalNotAuthorized)
}

async fn open_person_records(
    receiver: &Arc<dyn SyncReceiver>,
    work: &Arc<SessionWork>,
    session: PersonSession,
    package: String,
    id: PersonScopeId,
) -> Result<(RecordScope, Arc<dyn SyncReceiver>), Refusal> {
    work.receiver_call(receiver, move |receiver| {
        receiver.open_person_records(session, &package, id)
    })
    .await
    .unwrap_or(Err(Refusal::Unavailable))
}

/// Names the failure a peer's close code stands for, when this side knows it.
fn close_code_reason(code: u64) -> Option<LogSessionError> {
    if let Some(refusal) = Refusal::from_close_code(code) {
        return Some(LogSessionError::Refused(refusal));
    }
    match u8::try_from(code).ok()? {
        CLOSE_OVERLOADED | CLOSE_PEER_BUSY => Some(LogSessionError::PeerBusy),
        CLOSE_BUDGET_EXCEEDED => Some(LogSessionError::BudgetExceeded),
        _ => None,
    }
}

/// Maps a stream that ended before `Welcome` onto the responder's close code.
///
/// A refusal is sent as a frame and as a close code; the close code is the
/// reliable one, because closing may drop stream data the peer has not read.
async fn refusal_from_close(connection: &Connection, error: FrameError) -> LogSessionError {
    let closed = match connection.close_reason() {
        Some(reason) => Some(reason),
        None => timeout(std::time::Duration::from_secs(2), connection.closed())
            .await
            .ok(),
    };
    if let Some(iroh::endpoint::ConnectionError::ApplicationClosed(close)) = closed
        && let Some(reason) = close_code_reason(u64::from(close.error_code))
    {
        return reason;
    }
    LogSessionError::Transport(error.to_string())
}

/// Releases one inbound slot and one per-peer slot when a session ends.
pub(crate) struct InboundSlot {
    per_peer: Arc<Mutex<HashMap<PublicIdentity, usize>>>,
    active: Arc<AtomicUsize>,
    peer: PublicIdentity,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Drop for InboundSlot {
    fn drop(&mut self) {
        let mut peers = self.per_peer.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = peers.get_mut(&self.peer) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                peers.remove(&self.peer);
            }
        }
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(crate) struct LogSyncHandler {
    stopping: AtomicBool,
    inbound: Arc<Semaphore>,
    per_peer: Arc<Mutex<HashMap<PublicIdentity, usize>>>,
    active: Arc<AtomicUsize>,
    /// How many inbound sessions each peer has been given a slot for, ever.
    #[cfg(test)]
    accepted: Arc<Mutex<HashMap<PublicIdentity, usize>>>,
    services: SyncServices,
    limits: SessionLimits,
}

impl std::fmt::Debug for LogSyncHandler {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LogSyncHandler")
            .finish_non_exhaustive()
    }
}

impl LogSyncHandler {
    pub(crate) fn new(services: SyncServices, limits: SessionLimits) -> Self {
        Self {
            stopping: AtomicBool::new(false),
            inbound: Arc::new(Semaphore::new(limits.inbound_sessions)),
            per_peer: Arc::new(Mutex::new(HashMap::new())),
            active: Arc::new(AtomicUsize::new(0)),
            #[cfg(test)]
            accepted: Arc::new(Mutex::new(HashMap::new())),
            services,
            limits,
        }
    }

    pub(crate) fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
    }

    /// How many inbound sessions hold a slot right now.
    #[cfg(test)]
    pub(crate) fn active_for_test(&self) -> usize {
        self.active.load(Ordering::Acquire)
    }

    /// Holds real admission capacity without a silent connection's Hello expiry.
    #[cfg(test)]
    pub(crate) fn hold_slot_for_test(
        &self,
        peer: PublicIdentity,
    ) -> Arc<super::peer_sessions::SessionWork> {
        self.services
            .sessions
            .begin_work(
                self.take_slot(peer)
                    .expect("test responder slot is available"),
            )
            .expect("test responder is accepting work")
    }

    /// How many inbound sessions this peer has ever been given a slot for.
    #[cfg(test)]
    pub(crate) fn accepted_from_for_test(&self, peer: PublicIdentity) -> usize {
        self.accepted
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&peer)
            .copied()
            .unwrap_or(0)
    }

    /// Takes an inbound slot and a per-peer slot, or names which bound refused.
    pub(crate) fn take_slot(
        &self,
        peer: PublicIdentity,
    ) -> Result<InboundSlot, (u8, &'static [u8])> {
        let permit = Arc::clone(&self.inbound)
            .try_acquire_owned()
            .map_err(|_| (CLOSE_OVERLOADED, b"package sync overloaded".as_slice()))?;
        {
            let mut peers = self.per_peer.lock().unwrap_or_else(PoisonError::into_inner);
            let count = peers.entry(peer).or_insert(0);
            if *count >= self.limits.inbound_sessions_per_peer {
                return Err((CLOSE_PEER_BUSY, b"package sync peer busy".as_slice()));
            }
            *count += 1;
        }
        self.active.fetch_add(1, Ordering::AcqRel);
        #[cfg(test)]
        {
            *self
                .accepted
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .entry(peer)
                .or_insert(0) += 1;
        }
        Ok(InboundSlot {
            per_peer: Arc::clone(&self.per_peer),
            active: Arc::clone(&self.active),
            peer,
            _permit: permit,
        })
    }
}

/// The responder half of `cloudless/package-sync/3`.
///
/// Nothing is served — not even the Workspace author list — until both this
/// Installation and the authenticated remote peer are current Members.
async fn run_log_session(
    connection: Connection,
    services: SyncServices,
    peer: PublicIdentity,
    limits: SessionLimits,
    work: Arc<super::peer_sessions::SessionWork>,
) -> Result<(), LogSessionError> {
    let mut cancellation = services.sessions.subscribe(peer);
    tokio::select! {
        result = run_log_session_body(&connection, &services, peer, limits, work) => result,
        () = peer_sessions::cancelled(&mut cancellation) => Err(LogSessionError::Cancelled),
    }
}

async fn run_log_session_body(
    connection: &Connection,
    services: &SyncServices,
    peer: PublicIdentity,
    limits: SessionLimits,
    work: Arc<super::peer_sessions::SessionWork>,
) -> Result<(), LogSessionError> {
    let (send, receive) = connection
        .accept_bi()
        .await
        .map_err(|error| transport_error(connection, &error))?;
    let mut reader = FrameReader::spawn(receive, limits);
    // Bound the opening before interpreting it or consulting private storage.
    let hello = timeout(limits.hello_timeout, reader.next_wire())
        .await
        .map_err(|_| LogSessionError::Protocol("package sync hello timed out".to_owned()))?
        .map_err(|error| transport_error(connection, &error))?;
    let person = match (connection.alpn(), &hello) {
        (
            PERSON_RECORDS_ALPN,
            LogSyncWire::PersonHello { workspace, .. }
            | LogSyncWire::CatalogHello { workspace, .. },
        ) => {
            let workspace = WorkspaceId::from_bytes(*workspace);
            let Ok(session) = authorize_person(&services.receiver, &work, workspace, peer).await
            else {
                return Err(refuse_opening(send, limits, connection, Refusal::NotAuthorized).await);
            };
            Some(session)
        }
        _ => None,
    };
    let local_cancellation = person.map(|session| {
        services
            .sessions
            .subscribe_person_workspace(session.workspace)
    });
    tokio::select! {
        result = respond_to_opening(connection, services, peer, limits, work, send, reader, hello, person) => result,
        () = peer_sessions::person_workspace_cancelled(local_cancellation) => Err(LogSessionError::Cancelled),
    }
}

#[allow(clippy::too_many_arguments)]
async fn respond_to_opening(
    connection: &Connection,
    services: &SyncServices,
    peer: PublicIdentity,
    limits: SessionLimits,
    work: Arc<SessionWork>,
    send: SendStream,
    mut reader: FrameReader,
    hello: LogSyncWire,
    person: Option<PersonSession>,
) -> Result<(), LogSessionError> {
    let receiver = &services.receiver;
    let (resolved, receiver, remote_version, remote_key, fence) = match (connection.alpn(), hello) {
        (
            LOG_SYNC_ALPN,
            LogSyncWire::Hello {
                workspace,
                package,
                membership_version,
                content_key_id,
            },
        ) => {
            if package.is_empty() || package.len() > MAX_PACKAGE_IDENTITY || !package.is_ascii() {
                return Err(LogSessionError::Protocol(
                    "invalid package identity".to_owned(),
                ));
            }
            (
                RecordScope::workspace(&package, WorkspaceId::from_bytes(workspace)),
                Arc::clone(receiver),
                membership_version,
                content_key_id,
                None,
            )
        }
        (
            PERSON_RECORDS_ALPN,
            LogSyncWire::PersonHello {
                package,
                scope,
                membership_version,
                content_key_id,
                ..
            },
        ) => {
            let Some(session) = person else {
                return Err(refuse_opening(send, limits, connection, Refusal::NotAuthorized).await);
            };
            let Ok((resolved, scoped)) =
                open_person_records(receiver, &work, session, package, scope).await
            else {
                return Err(refuse_opening(send, limits, connection, Refusal::NotAuthorized).await);
            };
            let fence = PersonSendFence {
                session,
                receiver: Arc::clone(receiver),
                work: Arc::clone(&work),
            };
            (
                resolved,
                scoped,
                membership_version,
                content_key_id,
                Some(fence),
            )
        }
        (PERSON_RECORDS_ALPN, LogSyncWire::CatalogHello { package, after, .. }) => {
            let Some(session) = person else {
                return Err(refuse_opening(send, limits, connection, Refusal::NotAuthorized).await);
            };
            let page = tokio::select! {
                biased;
                _ = connection.closed() => return Err(LogSessionError::Cancelled),
                result = scan_person_catalog(receiver, &work, session, package, after) => result,
            };
            let Ok(page) = page else {
                return Err(refuse_opening(send, limits, connection, Refusal::NotAuthorized).await);
            };
            let fence = PersonSendFence {
                session,
                receiver: Arc::clone(receiver),
                work,
            };
            let frame = encode_frame(&LogSyncWire::CatalogPage(page), limits)
                .map_err(|error| transport_error(connection, &error))?;
            let mut send = write_transport(
                send,
                frame,
                Some(&fence),
                #[cfg(test)]
                Some(super::peer_sessions::person_fence_for_test::Boundary::Catalog),
            )
            .await
            .map_err(|error| transport_error(connection, &error))?;
            send.finish()
                .map_err(|error| transport_error(connection, &error))?;
            send.stopped()
                .await
                .map_err(|error| transport_error(connection, &error))?;
            return Ok(());
        }
        _ => return Err(LogSessionError::Protocol("missing hello".to_owned())),
    };
    let workspace = resolved.workspace;
    let package = &resolved.package;
    let authorized = work
        .receiver_call(&receiver, {
            let package = package.clone();
            move |receiver| receiver.authorize_session(peer, workspace, &package)
        })
        .await
        .unwrap_or(Err(Refusal::Unavailable));
    let grant = match authorized {
        Ok(grant) => grant,
        Err(refusal) => return Err(refuse_opening(send, limits, connection, refusal).await),
    };
    let mut sink = transport_sink(send, limits, fence.clone());
    // Past the gate the peer may send the larger handshake frames.
    reader.set_phase(FramePhase::Handshake);
    if keys_conflict(&resolved, grant.content_key_id, remote_key) {
        return Err(refuse(&mut sink, connection, Refusal::KeyMismatch).await);
    }
    let bundle = protection_offer(
        &receiver, &grant, remote_key, workspace, package, peer, &work,
    )
    .await;
    sink.send(LogSyncWire::Welcome {
        membership_version: grant.membership_version,
        content_key_id: grant.content_key_id,
        protection: bundle.map(ProtectionBundleWire::from_bundle),
    })
    .await
    .map_err(|error| transport_error(connection, &error))?;
    note_membership_mismatch(&receiver, remote_version, &grant, workspace, peer, &work).await;
    match reader
        .next_wire()
        .await
        .map_err(|error| transport_error(connection, &error))?
    {
        LogSyncWire::Ready { protection } => {
            import_offered_bundle(
                &receiver,
                protection,
                workspace,
                package,
                peer,
                &work,
                #[cfg(test)]
                fence.is_some(),
            )
            .await?;
        }
        LogSyncWire::Refused { reason } => {
            return Err(LogSessionError::Refused(
                Refusal::from_reason(reason).unwrap_or(Refusal::Unavailable),
            ));
        }
        _ => return Err(LogSessionError::Protocol("expected ready".to_owned())),
    }
    reader.set_phase(if fence.is_some() {
        FramePhase::PersonSession
    } else {
        FramePhase::Session
    });
    let scope = resolved.digest();
    let report = exchange_and_acknowledge(
        connection,
        reader,
        sink,
        &receiver,
        &services.health,
        ExchangeContext {
            peer,
            scope: resolved.clone(),
            role: Role::Responder,
            work,
        },
        limits,
        fence.as_ref(),
    )
    .await?;
    // An authenticated inbound session completed its exchange and application
    // acknowledgement. A grant import alone does not establish reachability.
    let observation = Some(crate::synchronization::PeerOutcome::Reachable);
    let truncated = Some(report.sent_truncated || report.peer_truncated);
    if resolved.person.is_some() {
        services
            .health
            .record_person_outcome(scope, peer, observation, truncated);
    } else {
        services
            .health
            .record_outcome(scope, peer, observation, truncated);
    }
    Ok(())
}

async fn refuse_opening(
    send: SendStream,
    limits: SessionLimits,
    connection: &Connection,
    refusal: Refusal,
) -> LogSessionError {
    refuse(&mut transport_sink(send, limits, None), connection, refusal).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn outbound_catalog(
    endpoint: &iroh::Endpoint,
    address: iroh_base::EndpointAddr,
    services: &SyncServices,
    key: super::person_catalog::CatalogKey,
    after: Option<PersonScopeId>,
    generation: i64,
    peer: PublicIdentity,
    work: Arc<SessionWork>,
) -> Result<bool, LogSessionError> {
    let receiver = &services.receiver;
    let mut cancellation = services.sessions.subscribe(peer);
    let local_cancellation = Some(services.sessions.subscribe_person_workspace(key.workspace));
    let session = authorize_person(receiver, &work, key.workspace, peer).await?;
    if session.owner != key.owner {
        return Err(LogSessionError::LocalNotAuthorized);
    }
    let fence = PersonSendFence {
        session,
        receiver: Arc::clone(receiver),
        work: Arc::clone(&work),
    };
    let limits = services.limits;
    let exchange = async {
        let connection = timeout(
            limits.connect_timeout,
            endpoint.connect(address, PERSON_RECORDS_ALPN),
        )
        .await
        .map_err(|_| LogSessionError::Transport("Person catalog dial timed out".to_owned()))?
        .map_err(private_connect_error)?;
        if connection.remote_id() != peer.as_public_key() {
            return Err(LogSessionError::LocalNotAuthorized);
        }
        let (send, receive) = connection
            .open_bi()
            .await
            .map_err(|error| transport_error(&connection, &error))?;
        let mut reader = FrameReader::spawn(
            receive,
            SessionLimits {
                control_frames: 1,
                ..limits
            },
        );
        reader.set_phase(FramePhase::Catalog);
        let wire = LogSyncWire::CatalogHello {
            workspace: *key.workspace.as_bytes(),
            package: key.package.clone(),
            after,
        };
        let frame =
            encode_frame(&wire, limits).map_err(|error| transport_error(&connection, &error))?;
        let mut send = write_transport(
            send,
            frame,
            Some(&fence),
            #[cfg(test)]
            None,
        )
        .await
        .map_err(|error| transport_error(&connection, &error))?;
        send.finish()
            .map_err(|error| transport_error(&connection, &error))?;
        let page = match reader.next_wire().await {
            Ok(LogSyncWire::CatalogPage(page)) => page,
            Ok(LogSyncWire::Refused { .. }) => {
                return Err(LogSessionError::Refused(Refusal::NotAuthorized));
            }
            Ok(_) => {
                return Err(LogSessionError::Protocol(
                    "expected a Person catalog page".to_owned(),
                ));
            }
            Err(error) => return Err(refusal_from_close(&connection, error).await),
        };
        #[cfg(test)]
        let work_for_test = Arc::clone(&work);
        work.receiver_call(receiver, move |receiver| {
            #[cfg(test)]
            let (_, held) = work_for_test.prepare_person_boundary(
                Some(super::peer_sessions::person_fence_for_test::Boundary::ApplyCatalog),
                0,
                0,
            );
            let result =
                receiver.import_catalog_page(session, &key.package, generation, after, page);
            #[cfg(test)]
            if let Some(held) = held {
                held.admitted(result.as_ref().ok().map(|_| 1));
            }
            result
        })
        .await
        .map_err(|_| LogSessionError::Cancelled)?
    };
    tokio::select! {
        result = exchange => result,
        () = peer_sessions::cancelled(&mut cancellation) => Err(LogSessionError::Cancelled),
        () = peer_sessions::person_workspace_cancelled(local_cancellation) => Err(LogSessionError::Cancelled),
    }
}

async fn scan_person_catalog(
    receiver: &Arc<dyn SyncReceiver>,
    work: &Arc<SessionWork>,
    session: PersonSession,
    package: String,
    after: Option<PersonScopeId>,
) -> Result<CatalogPage, Refusal> {
    let package: Arc<str> = package.into();
    let mut scan = CatalogScan::new(after, PERSON_CATALOG_PAGE_ENTRIES);
    loop {
        let package = Arc::clone(&package);
        #[cfg(test)]
        let probe = Arc::clone(work);
        // One bounded callback per lock hold. The enclosing session can cancel
        // or time out between callbacks; the next callback rechecks authority.
        let (batch, resumed) = work
            .receiver_call(receiver, move |receiver| {
                let batch = receiver.scan_person_catalog(session, &package, &mut scan)?;
                #[cfg(test)]
                if let (_, Some(observation)) = probe.prepare_person_boundary(
                    Some(super::peer_sessions::person_fence_for_test::Boundary::CatalogScan),
                    0,
                    batch.rows_examined,
                ) {
                    observation.admitted(Some(batch.rows_examined));
                }
                Ok::<_, Refusal>((batch, scan))
            })
            .await
            .unwrap_or(Err(Refusal::Unavailable))?;
        scan = resumed;
        if batch.complete {
            let (entries, next) = scan.finish();
            return Ok(CatalogPage { entries, next });
        }
        tokio::task::yield_now().await;
    }
}

/// Sends the refusal frame and closes with the matching code.
async fn refuse(
    sink: &mut (impl futures_util::Sink<LogSyncWire, Error = FrameError> + Unpin),
    connection: &Connection,
    refusal: Refusal,
) -> LogSessionError {
    let _ = sink
        .send(LogSyncWire::Refused {
            reason: refusal.reason(),
        })
        .await;
    match refusal {
        Refusal::NotAuthorized => connection.close(CLOSE_NOT_AUTHORIZED.into(), b"not authorized"),
        Refusal::Unavailable => connection.close(CLOSE_UNAVAILABLE.into(), b"unavailable"),
        Refusal::KeyMismatch => connection.close(CLOSE_KEY_MISMATCH.into(), b"key mismatch"),
    }
    LogSessionError::Refused(refusal)
}

impl ProtocolHandler for LogSyncHandler {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        if self.stopping.load(Ordering::Acquire) {
            connection.close(CLOSE_UNAVAILABLE.into(), b"package sync unavailable");
            return Ok(());
        }
        let peer = PublicIdentity::from_bytes(*connection.remote_id().as_bytes())
            .map_err(|_| AcceptError::from(std::io::Error::other("invalid peer")))?;
        // Concurrency is bounded before a single byte is read from the peer.
        let slot = match self.take_slot(peer) {
            Ok(slot) => slot,
            Err((code, reason)) => {
                connection.close(code.into(), reason);
                return Ok(());
            }
        };
        let Some(work) = self.services.sessions.begin_work(slot) else {
            connection.close(CLOSE_UNAVAILABLE.into(), b"package sync unavailable");
            return Ok(());
        };
        let result = timeout(
            self.limits.session_timeout,
            run_log_session(
                connection.clone(),
                self.services.clone(),
                peer,
                self.limits,
                work,
            ),
        )
        .await;
        match result {
            Ok(Ok(())) => {}
            // A refusal has already closed the connection with its own code.
            Ok(Err(LogSessionError::Refused(_))) => {}
            Ok(Err(error)) => {
                connection.close(error.close_code().into(), error.close_reason());
            }
            Err(_) => {
                connection.close(CLOSE_INVALID.into(), b"log sync invalid or timed out");
            }
        }
        Ok(())
    }

    async fn shutdown(&self) {
        self.stop();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    use std::sync::Mutex as StdMutex;

    /// A scripted Core seam. It exists only to inject a rejection: everything
    /// under test — the skipped-author set and the batching — is real.
    #[derive(Default)]
    pub(crate) struct ScriptedReceiver {
        rejected_author: StdMutex<Option<p2panda_core::VerifyingKey>>,
        seen: StdMutex<Vec<(p2panda_core::VerifyingKey, u32)>>,
        batches: StdMutex<Vec<usize>>,
    }

    impl SyncReceiver for ScriptedReceiver {
        fn authorize_session(
            &self,
            _peer: PublicIdentity,
            _workspace: WorkspaceId,
            _package: &str,
        ) -> Result<SessionGrant, Refusal> {
            Ok(SessionGrant {
                membership_version: [0; 32],
                content_key_id: None,
            })
        }

        fn protection_bundle_for(
            &self,
            _workspace: WorkspaceId,
            _package: &str,
            _recipient: PublicIdentity,
        ) -> Result<Option<ProtectionBundle>, SyncRejection> {
            Ok(None)
        }

        fn import_protection_bundle(
            &self,
            _peer: PublicIdentity,
            _workspace: WorkspaceId,
            _package: &str,
            _bundle: ProtectionBundle,
        ) -> Result<usize, SyncRejection> {
            Ok(0)
        }

        fn session_seed(
            &self,
            _peer: PublicIdentity,
            _workspace: WorkspaceId,
            _package: &str,
        ) -> Result<SessionSeed, Refusal> {
            Ok(SessionSeed::default())
        }

        fn range_sizes(
            &self,
            _peer: PublicIdentity,
            _workspace: WorkspaceId,
            _package: &str,
            _author: PublicIdentity,
            _after: Option<u32>,
            _until: Option<u32>,
            _limit: usize,
        ) -> Result<Vec<(u32, usize)>, SyncRejection> {
            Ok(Vec::new())
        }

        fn load_range_page(
            &self,
            _peer: PublicIdentity,
            _workspace: WorkspaceId,
            _package: &str,
            _author: PublicIdentity,
            _from: u32,
            _until: u32,
            _rows: usize,
        ) -> Result<Vec<ReplicationEntry>, RangeLoadError> {
            Ok(Vec::new())
        }

        fn receive_operation(
            &self,
            _peer: PublicIdentity,
            _workspace: WorkspaceId,
            _package: &str,
            operation: Operation<()>,
        ) -> Result<OperationOutcome, FatalSyncError> {
            let author = operation.header.verifying_key;
            self.seen
                .lock()
                .unwrap()
                .push((author, operation.header.seq_num));
            if *self.rejected_author.lock().unwrap() == Some(author) {
                Ok(OperationOutcome::Rejected(RejectReason::Conflict))
            } else {
                Ok(OperationOutcome::Applied)
            }
        }

        fn receive_operations(
            &self,
            peer: PublicIdentity,
            workspace: WorkspaceId,
            package: &str,
            operations: Vec<Operation<()>>,
        ) -> Result<Vec<OperationOutcome>, FatalSyncError> {
            self.batches.lock().unwrap().push(operations.len());
            operations
                .into_iter()
                .map(|operation| self.receive_operation(peer, workspace, package, operation))
                .collect()
        }
    }

    pub(crate) fn test_peer(seed: u8) -> PublicIdentity {
        PublicIdentity::from_bytes(
            *iroh_base::SecretKey::from_bytes(&[seed; 32])
                .public()
                .as_bytes(),
        )
        .unwrap()
    }

    impl ScriptedReceiver {
        pub(crate) fn reject(&self, author: p2panda_core::VerifyingKey) {
            *self.rejected_author.lock().unwrap() = Some(author);
        }

        pub(crate) fn seen(&self) -> Vec<(p2panda_core::VerifyingKey, u32)> {
            self.seen.lock().unwrap().clone()
        }

        pub(crate) fn batches(&self) -> Vec<usize> {
            self.batches.lock().unwrap().clone()
        }
    }

    #[test]
    fn refusal_reasons_and_close_codes_are_distinct_value_spaces() {
        assert_eq!(Refusal::NotAuthorized.reason(), 1);
        assert_eq!(Refusal::Unavailable.reason(), 2);
        assert_eq!(Refusal::KeyMismatch.reason(), 3);
        for refusal in [
            Refusal::NotAuthorized,
            Refusal::Unavailable,
            Refusal::KeyMismatch,
        ] {
            assert_eq!(Refusal::from_reason(refusal.reason()), Some(refusal));
        }
        assert_eq!(
            Refusal::from_close_code(u64::from(CLOSE_NOT_AUTHORIZED)),
            Some(Refusal::NotAuthorized)
        );
        assert_eq!(
            Refusal::from_close_code(u64::from(CLOSE_UNAVAILABLE)),
            Some(Refusal::Unavailable)
        );
        assert_eq!(
            Refusal::from_close_code(u64::from(CLOSE_KEY_MISMATCH)),
            Some(Refusal::KeyMismatch)
        );
        assert_eq!(Refusal::from_reason(9), None);
        assert_eq!(Refusal::from_close_code(u64::from(CLOSE_INVALID)), None);
        assert_eq!(
            Refusal::from_close_code(u64::from(CLOSE_BUDGET_EXCEEDED)),
            None
        );
    }

    #[test]
    fn a_budget_refusal_closes_with_its_own_code() {
        assert_eq!(
            LogSessionError::BudgetExceeded.close_code(),
            CLOSE_BUDGET_EXCEEDED
        );
        assert_eq!(
            LogSessionError::Protocol("x".to_owned()).close_code(),
            CLOSE_INVALID
        );
    }

    #[test]
    fn application_acknowledgements_carry_a_truncation_byte() {
        let mut request = APPLICATION_ACK_REQUEST.to_vec();
        request.push(1);
        assert_eq!(
            parse_truncated_suffix(&request, APPLICATION_ACK_REQUEST),
            Ok(true)
        );
        let mut reply = APPLICATION_ACK.to_vec();
        reply.push(0);
        assert_eq!(parse_truncated_suffix(&reply, APPLICATION_ACK), Ok(false));
        assert!(parse_truncated_suffix(APPLICATION_ACK, APPLICATION_ACK).is_err());
        let mut invalid = APPLICATION_ACK.to_vec();
        invalid.push(2);
        assert!(parse_truncated_suffix(&invalid, APPLICATION_ACK).is_err());
    }

    #[test]
    fn handshake_frames_round_trip_within_the_hello_bound() {
        let hello = LogSyncWire::Hello {
            workspace: [3; 16],
            package: "cloudless.test".to_owned(),
            membership_version: [4; 32],
            content_key_id: Some([5; 32]),
        };
        let bytes = postcard::to_stdvec(&hello).unwrap();
        assert!(bytes.len() <= SessionLimits::CURRENT.hello_bytes);
        assert!(matches!(
            postcard::from_bytes::<LogSyncWire>(&bytes).unwrap(),
            LogSyncWire::Hello { package, .. } if package == "cloudless.test"
        ));
    }

    const TEST_ALPN: &[u8] = b"cloudless/test-close-reasons/1";

    async fn loopback_endpoint(seed: u8, alpns: Vec<Vec<u8>>) -> iroh::Endpoint {
        iroh::Endpoint::builder(iroh::endpoint::presets::N0)
            .secret_key(iroh_base::SecretKey::from_bytes(&[seed; 32]))
            .alpns(alpns)
            .relay_mode(iroh::RelayMode::Disabled)
            .clear_address_lookup()
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap()
    }

    /// Two loopback endpoints joined by one connection, and one stream that
    /// carries `opening` from the dialler before the acceptor takes it.
    struct StreamPair {
        _endpoints: (iroh::Endpoint, iroh::Endpoint),
        dialler: Connection,
        send: iroh::endpoint::SendStream,
        acceptor: Connection,
        receive: iroh::endpoint::RecvStream,
    }

    async fn stream_pair(seed: u8, opening: &LogSyncWire) -> StreamPair {
        let accepting = loopback_endpoint(seed, vec![TEST_ALPN.to_vec()]).await;
        let dialling = loopback_endpoint(seed.wrapping_add(1), Vec::new()).await;
        let address = accepting.bound_sockets().into_iter().fold(
            iroh_base::EndpointAddr::new(accepting.id()),
            iroh_base::EndpointAddr::with_ip_addr,
        );
        let (dialler, acceptor) = tokio::join!(dialling.connect(address, TEST_ALPN), async {
            accepting.accept().await.unwrap().await
        });
        let (dialler, acceptor) = (dialler.unwrap(), acceptor.unwrap());
        let (mut send, _) = dialler.open_bi().await.unwrap();
        let bytes = postcard::to_stdvec(opening).unwrap();
        send.write_all(&u32::try_from(bytes.len()).unwrap().to_be_bytes())
            .await
            .unwrap();
        send.write_all(&bytes).await.unwrap();
        let (_, receive) = acceptor.accept_bi().await.unwrap();
        StreamPair {
            _endpoints: (accepting, dialling),
            dialler,
            send,
            acceptor,
            receive,
        }
    }

    /// A responder that refuses at its budget drops its reader's stream, which
    /// sends `STOP_SENDING(0)`, and only then closes the connection with 7. The
    /// initiator sees the anonymous stop first and must still name the budget.
    ///
    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test]
    async fn stop_zero_then_close_budget_maps_to_budget_exceeded() {
        let mut pair = stream_pair(41, &LogSyncWire::Ready { protection: None }).await;
        pair.receive.stop(0_u32.into()).unwrap();
        assert_eq!(
            pair.send
                .stopped()
                .await
                .unwrap()
                .map(iroh::endpoint::VarInt::into_inner),
            Some(0)
        );
        let mut sink = frame_sink(pair.send, SessionLimits::CURRENT);
        let written = sink
            .send(LogSyncWire::Ready { protection: None })
            .await
            .unwrap_err();
        assert_eq!(written, FrameError::Stopped(0));
        assert!(
            pair.dialler.close_reason().is_none(),
            "the budget close code has not been sent yet"
        );

        let deadline = tokio::time::Instant::now() + SessionLimits::CURRENT.session_timeout;
        let (reason, ()) = tokio::join!(
            exchange_failure_reason(
                &pair.dialler,
                LogSessionError::Protocol(written.to_string()),
                None,
                Some(written.clone()),
                deadline,
            ),
            async {
                pair.acceptor.close(
                    CLOSE_BUDGET_EXCEEDED.into(),
                    b"package sync session budget exceeded",
                );
            },
        );
        assert_eq!(reason, LogSessionError::BudgetExceeded);
    }

    /// A reader that refuses a frame over the budget stops the stream with the
    /// budget code, and the initiator names the budget from the stop alone.
    ///
    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test]
    async fn a_reader_budget_refusal_stops_the_stream_with_code_7() {
        let pair = stream_pair(43, &LogSyncWire::Ready { protection: None }).await;
        let limits = SessionLimits {
            control_frames: 0,
            ..SessionLimits::CURRENT
        };
        let mut reader = FrameReader::spawn(pair.receive, limits);
        reader.set_phase(FramePhase::Session);
        assert_eq!(
            reader.next_wire().await.unwrap_err(),
            FrameError::BudgetExceeded
        );
        assert_eq!(
            pair.send
                .stopped()
                .await
                .unwrap()
                .map(iroh::endpoint::VarInt::into_inner),
            Some(u64::from(CLOSE_BUDGET_EXCEEDED))
        );
        let written = frame_sink(pair.send, SessionLimits::CURRENT)
            .send(LogSyncWire::Ready { protection: None })
            .await
            .unwrap_err();
        let deadline = tokio::time::Instant::now() + SessionLimits::CURRENT.session_timeout;
        assert_eq!(
            exchange_failure_reason(
                &pair.dialler,
                LogSessionError::Protocol(written.to_string()),
                None,
                Some(written),
                deadline,
            )
            .await,
            LogSessionError::BudgetExceeded
        );
        drop(reader);
        pair.acceptor.close(0_u32.into(), b"done");
    }

    /// The session, not the reader task, refuses an announced total over the
    /// budget. Dropping the reader then stops the stream with the budget code
    /// instead of the implicit zero.
    ///
    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test]
    async fn a_session_budget_refusal_stops_the_stream_with_code_7() {
        use futures_util::StreamExt;

        let limits = SessionLimits {
            operations: 1,
            ..SessionLimits::CURRENT
        };
        let announcement = LogSyncWire::Message(p2panda_sync::protocols::LogSyncMessage::PreSync {
            total_operations: 2,
            total_bytes: 0,
        });
        let pair = stream_pair(45, &announcement).await;
        let reader = FrameReader::spawn(pair.receive, limits);
        reader.set_phase(FramePhase::Session);
        let mut messages = reader.messages(limits);
        assert_eq!(
            messages.next().await.unwrap().unwrap_err(),
            FrameError::BudgetExceeded
        );
        drop(messages);
        assert_eq!(
            pair.send
                .stopped()
                .await
                .unwrap()
                .map(iroh::endpoint::VarInt::into_inner),
            Some(u64::from(CLOSE_BUDGET_EXCEEDED))
        );
        pair.acceptor.close(0_u32.into(), b"done");
    }
}
