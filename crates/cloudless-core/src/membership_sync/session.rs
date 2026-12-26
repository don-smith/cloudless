//! The initiator half of `cloudless/membership-sync/2`.

use std::collections::BTreeSet;
use std::sync::Arc;

use iroh_base::EndpointAddr;

use crate::membership::replication::{MAX_REPLICATION_BYTES, MAX_REPLICATION_OPERATIONS};
use crate::{PublicIdentity, WorkspaceId};

use super::wire::{
    FIRST_FRAME_MAX, MembershipSyncFrame, OPERATION_FRAME_MAX, WireError, read_frame, typed_ids,
    wire_ids, write_frame,
};
use super::{
    MEMBERSHIP_DIAL_TIMEOUT, MEMBERSHIP_SESSION_TIMEOUT, MEMBERSHIP_SYNC_ALPN, MembershipReplica,
    MembershipSessionError, MembershipSessionReport, ReplicaError,
};

/// QUIC close codes, from the design's table. A `Refused` frame reason is a
/// different value space and never doubles as a close code.
pub(crate) const CLOSE_DONE: u8 = 0;
pub(crate) const CLOSE_UNAVAILABLE: u8 = 1;
pub(crate) const CLOSE_OVERLOADED: u8 = 2;
pub(crate) const CLOSE_PEER_BUSY: u8 = 3;
pub(crate) const CLOSE_INVALID: u8 = 4;

/// Runs one replica call on a blocking thread, so no session ever holds the
/// runtime mutex on a Tokio worker.
pub(crate) async fn on_replica<T, F>(call: F) -> Result<T, MembershipSessionError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ReplicaError> + Send + 'static,
{
    match tokio::task::spawn_blocking(call).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(ReplicaError::Invalid)) => Err(MembershipSessionError::Invalid),
        Ok(Err(ReplicaError::Unavailable)) => Err(MembershipSessionError::Transport(
            "local membership state is unavailable".to_owned(),
        )),
        Ok(Err(ReplicaError::Storage)) => Err(MembershipSessionError::Transport(
            "local membership storage failed".to_owned(),
        )),
        Err(_) => Err(MembershipSessionError::Transport(
            "membership replica task failed".to_owned(),
        )),
    }
}

/// Counts what one direction of a session carried, against both bounds.
pub(crate) struct ReceiveBudget {
    operations: usize,
    bytes: usize,
}

impl ReceiveBudget {
    pub(crate) const fn new() -> Self {
        Self {
            operations: 0,
            bytes: 0,
        }
    }

    pub(crate) fn admit(&mut self, envelope_len: usize) -> Result<(), MembershipSessionError> {
        self.operations += 1;
        self.bytes = self
            .bytes
            .checked_add(envelope_len)
            .ok_or(MembershipSessionError::Invalid)?;
        if self.operations > MAX_REPLICATION_OPERATIONS || self.bytes > MAX_REPLICATION_BYTES {
            return Err(MembershipSessionError::Invalid);
        }
        Ok(())
    }

    pub(crate) const fn operations(&self) -> usize {
        self.operations
    }
}

pub(crate) async fn send_operations(
    send: &mut iroh::endpoint::SendStream,
    envelopes: Vec<Vec<u8>>,
) -> Result<usize, WireError> {
    let mut sent = 0;
    for canonical_envelope in envelopes {
        write_frame(
            send,
            &MembershipSyncFrame::Operation { canonical_envelope },
            OPERATION_FRAME_MAX,
        )
        .await?;
        sent += 1;
    }
    Ok(sent)
}

