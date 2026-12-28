//! The outbound side of package synchronization, and the protocol registration
//! the runtime composition point hands to `network`.
//!
//! `network` owns the Endpoint, the Router and the outbound peer budgets, and
//! names no protocol. Everything that knows what a package-sync session is
//! lives here.

use std::sync::Arc;

use iroh_base::EndpointAddr;
use tokio::time::timeout;

use crate::network::{Network, ProtocolRegistration};
use crate::synchronization::{
    ExchangeReport, LogSessionError, LogSyncHandler, Refusal, SyncReceiver, SyncServices,
};

/// The package-sync registration and the handler behind it.
///
/// The handler is returned so the runtime can observe inbound session counts in
/// tests; the registration is opaque to `network`.
pub(crate) fn package_sync_registration(
    services: SyncServices,
) -> ([ProtocolRegistration; 2], Arc<LogSyncHandler>) {
    let limits = services.limits;
    let handler = Arc::new(LogSyncHandler::new(services, limits));
    (
        [
            super::network_handler::LOG_SYNC_ALPN,
            super::network_handler::PERSON_RECORDS_ALPN,
        ]
        .map(|alpn| {
            (
                alpn.to_vec(),
                Box::new(Arc::clone(&handler)) as Box<dyn iroh::protocol::DynProtocolHandler>,
            )
        }),
        handler,
    )
}

/// Runs one outbound package synchronization session with a peer, inside the
/// session timeout and the shared outbound peer budget.
pub(crate) async fn send_log_sync(
    network: &Network,
    services: &SyncServices,
    address: EndpointAddr,
    receiver: Arc<dyn SyncReceiver>,
    workspace: crate::WorkspaceId,
    package: String,
    peer: crate::PublicIdentity,
) -> Result<ExchangeReport, LogSessionError> {
    let sessions = Arc::clone(&services.sessions);
    let health = Arc::clone(&services.health);
    let limits = services.limits;
    timeout(
        limits.session_timeout,
        network.run_outbound(
            LogSessionError::Refused(Refusal::Unavailable),
            move |endpoint, permit| async move {
                let work = sessions
                    .begin_outbound_work(peer, permit)
                    .ok_or(LogSessionError::PeerBusy)?;
                crate::synchronization::network_handler::outbound_log_session(
                    &endpoint, address, receiver, sessions, health, workspace, package, peer,
                    limits, work,
                )
                .await
            },
        ),
    )
    .await
    .map_err(|_| LogSessionError::Transport("package sync timed out".to_owned()))?
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_person_records(
    network: &Network,
    services: &SyncServices,
    address: EndpointAddr,
    workspace: crate::WorkspaceId,
    package: String,
    id: super::PersonScopeId,
    peer: crate::PublicIdentity,
) -> Result<ExchangeReport, LogSessionError> {
    run_person_session(
        network,
        services,
        peer,
        move |endpoint, services, work| async move {
            super::network_handler::outbound_person_records(
                &endpoint, address, &services, workspace, package, id, peer, work,
            )
            .await
        },
    )
    .await
}

pub(crate) async fn send_person_catalog(
    network: &Network,
    services: &SyncServices,
    address: EndpointAddr,
    key: super::person_catalog::CatalogKey,
    after: Option<super::PersonScopeId>,
    generation: i64,
    peer: crate::PublicIdentity,
) -> Result<bool, LogSessionError> {
    run_person_session(
        network,
        services,
        peer,
        move |endpoint, services, work| async move {
            super::network_handler::outbound_catalog(
                &endpoint, address, &services, key, after, generation, peer, work,
            )
            .await
        },
    )
    .await
}

async fn run_person_session<T, F, Fut>(
    network: &Network,
    services: &SyncServices,
    peer: crate::PublicIdentity,
    run: F,
) -> Result<T, LogSessionError>
where
    F: FnOnce(iroh::Endpoint, SyncServices, Arc<super::peer_sessions::SessionWork>) -> Fut,
    Fut: std::future::Future<Output = Result<T, LogSessionError>>,
{
    let services = services.clone();
    timeout(
        services.limits.session_timeout,
        network.run_outbound(
            LogSessionError::Refused(Refusal::Unavailable),
            move |endpoint, permit| async move {
                let work = services
                    .sessions
                    .begin_outbound_work(peer, permit)
                    .ok_or(LogSessionError::PeerBusy)?;
                run(endpoint, services, work).await
            },
        ),
    )
    .await
    .map_err(crate::diag::fault!(LogSessionError::Transport(
        "Person session timed out".to_owned()
    )))?
}