/// Dials `peer` and reconciles one Workspace's membership with it.
pub(crate) async fn run_membership_session(
    endpoint: &iroh::Endpoint,
    address: EndpointAddr,
    replica: Arc<dyn MembershipReplica>,
    workspace: WorkspaceId,
    peer: PublicIdentity,
) -> Result<MembershipSessionReport, MembershipSessionError> {
    let deadline = tokio::time::Instant::now() + MEMBERSHIP_SESSION_TIMEOUT;
    let summary = {
        let replica = Arc::clone(&replica);
        on_replica(move || replica.summary(workspace)).await?
    };
    // An Installation only dials for a Workspace it holds; anything else is a
    // scheduling bug, not a peer problem.
    let summary = summary.ok_or(MembershipSessionError::Invalid)?;
    // A peer that has gone away is only discovered by a dial that does not
    // complete, so the dial is bounded well inside the session budget.
    let connection = tokio::time::timeout(
        MEMBERSHIP_DIAL_TIMEOUT,
        endpoint.connect(address, MEMBERSHIP_SYNC_ALPN),
    )
    .await
    .map_err(|_| MembershipSessionError::Transport("membership peer dial timed out".to_owned()))?
    .map_err(connect_error)?;
    let result = match exchange(&connection, &replica, workspace, peer, summary).await {
        Ok(report) => Ok(report),
        Err(ExchangeFailure::Session(error)) => Err(error),
        // The stream ending is only the symptom of the responder closing: its
        // close code says why, and it can arrive after the stream ends.
        Err(ExchangeFailure::PeerClosed(detail)) => Err(peer_close_reason(&connection, deadline)
            .await
            .unwrap_or(MembershipSessionError::Transport(detail))),
    };
    match &result {
        Ok(_) => connection.close(CLOSE_DONE.into(), b"done"),
        Err(MembershipSessionError::Invalid | MembershipSessionError::Protocol(_)) => {
            connection.close(CLOSE_INVALID.into(), b"membership sync invalid");
        }
        Err(_) => connection.close(CLOSE_UNAVAILABLE.into(), b"membership sync unavailable"),
    }
    result
}

/// Why one exchange stopped: a failure this side can name, or the peer's
/// streams ending, whose reason is the responder's close code.
enum ExchangeFailure {
    Session(MembershipSessionError),
    PeerClosed(String),
}

impl From<MembershipSessionError> for ExchangeFailure {
    fn from(error: MembershipSessionError) -> Self {
        Self::Session(error)
    }
}

impl From<WireError> for ExchangeFailure {
    fn from(error: WireError) -> Self {
        match error {
            WireError::Closed => Self::PeerClosed(error.to_string()),
            WireError::TooLarge | WireError::Malformed => Self::Session(error.into()),
        }
    }
}

/// Names the refusal a responder's close code stands for, when it is one.
fn close_code_reason(code: u64) -> Option<MembershipSessionError> {
    match u8::try_from(code).ok()? {
        CLOSE_UNAVAILABLE => Some(MembershipSessionError::Unavailable),
        CLOSE_OVERLOADED | CLOSE_PEER_BUSY => Some(MembershipSessionError::Busy),
        CLOSE_INVALID => Some(MembershipSessionError::Invalid),
        _ => None,
    }
}

/// Waits, within the session deadline, for the responder's close code and
/// names the refusal it stands for.
async fn peer_close_reason(
    connection: &iroh::endpoint::Connection,
    deadline: tokio::time::Instant,
) -> Option<MembershipSessionError> {
    let closed = match connection.close_reason() {
        Some(reason) => reason,
        None => tokio::time::timeout_at(deadline, connection.closed())
            .await
            .ok()?,
    };
    let iroh::endpoint::ConnectionError::ApplicationClosed(close) = closed else {
        return None;
    };
    close_code_reason(u64::from(close.error_code))
}

/// A responder at its bound can close the connection during the dial, so its
/// reason arrives as a connect failure rather than as a stream ending.
fn connect_error(error: iroh::endpoint::ConnectError) -> MembershipSessionError {
    if crate::network::no_common_protocol(&error) {
        return MembershipSessionError::UpgradeRequired;
    }
    if let iroh::endpoint::ConnectError::Connection {
        source: iroh::endpoint::ConnectionError::ApplicationClosed(close),
        ..
    } = &error
        && let Some(reason) = close_code_reason(u64::from(close.error_code))
    {
        return reason;
    }
    MembershipSessionError::Transport(error.to_string())
}

async fn exchange(
    connection: &iroh::endpoint::Connection,
    replica: &Arc<dyn MembershipReplica>,
    workspace: WorkspaceId,
    peer: PublicIdentity,
    summary: super::MembershipSummary,
) -> Result<MembershipSessionReport, ExchangeFailure> {
    let (mut send, mut receive) = connection
        .open_bi()
        .await
        .map_err(|error| ExchangeFailure::PeerClosed(error.to_string()))?;
    write_frame(
        &mut send,
        &MembershipSyncFrame::Hello {
            workspace: *workspace.as_bytes(),
            version: summary.version,
            operation_ids: wire_ids(&summary.operation_ids),
        },
        FIRST_FRAME_MAX,
    )
    .await?;

    let want = match read_frame(&mut receive, FIRST_FRAME_MAX).await? {
        MembershipSyncFrame::Want { operation_ids } => operation_ids,
        MembershipSyncFrame::Refused { .. } => {
            return Ok(MembershipSessionReport {
                sent: 0,
                received: 0,
                refused: true,
            });
        }
        _ => {
            return Err(MembershipSessionError::Protocol("expected a want".to_owned()).into());
        }
    };

    // What the responder demonstrably holds of what this Installation holds.
    // Disclosing against that set yields exactly the wanted operations this
    // peer is entitled to, with no second filter.
    let wanted = typed_ids(&want).into_iter().collect::<BTreeSet<_>>();
    let peer_has = summary
        .operation_ids
        .iter()
        .filter(|id| !wanted.contains(*id))
        .copied()
        .collect::<BTreeSet<_>>();
    let disclosed = {
        let replica = Arc::clone(replica);
        on_replica(move || replica.disclosure(workspace, peer, peer_has)).await?
    };
    let sent = send_operations(&mut send, disclosed.operations().to_vec()).await?;
    write_frame(
        &mut send,
        &MembershipSyncFrame::EndOfOperations,
        FIRST_FRAME_MAX,
    )
    .await?;

    let mut budget = ReceiveBudget::new();
    let mut refused = false;
    loop {
        match read_frame(&mut receive, OPERATION_FRAME_MAX).await? {
            MembershipSyncFrame::Operation { canonical_envelope } => {
                budget.admit(canonical_envelope.len())?;
                let replica = Arc::clone(replica);
                on_replica(move || replica.apply(peer, workspace, canonical_envelope)).await?;
            }
            MembershipSyncFrame::Done { .. } => break,
            MembershipSyncFrame::Refused { .. } => {
                refused = true;
                break;
            }
            _ => {
                return Err(MembershipSessionError::Protocol(
                    "expected an operation, done, or refusal".to_owned(),
                )
                .into());
            }
        }
    }
    let _ = send.finish();
    Ok(MembershipSessionReport {
        sent,
        received: budget.operations(),
        refused,
    })
}

/// A raw initiator that pushes nothing and records what it is served.
///
/// It runs the real handshake against a real responder, so a test can observe
/// exactly what an Installation discloses to an arbitrary peer.
#[cfg(test)]
pub(crate) async fn probe_membership_sync(
    endpoint: &iroh::Endpoint,
    address: EndpointAddr,
    workspace: WorkspaceId,
    operation_ids: Vec<[u8; 32]>,
) -> (Vec<Vec<u8>>, bool) {
    let Ok(connection) = endpoint.connect(address, MEMBERSHIP_SYNC_ALPN).await else {
        return (Vec::new(), false);
    };
    let outcome = probe_exchange(&connection, workspace, operation_ids).await;
    connection.close(CLOSE_DONE.into(), b"done");
    outcome.unwrap_or((Vec::new(), false))
}

#[cfg(test)]
async fn probe_exchange(
    connection: &iroh::endpoint::Connection,
    workspace: WorkspaceId,
    operation_ids: Vec<[u8; 32]>,
) -> Result<(Vec<Vec<u8>>, bool), MembershipSessionError> {
    let (mut send, mut receive) = connection
        .open_bi()
        .await
        .map_err(|error| MembershipSessionError::Transport(error.to_string()))?;
    write_frame(
        &mut send,
        &MembershipSyncFrame::Hello {
            workspace: *workspace.as_bytes(),
            version: [0; 32],
            operation_ids,
        },
        FIRST_FRAME_MAX,
    )
    .await?;
    match read_frame(&mut receive, FIRST_FRAME_MAX).await? {
        MembershipSyncFrame::Want { .. } => {}
        MembershipSyncFrame::Refused { .. } => return Ok((Vec::new(), true)),
        _ => {
            return Err(MembershipSessionError::Protocol(
                "expected a want".to_owned(),
            ));
        }
    }
    write_frame(
        &mut send,
        &MembershipSyncFrame::EndOfOperations,
        FIRST_FRAME_MAX,
    )
    .await?;
    let mut received = Vec::new();
    loop {
        match read_frame(&mut receive, OPERATION_FRAME_MAX).await? {
            MembershipSyncFrame::Operation { canonical_envelope } => {
                received.push(canonical_envelope);
            }
            MembershipSyncFrame::Done { .. } => return Ok((received, false)),
            MembershipSyncFrame::Refused { .. } => return Ok((received, true)),
            _ => {
                return Err(MembershipSessionError::Protocol(
                    "expected an operation, done, or refusal".to_owned(),
                ));
            }
        }
    }
}
