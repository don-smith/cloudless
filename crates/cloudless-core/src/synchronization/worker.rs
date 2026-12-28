//! The asynchronous driver around the synchronization scheduler.
//!
//! The driver selects durably due work under the job cap, asks
//! [`SchedulerCore`] what to run next, runs it, and applies the actions the
//! scheduler returns. Everything it does with the runtime state crosses to a
//! blocking thread, so nothing is silently skipped because a lock was busy.
//!
//! Membership and record replication share one schedule, and stay independent
//! where it matters: at most one session per peer, with that peer's membership
//! job dispatched before its record jobs, and backoff that belongs to the peer
//! rather than to the protocol. A peer that has gone away therefore never
//! delays another peer's membership convergence.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use tokio::time::Instant;

use tokio::sync::{Notify, watch};
use tokio::task::JoinSet;

use crate::blocking::StateUnavailable;
use crate::membership_sync::{MembershipDemand, MembershipReplica, MembershipSessionError};
use crate::network::Network;
use crate::runtime::RuntimeState;
use crate::synchronization::limits::SchedulerLimits;
use crate::synchronization::scheduler::{
    DueJob, JobKey, PeerOutcome as ScheduledPeerOutcome, SchedulerAction, SchedulerCore,
    SessionOutcome,
};
use crate::synchronization::{
    LogSessionError, Refusal, SyncServices,
    blobs::BlobScope,
    person_catalog::{self, CatalogKey},
};
use crate::{PersonScopeId, PublicIdentity, WorkspaceId, WorkspacePersonId};

/// Why the driver reloaded the durable job set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReloadKind {
    /// Something committed, or a peer asked for a membership session.
    Wake,
    /// Record scopes that have gone quiet are reconciled anyway.
    RecordIdle,
    /// The same, for canonical membership.
    MembershipIdle,
    /// Everything, whether or not it has gone quiet. A test asks for this
    /// instead of waiting out an idle interval.
    #[cfg(test)]
    FullSweep,
}

/// Runs one scheduled session. Production dials; tests script the outcome.
pub(crate) trait SessionRunner: Send + Sync + 'static {
    fn run(
        &self,
        job: DueJob,
        stop: watch::Receiver<bool>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = SessionOutcome> + Send>>;
}

/// The production runner: real sessions over the shared Endpoint.
/// The last record-session reports one Installation ran.
#[cfg(test)]
pub(crate) type SessionReports = Arc<
    Mutex<std::collections::VecDeque<(PublicIdentity, crate::synchronization::ExchangeReport)>>,
>;

/// How many session reports a test can look back over.
#[cfg(test)]
const REPORT_RING: usize = 64;

pub(crate) struct NetworkSessionRunner {
    network: Arc<Network>,
    services: SyncServices,
    blobs: crate::synchronization::blobs::protocol::BlobServices,
    replica: Arc<dyn MembershipReplica>,
    demand: Arc<MembershipDemand>,
    state: Weak<Mutex<RuntimeState>>,
    local: PublicIdentity,
    #[cfg(test)]
    reports: SessionReports,
}

impl NetworkSessionRunner {
    pub(crate) fn new(
        network: Arc<Network>,
        services: SyncServices,
        blobs: crate::synchronization::blobs::protocol::BlobServices,
        replica: Arc<dyn MembershipReplica>,
        demand: Arc<MembershipDemand>,
        state: Weak<Mutex<RuntimeState>>,
        #[cfg(test)] reports: SessionReports,
    ) -> Self {
        let local = PublicIdentity::from_bytes(*network.endpoint_id().as_bytes())
            .expect("the shared Endpoint has a valid Installation identity");
        Self {
            network,
            services,
            blobs,
            replica,
            demand,
            state,
            local,
            #[cfg(test)]
            reports,
        }
    }

    async fn eligible_blob_peers(
        &self,
        workspace: WorkspaceId,
        owner: Option<WorkspacePersonId>,
    ) -> Result<Vec<PublicIdentity>, StateUnavailable> {
        let local = self.local;
        let peers = crate::blocking::run_with_state(&self.state, move |state| {
            blob_peers(state, local, workspace, owner)
        })
        .await?;
        let mut unreachable = self
            .blobs
            .unreachable
            .lock()
            .expect("blob peer observations");
        if owner.is_none() {
            unreachable.retain(|(w, p)| *w != workspace || peers.contains(p));
        }
        Ok(peers
            .into_iter()
            .filter(|peer| !unreachable.contains(&(workspace, *peer)))
            .collect())
    }
    async fn reconcile_blob_pass(&self, key: &JobKey, outcome: SessionOutcome) {
        // Each descriptor updates its own attempt. A continuation hasn't
        // finished the peer pass: don't revisit the entire queue per file.
        if matches!(key, JobKey::Blobs { .. })
            && matches!(outcome, SessionOutcome::Completed { truncated: true })
        {
            return;
        }
        let workspace = key.workspace();
        let private = match key {
            JobKey::Blobs {
                scope,
                person: Some((_, owner)),
                ..
            } => Some((*scope, *owner)),
            _ => None,
        };
        if !key.is_private() && !matches!(key, JobKey::Blobs { .. }) {
            let mut unreachable = self
                .blobs
                .unreachable
                .lock()
                .expect("blob peer observations");
            match outcome {
                SessionOutcome::Unreachable => {
                    unreachable.insert((workspace, key.peer()));
                }
                SessionOutcome::Completed { .. } => {
                    unreachable.remove(&(workspace, key.peer()));
                }
                _ => {}
            }
        }
        let peers = match self
            .eligible_blob_peers(workspace, private.map(|(_, owner)| owner))
            .await
        {
            Ok(peers) => peers,
            Err(error) => {
                crate::diag::record("blobs::peer_snapshot", &format!("{error:?}"));
                return;
            }
        };
        let store = Arc::clone(&self.blobs.store);
        let lease = match store.begin_work() {
            Ok(lease) => lease,
            Err(error) => {
                crate::diag::record("blobs::peer_reconcile", &error);
                return;
            }
        };
        match tokio::task::spawn_blocking(move || {
            let _lease = lease;
            store.reconcile_peer_pass(workspace, private.map(|(scope, _)| scope), &peers)
        })
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => crate::diag::record("blobs::peer_reconcile", &error),
            Err(error) => crate::diag::record("blobs::peer_reconcile", &error),
        }
    }

    /// Re-checks the gate before dialling, so a job queued before a revocation
    /// never reaches the network.
    async fn still_current(&self, peer: PublicIdentity, workspace: WorkspaceId) -> bool {
        let local = self.local;
        crate::blocking::run_with_state(&self.state, move |state| {
            state.memberships.get(&workspace).is_some_and(|projection| {
                projection.contains_member(local) && projection.contains_member(peer)
            })
        })
        .await
        .unwrap_or(false)
    }
}

impl SessionRunner for NetworkSessionRunner {
    fn run(
        &self,
        job: DueJob,
        mut stop: watch::Receiver<bool>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = SessionOutcome> + Send>> {
        let network = Arc::clone(&self.network);
        let services = self.services.clone();
        let blobs = self.blobs.clone();
        let replica = Arc::clone(&self.replica);
        let demand = Arc::clone(&self.demand);
        let state = Weak::clone(&self.state);
        let local = self.local;
        #[cfg(test)]
        let reports = Arc::clone(&self.reports);
        Box::pin(async move {
            let runner = Self {
                network,
                services,
                blobs,
                replica,
                demand,
                state,
                local,
                #[cfg(test)]
                reports,
            };
            let peer = job.key.peer();
            let workspace = job.key.workspace();
            if !runner.still_current(peer, workspace).await {
                return SessionOutcome::LocalNotAuthorized;
            }
            let address = iroh_base::EndpointAddr::new(peer.as_public_key());
            let outcome = match &job.key {
                JobKey::Membership { workspace, peer } => {
                    let session = crate::membership_sync::run_membership_session_on(
                        &runner.network,
                        address,
                        Arc::clone(&runner.replica),
                        *workspace,
                        *peer,
                    );
                    tokio::select! {
                        result = session => membership_outcome(&job.key, result),
                        _ = stop.changed() => SessionOutcome::Cancelled,
                    }
                }
                JobKey::Blobs {
                    workspace,
                    package,
                    person,
                    ..
                } => {
                    let workspace = *workspace;
                    let peers = match runner
                        .eligible_blob_peers(workspace, person.map(|(_, owner)| owner))
                        .await
                    {
                        Ok(peers) => peers,
                        Err(_) => return SessionOutcome::LocalNotAuthorized,
                    };
                    let session = crate::synchronization::blobs::protocol::fetch(
                        &runner.network,
                        &runner.blobs,
                        BlobScope::new(workspace, package, person.map(|(id, _)| id)),
                        address,
                        job.generation,
                        peers,
                    );
                    tokio::select! {
                        result = session => match result {
                            Ok(truncated)=>SessionOutcome::Completed {truncated},
                            Err(crate::BlobError::NotAuthorized)=>SessionOutcome::RefusedNotAuthorized,
                            Err(crate::BlobError::WaitingForKey)=>SessionOutcome::LocalNotAuthorized,
                            Err(crate::BlobError::Capacity)=>SessionOutcome::Busy,
                            Err(_)=>SessionOutcome::Failed,
                        },
                        _ = stop.changed()=>SessionOutcome::Cancelled,
                    }
                }
                JobKey::PersonCatalog { catalog, peer } => {
                    let progress = crate::blocking::run_with_state(&runner.state, {
                        let catalog = catalog.clone();
                        let peer = *peer;
                        move |state| person_catalog::progress(&state.connection, &catalog, peer)
                    })
                    .await;
                    let Ok(Ok((after, _))) = progress else {
                        return SessionOutcome::LocalNotAuthorized;
                    };
                    let session = super::client::send_person_catalog(
                        &runner.network,
                        &runner.services,
                        address,
                        catalog.clone(),
                        after,
                        job.generation,
                        *peer,
                    );
                    tokio::select! {
                        result = session => match result {
                            Ok(truncated) => SessionOutcome::Completed { truncated },
                            Err(error) => private_session_error(error),
                        },
                        _ = stop.changed() => SessionOutcome::Cancelled,
                    }
                }
                JobKey::PersonRecords {
                    workspace,
                    package,
                    id,
                    peer,
                    ..
                } => {
                    let session = super::client::send_person_records(
                        &runner.network,
                        &runner.services,
                        address,
                        *workspace,
                        package.clone(),
                        *id,
                        *peer,
                    );
                    tokio::select! {
                        result = session => match result {
                            Ok(report) => SessionOutcome::Completed { truncated: report.sent_truncated || report.peer_truncated },
                            Err(error) => private_session_error(error),
                        },
                        _ = stop.changed() => SessionOutcome::Cancelled,
                    }
                }
                JobKey::Records {
                    workspace,
                    package,
                    peer,
                    ..
                }
                | JobKey::ScopeKeyDemand {
                    workspace,
                    package,
                    peer,
                    ..
                } => {
                    let session = crate::synchronization::client::send_log_sync(
                        &runner.network,
                        &runner.services,
                        address,
                        Arc::clone(&runner.services.receiver),
                        *workspace,
                        package.clone(),
                        *peer,
                    );
                    tokio::select! {
                        result = session => {
                            #[cfg(test)]
                            if let Ok(report) = &result {
                                push_report(&runner.reports, *peer, *report);
                            }
                            record_outcome(&job.key, result)
                        }
                        _ = stop.changed() => SessionOutcome::Cancelled,
                    }
                }
            };
            runner.reconcile_blob_pass(&job.key, outcome).await;
            if matches!(outcome, SessionOutcome::RefusedNotAuthorized) {
                runner.demand.note(workspace, peer);
            }
            // Only record sessions say anything about a scope's availability;
            // membership sessions belong to the Workspace, not to one scope.
            if let JobKey::Records { scope, .. }
            | JobKey::ScopeKeyDemand { scope, .. }
            | JobKey::PersonRecords { scope, .. } = &job.key
            {
                report_health(
                    &runner.services.health,
                    *scope,
                    peer,
                    outcome,
                    job.key.is_private(),
                );
            }
            outcome
        })
    }
}

/// Keeps the last reports a test can look back over.
#[cfg(test)]
fn push_report(
    reports: &SessionReports,
    peer: PublicIdentity,
    report: crate::synchronization::ExchangeReport,
) {
    let mut reports = reports
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if reports.len() >= REPORT_RING {
        reports.pop_front();
    }
    reports.push_back((peer, report));
}

/// Tells the health registry what one record session saw of its peer.
///
/// A cancelled session, and one the local gate refused, say nothing about the
/// peer, so they remove its entry rather than blaming it.
fn report_health(
    health: &Arc<crate::synchronization::SyncHealthRegistry>,
    scope: [u8; 32],
    peer: PublicIdentity,
    outcome: SessionOutcome,
    private: bool,
) {
    let (reported, truncated) = match outcome {
        SessionOutcome::Completed { truncated } => (
            Some(crate::synchronization::PeerOutcome::Reachable),
            Some(truncated),
        ),
        SessionOutcome::Unreachable => {
            (Some(crate::synchronization::PeerOutcome::Unreachable), None)
        }
        SessionOutcome::Failed
        | SessionOutcome::RefusedNotAuthorized
        | SessionOutcome::UpgradeRequired => {
            (Some(crate::synchronization::PeerOutcome::Failed), None)
        }
        // Backpressure says nothing new about reachability. Keep a prior
        // reachable, unknown, or failed observation instead of replacing it.
        SessionOutcome::Busy => return,
        SessionOutcome::LocalNotAuthorized | SessionOutcome::Cancelled => (None, None),
    };
    if private {
        health.record_person_outcome(scope, peer, reported, truncated);
    } else {
        health.record_outcome(scope, peer, reported, truncated);
    }
}

/// Classifies a record session, naming the failure kind once in the log.
fn record_outcome(
    key: &JobKey,
    result: Result<crate::synchronization::ExchangeReport, LogSessionError>,
) -> SessionOutcome {
    let error = match result {
        Ok(report) => {
            return SessionOutcome::Completed {
                truncated: report.sent_truncated || report.peer_truncated,
            };
        }
        Err(error) => error,
    };
    let outcome = match &error {
        LogSessionError::Refused(Refusal::NotAuthorized) => SessionOutcome::RefusedNotAuthorized,
        LogSessionError::LocalNotAuthorized => SessionOutcome::LocalNotAuthorized,
        LogSessionError::Cancelled => SessionOutcome::Cancelled,
        LogSessionError::PeerBusy => SessionOutcome::Busy,
        LogSessionError::UpgradeRequired => SessionOutcome::UpgradeRequired,
        // A peer that could not be reached at all is a different thing from one
        // that answered and then failed.
        LogSessionError::Transport(_) => SessionOutcome::Unreachable,
        _ => SessionOutcome::Failed,
    };
    if !matches!(
        outcome,
        SessionOutcome::Cancelled | SessionOutcome::LocalNotAuthorized | SessionOutcome::Busy
    ) {
        report_failure(key, &error.to_string());
    }
    outcome
}

fn private_session_error(error: LogSessionError) -> SessionOutcome {
    match error {
        LogSessionError::LocalNotAuthorized => SessionOutcome::LocalNotAuthorized,
        LogSessionError::Cancelled => SessionOutcome::Cancelled,
        LogSessionError::PeerBusy => SessionOutcome::Busy,
        LogSessionError::Transport(_) => SessionOutcome::Unreachable,
        // No optional-route failure implies a legacy protocol mismatch.
        _ => SessionOutcome::Failed,
    }
}

fn membership_outcome(
    key: &JobKey,
    result: Result<crate::membership_sync::MembershipSessionReport, MembershipSessionError>,
) -> SessionOutcome {
    let error = match result {
        Ok(_) => return SessionOutcome::Completed { truncated: false },
        Err(error) => error,
    };
    let outcome = match &error {
        // A busy responder is not a failure, exactly as in package sync.
        MembershipSessionError::Busy => return SessionOutcome::Busy,
        MembershipSessionError::Transport(_) | MembershipSessionError::Unavailable => {
            SessionOutcome::Unreachable
        }
        MembershipSessionError::UpgradeRequired => SessionOutcome::UpgradeRequired,
        MembershipSessionError::Protocol(_)
        | MembershipSessionError::Invalid
        | MembershipSessionError::Timeout => SessionOutcome::Failed,
    };
    report_failure(key, &error.to_string());
    outcome
}

/// Names a failure once, with no peer identity and no payload.
fn report_failure(key: &JobKey, error: &str) {
    eprintln!("sync session {} failed: {error}", key.kind());
}

/// Owns the background synchronization schedule for one Core runtime.
pub(crate) struct SyncWorker {
    wake: Arc<Notify>,
    stop: watch::Sender<bool>,
    join: Mutex<Option<tokio::task::JoinHandle<()>>>,
    paused: Arc<AtomicBool>,
    /// Asks the next reload to be a full sweep.
    #[cfg(test)]
    sweep: Arc<AtomicBool>,
    /// How many durable loads this driver has run. A burst of wakes must cost
    /// one follow-up load, not one per wake.
    #[cfg(test)]
    loads: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    completed_loads: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    snapshot: Arc<Mutex<Vec<crate::synchronization::scheduler::PeerSnapshot>>>,
    /// How many sessions this driver has dispatched that have not completed.
    #[cfg(test)]
    in_flight: Arc<std::sync::atomic::AtomicUsize>,
}

impl std::fmt::Debug for SyncWorker {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SyncWorker")
            .field("stopped", &*self.stop.borrow())
            .finish_non_exhaustive()
    }
}

impl SyncWorker {
    pub(crate) fn start(
        wake: Arc<Notify>,
        state: Weak<Mutex<RuntimeState>>,
        local: PublicIdentity,
        runner: Arc<dyn SessionRunner>,
        demand: Arc<MembershipDemand>,
        limits: SchedulerLimits,
        jitter: fn(Duration) -> Duration,
    ) -> Arc<Self> {
        Self::launch(wake, state, local, runner, demand, limits, jitter, false)
    }

    /// Starts a worker that schedules nothing until a test resumes it.
    ///
    /// The driver is spawned already paused, so no dial can slip in between
    /// the start and a later pause.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn start_paused_for_test(
        wake: Arc<Notify>,
        state: Weak<Mutex<RuntimeState>>,
        local: PublicIdentity,
        runner: Arc<dyn SessionRunner>,
        demand: Arc<MembershipDemand>,
        limits: SchedulerLimits,
        jitter: fn(Duration) -> Duration,
    ) -> Arc<Self> {
        Self::launch(wake, state, local, runner, demand, limits, jitter, true)
    }

    #[allow(clippy::too_many_arguments)]
    fn launch(
        wake: Arc<Notify>,
        state: Weak<Mutex<RuntimeState>>,
        local: PublicIdentity,
        runner: Arc<dyn SessionRunner>,
        demand: Arc<MembershipDemand>,
        limits: SchedulerLimits,
        jitter: fn(Duration) -> Duration,
        paused: bool,
    ) -> Arc<Self> {
        let (stop, stop_rx) = watch::channel(false);
        let worker = Arc::new(Self {
            wake,
            stop,
            join: Mutex::new(None),
            paused: Arc::new(AtomicBool::new(paused)),
            #[cfg(test)]
            sweep: Arc::new(AtomicBool::new(false)),
            #[cfg(test)]
            loads: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            completed_loads: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            snapshot: Arc::new(Mutex::new(Vec::new())),
            #[cfg(test)]
            in_flight: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        });
        let driver = Driver {
            state,
            local,
            runner,
            demand,
            limits,
            wake: Arc::clone(&worker.wake),
            paused: Arc::clone(&worker.paused),
            selection: Arc::new(Mutex::new(SelectionCursor::default())),
            stop: stop_rx,
            #[cfg(test)]
            sweep: Arc::clone(&worker.sweep),
            #[cfg(test)]
            loads: Arc::clone(&worker.loads),
            #[cfg(test)]
            completed_loads: Arc::clone(&worker.completed_loads),
            #[cfg(test)]
            snapshot: Arc::clone(&worker.snapshot),
            #[cfg(test)]
            in_flight: Arc::clone(&worker.in_flight),
        };
        let join = tokio::spawn(async move { driver.run(jitter).await });
        *worker
            .join
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(join);
        worker
    }

    /// Requests a reload. Any number of wakes leave exactly one stored permit,
    /// so a burst costs one follow-up load, not one per wake.
    pub(crate) fn wake(&self) {
        self.wake.notify_one();
    }

    /// Requests the reconciliation the idle intervals would eventually do,
    /// without waiting one out.
    #[cfg(test)]
    pub(crate) fn sweep_for_test(&self) {
        self.sweep.store(true, Ordering::Release);
        self.wake.notify_one();
    }

    /// How many durable loads this driver has run.
    #[cfg(test)]
    pub(crate) fn loads_for_test(&self) -> usize {
        self.loads.load(Ordering::Relaxed)
    }

    /// What the scheduler currently knows about each peer.
    #[cfg(test)]
    pub(crate) fn snapshot_for_test(&self) -> Vec<crate::synchronization::scheduler::PeerSnapshot> {
        self.snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Stops scheduling and dispatching. Durable loads still run.
    #[cfg(any(test, feature = "test-hooks"))]
    pub(crate) fn pause_for_test(&self, paused: bool) {
        self.paused.store(paused, Ordering::Release);
        if !paused {
            self.wake.notify_one();
        }
    }

    /// How many sessions this worker dispatched that have not completed.
    #[cfg(test)]
    pub(crate) fn in_flight_for_test(&self) -> usize {
        self.in_flight.load(Ordering::Acquire)
    }

    /// Whether this worker can dispatch a session now: it is neither paused
    /// nor stopped.
    #[cfg(test)]
    pub(crate) fn is_scheduling_for_test(&self) -> bool {
        !self.paused.load(Ordering::Acquire) && !*self.stop.borrow()
    }

    pub(crate) async fn shutdown(&self) {
        if self.stop.send_replace(true) {
            return;
        }
        self.wake.notify_waiters();
        let join = self
            .join
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(join) = join {
            let _ = join.await;
        }
    }
}

impl Drop for SyncWorker {
    fn drop(&mut self) {
        let _ = self.stop.send_replace(true);
        self.wake.notify_waiters();
        if let Some(join) = self
            .join
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            join.abort();
        }
    }
}

#[derive(Default)]
struct SelectionCursor {
    record_offset: usize,
    demand_offset: usize,
    record_served: usize,
    demand_served: usize,
    blob_served: usize,
    catalog_served: usize,
    catalog_offset: usize,
    blob_after: Option<(Vec<u8>, PublicIdentity)>,
}

struct Driver {
    state: Weak<Mutex<RuntimeState>>,
    local: PublicIdentity,
    runner: Arc<dyn SessionRunner>,
    demand: Arc<MembershipDemand>,
    limits: SchedulerLimits,
    wake: Arc<Notify>,
    paused: Arc<AtomicBool>,
    selection: Arc<Mutex<SelectionCursor>>,
    stop: watch::Receiver<bool>,
    #[cfg(test)]
    sweep: Arc<AtomicBool>,
    #[cfg(test)]
    loads: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    completed_loads: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    snapshot: Arc<Mutex<Vec<crate::synchronization::scheduler::PeerSnapshot>>>,
    #[cfg(test)]
    in_flight: Arc<std::sync::atomic::AtomicUsize>,
}

impl Driver {
    async fn run(mut self, jitter: fn(Duration) -> Duration) {
        let mut core = SchedulerCore::new(self.limits, jitter);
        let mut sessions: JoinSet<(JobKey, SessionOutcome)> = JoinSet::new();
        // The first tick is one period away: the sweep below already covers
        // the start, and an immediate tick would be a second load for nothing.
        let mut record_idle = tokio::time::interval_at(
            Instant::now() + self.limits.record_idle,
            self.limits.record_idle,
        );
        record_idle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut membership_idle = tokio::time::interval_at(
            Instant::now() + self.limits.membership_idle,
            self.limits.membership_idle,
        );
        membership_idle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // The first pass after start is a full sweep, so an Installation that
        // was away catches up with every peer it knows.
        let mut reload = Some(ReloadKind::RecordIdle);

        loop {
            if reload.is_none() {
                let deadline = core.next_deadline();
                tokio::select! {
                    biased;
                    changed = self.stop.changed() => {
                        if changed.is_err() || *self.stop.borrow() {
                            break;
                        }
                    }
                    Some(finished) = sessions.join_next(), if !sessions.is_empty() => {
                        if let Ok((key, outcome)) = finished {
                            let actions = core.complete(&key, outcome, Instant::now());
                            if self.apply(&mut core, actions).await.is_err() {
                                return;
                            }
                        }
                    }
                    () = self.wake.notified() => reload = Some(ReloadKind::Wake),
                    () = self.demand.changed() => reload = Some(ReloadKind::Wake),
                    _ = record_idle.tick() => reload = Some(ReloadKind::RecordIdle),
                    _ = membership_idle.tick() => reload = Some(ReloadKind::MembershipIdle),
                    () = sleep_until(deadline) => {}
                }
            }
            if *self.stop.borrow() {
                break;
            }
            #[cfg(test)]
            if self.sweep.swap(false, Ordering::AcqRel) {
                reload = Some(ReloadKind::FullSweep);
            }
            if let Some(kind) = reload.take() {
                let attempts = core.last_attempts();
                match self.load(kind, attempts).await {
                    Ok(due) => {
                        #[cfg(test)]
                        self.loads.fetch_add(1, Ordering::Relaxed);
                        core.replace_due(due, Instant::now());
                    }
                    // A dropped runtime has nothing left to schedule, and a
                    // poisoned one must not schedule anything more.
                    Err(_) => return,
                }
            }
            #[cfg(test)]
            {
                *self
                    .snapshot
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = core.snapshot();
            }
            #[cfg(test)]
            self.in_flight.store(sessions.len(), Ordering::Release);
            if self.paused.load(Ordering::Acquire) {
                continue;
            }
            let now = Instant::now();
            while let Some(job) = core.next_dispatch(now) {
                let runner = Arc::clone(&self.runner);
                let stop = self.stop.clone();
                let key = job.key.clone();
                sessions.spawn(async move {
                    let outcome = runner.run(job, stop).await;
                    (key, outcome)
                });
            }
            #[cfg(test)]
            self.in_flight.store(sessions.len(), Ordering::Release);
        }
        self.drain(sessions).await;
    }

    /// Waits at most the shutdown grace for sessions, then abandons them.
    async fn drain(&self, mut sessions: JoinSet<(JobKey, SessionOutcome)>) {
        if sessions.is_empty() {
            return;
        }
        let _ = tokio::time::timeout(self.limits.shutdown_grace, async {
            while sessions.join_next().await.is_some() {}
        })
        .await;
        sessions.abort_all();
    }

    async fn apply(
        &self,
        core: &mut SchedulerCore,
        actions: Vec<SchedulerAction>,
    ) -> Result<(), StateUnavailable> {
        for action in actions {
            match action {
                SchedulerAction::Consume { key, generation } => {
                    consume(&self.state, &key, generation).await?;
                }
                SchedulerAction::ForceMembership { workspace, peer } => {
                    core.force_membership(workspace, peer);
                }
                // Package availability is reported separately by the runner.
                SchedulerAction::Health {
                    key,
                    outcome:
                        outcome @ (ScheduledPeerOutcome::UpgradeRequired
                        | ScheduledPeerOutcome::Reachable),
                } if !key.is_private() && !matches!(key, JobKey::Blobs { .. }) => {
                    let local = self.local;
                    crate::blocking::run_with_state(&self.state, move |state| {
                        state.observe_workspace_sync_compatibility(
                            &key,
                            local,
                            outcome == ScheduledPeerOutcome::UpgradeRequired,
                        );
                    })
                    .await?;
                }
                // Ordinary failures neither signal nor disprove an incompatible version.
                SchedulerAction::Health { .. } => {}
            }
        }
        Ok(())
    }

    async fn load(
        &self,
        kind: ReloadKind,
        attempts: BTreeMap<JobKey, Instant>,
    ) -> Result<Vec<DueJob>, StateUnavailable> {
        let local = self.local;
        let limits = self.limits;
        let now = Instant::now();
        let forced = self.demand.take_ready(|_| true);
        let selection = Arc::clone(&self.selection);
        #[cfg(test)]
        let completed_loads = Arc::clone(&self.completed_loads);
        crate::blocking::run_with_state(&self.state, move |state| {
            let mut cursor = selection
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let due = load_due_jobs(
                state,
                local,
                kind,
                limits,
                &attempts,
                now,
                &forced,
                &mut cursor,
            );
            // Publish actual successful work while the runtime guard still excludes a test holder.
            #[cfg(test)]
            completed_loads.fetch_add(1, Ordering::Relaxed);
            due
        })
        .await
    }
}

/// Completes when `deadline` passes, and otherwise never.
async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// Everything that is durably due right now, for every peer this Installation
/// shares a Workspace with.
#[expect(
    clippy::too_many_arguments,
    reason = "selection adds worker-owned state to the durable-load seam"
)]
fn load_due_jobs(
    state: &mut RuntimeState,
    local: PublicIdentity,
    kind: ReloadKind,
    limits: SchedulerLimits,
    attempts: &BTreeMap<JobKey, Instant>,
    now: Instant,
    forced: &BTreeSet<(WorkspaceId, PublicIdentity)>,
    selection: &mut SelectionCursor,
) -> Vec<DueJob> {
    if kind == ReloadKind::RecordIdle {
        crate::runtime::principal_sync::retry_pending_initialization(state);
    }
    crate::runtime::principal_sync::continue_replay(state);
    let mut jobs = Vec::new();
    #[cfg(test)]
    let sweeping = kind == ReloadKind::FullSweep;
    #[cfg(not(test))]
    let sweeping = false;
    let idle_due = |key: &JobKey, interval: Duration| {
        sweeping
            || attempts
                .get(key)
                .is_none_or(|attempt| now.duration_since(*attempt) >= interval)
    };
    for (workspace, peer) in forced {
        if jobs.len() >= limits.max_scheduled_jobs {
            return jobs;
        }
        jobs.push(DueJob {
            key: JobKey::Membership {
                workspace: *workspace,
                peer: *peer,
            },
            generation: 0,
        });
    }
    let membership_progress = peer_progress(
        state,
        "SELECT workspace_id, peer_public_identity, consumed_generation
         FROM membership_peer_progress",
    );
    for (workspace, generation) in membership_wakes(state) {
        for peer in peers_of(state, local, workspace) {
            let key = JobKey::Membership { workspace, peer };
            let consumed = membership_progress
                .get(&(workspace.as_bytes().to_vec(), peer))
                .copied()
                .unwrap_or(0);
            if generation > consumed
                || (kind == ReloadKind::MembershipIdle && idle_due(&key, limits.membership_idle))
            {
                if jobs.len() >= limits.max_scheduled_jobs {
                    return jobs;
                }
                jobs.push(DueJob { key, generation });
            }
        }
    }
    if jobs.len() >= limits.max_scheduled_jobs {
        return jobs;
    }
    // A membership-idle reload may follow a record-idle reload before its
    // record jobs dispatch. Keep elapsed record jobs due on either idle tick.
    let record_progress = peer_progress(
        state,
        "SELECT scope_id, peer_public_identity, consumed_generation FROM sync_peer_progress",
    );
    let demand_progress = peer_progress(
        state,
        "SELECT scope_id, peer_public_identity, consumed_generation FROM sync_scope_key_demand_peer_progress",
    );
    let record_wakes = record_wakes(state);
    let key_demands = key_demands(state);
    let filter = DueScopeFilter {
        state,
        local,
        attempts,
        now,
        kind,
        sweeping,
        limits,
    };
    let records = filter.jobs(&record_wakes, &record_progress, false);
    let demands = filter.jobs(&key_demands, &demand_progress, true);
    let mut blob_after = selection.blob_after.clone();
    let mut blob_wakes = blob_wakes_page(
        state,
        local,
        kind,
        blob_after.as_ref().map(|(scope, _)| scope.as_slice()),
    );
    if filter.blob_jobs(&blob_wakes, &blob_after).count() == 0 && blob_after.is_some() {
        blob_after = None;
        selection.blob_after = None;
        blob_wakes = blob_wakes_page(state, local, kind, None);
    }
    let blobs = filter.blob_jobs(&blob_wakes, &blob_after);
    let catalog_wakes = catalog_wakes(state);
    let catalogs = filter.catalog_jobs(&catalog_wakes);
    let counts = [
        records.clone().count(),
        demands.clone().count(),
        blobs.clone().count(),
        catalogs.clone().count(),
    ];
    let mut iterators: [Box<dyn Iterator<Item = DueJob> + '_>; 4] = [
        Box::new(
            records
                .cycle()
                .skip(selection.record_offset % counts[0].max(1)),
        ),
        Box::new(
            demands
                .cycle()
                .skip(selection.demand_offset % counts[1].max(1)),
        ),
        Box::new(blobs),
        Box::new(
            catalogs
                .cycle()
                .skip(selection.catalog_offset % counts[3].max(1)),
        ),
    ];
    let mut taken = [0; 4];
    let mut served = [
        selection.record_served,
        selection.demand_served,
        selection.blob_served,
        selection.catalog_served,
    ];
    let mut offsets = [
        selection.record_offset,
        selection.demand_offset,
        0,
        selection.catalog_offset,
    ];
    let mut selected = BTreeSet::new();
    while jobs.len() < limits.max_scheduled_jobs {
        let Some(class) = (0..4)
            .filter(|&i| taken[i] < counts[i])
            .min_by_key(|&i| served[i])
        else {
            break;
        };
        let competing = (0..4).filter(|&i| taken[i] < counts[i]).count() > 1;
        taken[class] += 1;
        offsets[class] = (offsets[class] % counts[class] + 1) % counts[class];
        if competing {
            served[class] += 1;
        }
        if let Some(job) = iterators[class].next()
            && selected.insert(job.key.clone())
        {
            if let JobKey::Blobs { scope, peer, .. } = &job.key {
                selection.blob_after = Some((scope.to_vec(), *peer));
            }
            jobs.push(job)
        }
    }
    let baseline = *served
        .iter()
        .enumerate()
        .filter(|(i, _)| counts[*i] > 0)
        .map(|(_, s)| s)
        .min()
        .unwrap_or(&0);
    for i in 0..4 {
        served[i] = if counts[i] > 0 {
            served[i].saturating_sub(baseline)
        } else {
            0
        };
    }
    [
        selection.record_served,
        selection.demand_served,
        selection.blob_served,
        selection.catalog_served,
    ] = served;
    selection.record_offset = offsets[0];
    selection.demand_offset = offsets[1];
    selection.catalog_offset = offsets[3];
    jobs
}

struct DueScopeFilter<'a> {
    state: &'a RuntimeState,
    local: PublicIdentity,
    attempts: &'a BTreeMap<JobKey, Instant>,
    now: Instant,
    kind: ReloadKind,
    sweeping: bool,
    limits: SchedulerLimits,
}

impl DueScopeFilter<'_> {
    fn blob_jobs<'a>(
        &'a self,
        wakes: &'a [RecordJobWake],
        after: &'a Option<(Vec<u8>, PublicIdentity)>,
    ) -> impl Iterator<Item = DueJob> + Clone + 'a {
        wakes.iter().flat_map(move|RecordJobWake { scope, workspace, package, generation, person }| {
            blob_peers(self.state,self.local,*workspace,person.map(|(_, owner)| owner)).into_iter().filter_map(move|peer| {
                if after.as_ref().is_some_and(|(s,p)|(scope.as_slice(),peer)<=(s.as_slice(),*p)){return None}
                let key=JobKey::Blobs{scope:*scope,workspace:*workspace,package:package.clone(),peer,person:*person};
                let consumed=self.state.connection.query_row("SELECT consumed_generation FROM blob_peer_progress WHERE scope=?1 AND peer_public_identity=?2",rusqlite::params![scope.as_slice(),peer.as_bytes().as_slice()],|r|r.get::<_,i64>(0));
                let consumed=match consumed {Ok(value)=>value,Err(rusqlite::Error::QueryReturnedNoRows)=>0,Err(error)=>{crate::diag::record("blobs::progress",&error);return None}};
                let idle_due=self.kind!=ReloadKind::Wake && (self.sweeping||self.attempts.get(&key).is_none_or(|attempt|self.now.duration_since(*attempt)>=self.limits.record_idle));
                if *generation>consumed || idle_due {Some(DueJob{key,generation:*generation})}else{None}
            })
        })
    }
    fn catalog_jobs<'a>(
        &'a self,
        wakes: &'a [(CatalogKey, i64)],
    ) -> impl Iterator<Item = DueJob> + Clone + 'a {
        wakes.iter().flat_map(move |(catalog, generation)| {
            person_peers(self.state, self.local, catalog.workspace, catalog.owner)
                .into_iter()
                .filter_map(move |peer| {
                    let (after, consumed) =
                        person_catalog::progress(&self.state.connection, catalog, peer).ok()?;
                    let key = JobKey::PersonCatalog {
                        catalog: catalog.clone(),
                        peer,
                    };
                    self.is_due(&key, *generation, consumed)
                        .then_some(DueJob {
                            key,
                            generation: *generation,
                        })
                        .or_else(|| {
                            after.is_some().then(|| DueJob {
                                key: JobKey::PersonCatalog {
                                    catalog: catalog.clone(),
                                    peer,
                                },
                                generation: *generation,
                            })
                        })
                })
        })
    }

    fn is_due(&self, key: &JobKey, generation: i64, consumed: i64) -> bool {
        generation > consumed
            || self.kind != ReloadKind::Wake
                && (self.sweeping
                    || self.attempts.get(key).is_none_or(|attempt| {
                        self.now.duration_since(*attempt) >= self.limits.record_idle
                    }))
    }

    fn jobs<'a>(
        &'a self,
        wakes: &'a [RecordJobWake],
        progress: &'a BTreeMap<ProgressKey, i64>,
        demand: bool,
    ) -> impl Iterator<Item = DueJob> + Clone + 'a {
        wakes.iter().flat_map(move |wake| {
            let RecordJobWake {
                scope,
                workspace,
                package,
                generation,
                person,
            } = wake;
            let peers = match person {
                Some((_, owner)) => person_peers(self.state, self.local, *workspace, *owner),
                None => peers_of(self.state, self.local, *workspace),
            };
            peers.into_iter().filter_map(move |peer| {
                let key = if let Some((id, _)) = person {
                    JobKey::PersonRecords {
                        scope: *scope,
                        id: *id,
                        workspace: *workspace,
                        package: package.clone(),
                        peer,
                        demand,
                    }
                } else if demand {
                    JobKey::ScopeKeyDemand {
                        scope: *scope,
                        workspace: *workspace,
                        package: package.clone(),
                        peer,
                    }
                } else {
                    JobKey::Records {
                        scope: *scope,
                        workspace: *workspace,
                        package: package.clone(),
                        peer,
                    }
                };
                let consumed = progress.get(&(scope.to_vec(), peer)).copied().unwrap_or(0);
                self.is_due(&key, *generation, consumed).then_some(DueJob {
                    key,
                    generation: *generation,
                })
            })
        })
    }
}

type ProgressKey = (Vec<u8>, PublicIdentity);

fn peer_progress(state: &RuntimeState, query: &str) -> BTreeMap<ProgressKey, i64> {
    let mut progress = BTreeMap::new();
    let Ok(mut statement) = state.connection.prepare(query) else {
        return progress;
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((
            row.get::<_, Vec<u8>>(0)?,
            row.get::<_, Vec<u8>>(1)?,
            row.get::<_, i64>(2)?,
        ))
    }) else {
        return progress;
    };
    for (owner, peer, consumed) in rows.flatten() {
        let Ok(peer) = <[u8; 32]>::try_from(peer).map(PublicIdentity::from_bytes) else {
            continue;
        };
        let Ok(peer) = peer else { continue };
        progress.insert((owner, peer), consumed);
    }
    progress
}

fn membership_wakes(state: &RuntimeState) -> Vec<(WorkspaceId, i64)> {
    let Ok(mut statement) = state.connection.prepare(
        "SELECT workspace_id, wake_generation FROM membership_sync_wakes ORDER BY workspace_id",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, i64>(1)?))
    }) else {
        return Vec::new();
    };
    rows.flatten()
        .filter_map(|(workspace, generation)| {
            <[u8; 16]>::try_from(workspace)
                .ok()
                .map(|bytes| (WorkspaceId::from_bytes(bytes), generation))
        })
        .collect()
}

struct RecordJobWake {
    scope: [u8; 32],
    workspace: WorkspaceId,
    package: String,
    generation: i64,
    person: Option<(PersonScopeId, WorkspacePersonId)>,
}

fn record_wakes(state: &RuntimeState) -> Vec<RecordJobWake> {
    scope_wakes(state, "SELECT s.scope_id, s.workspace_id, s.package_identity, w.wake_generation, s.person_scope_id, g.owner_person_id
         FROM sync_scopes s JOIN durable_wakes w USING(scope_id)
         LEFT JOIN quarantined_scopes q USING(scope_id)
         LEFT JOIN person_scope_geneses g ON g.person_scope_id=s.person_scope_id
         WHERE q.scope_id IS NULL ORDER BY s.workspace_id, s.package_identity, s.scope_id")
}

fn scope_wakes(state: &RuntimeState, query: &str) -> Vec<RecordJobWake> {
    let Ok(mut statement) = state.connection.prepare(query) else {
        return Vec::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((
            row.get::<_, Vec<u8>>(0)?,
            row.get::<_, Vec<u8>>(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get::<_, Option<Vec<u8>>>(4)?,
            row.get::<_, Option<Vec<u8>>>(5)?,
        ))
    }) else {
        return Vec::new();
    };
    rows.flatten()
        .filter_map(|(scope, workspace, package, generation, id, owner)| {
            let person = match (id, owner) {
                (Some(id), Some(owner)) => Some((
                    PersonScopeId(id.try_into().ok()?),
                    WorkspacePersonId::from_bytes(owner.try_into().ok()?),
                )),
                (None, None) => None,
                _ => return None,
            };
            Some(RecordJobWake {
                scope: scope.try_into().ok()?,
                workspace: WorkspaceId::from_bytes(workspace.try_into().ok()?),
                package,
                generation,
                person,
            })
        })
        .collect()
}

fn catalog_wakes(state: &RuntimeState) -> Vec<(CatalogKey, i64)> {
    let Ok(mut statement) = state.connection.prepare(
        "SELECT workspace_id, package_identity, owner_person_id, wake_generation FROM person_scope_catalog_interests
         ORDER BY workspace_id, package_identity, owner_person_id",
    ) else { return Vec::new(); };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((
            row.get::<_, Vec<u8>>(0)?,
            row.get(1)?,
            row.get::<_, Vec<u8>>(2)?,
            row.get(3)?,
        ))
    }) else {
        return Vec::new();
    };
    rows.flatten()
        .filter_map(|(workspace, package, owner, generation)| {
            Some((
                CatalogKey {
                    workspace: WorkspaceId::from_bytes(workspace.try_into().ok()?),
                    package,
                    owner: WorkspacePersonId::from_bytes(owner.try_into().ok()?),
                },
                generation,
            ))
        })
        .collect()
}

/// Page only scopes with incomplete durable demand; a continuation cursor is
/// independent of the in-memory cap and rotates across reloads.
fn blob_wakes_page(
    state: &RuntimeState,
    local: PublicIdentity,
    kind: ReloadKind,
    after: Option<&[u8]>,
) -> Vec<RecordJobWake> {
    // The blob store writes through a second connection. A deferred reader
    // upgrading its lock can get SQLITE_BUSY without invoking the busy handler.
    let tx = match rusqlite::Transaction::new_unchecked(
        &state.connection,
        rusqlite::TransactionBehavior::Immediate,
    ) {
        Ok(tx) => tx,
        Err(error) => {
            crate::diag::record("blobs::load", &error);
            return Vec::new();
        }
    };
    type StoredBlobWake = (
        Vec<u8>,
        Vec<u8>,
        String,
        i64,
        Option<Vec<u8>>,
        Option<Vec<u8>>,
    );
    let load = || -> rusqlite::Result<Vec<StoredBlobWake>> {
        let mut stmt=tx.prepare("SELECT w.scope,s.workspace_id,s.package,w.generation,s.person_scope_id,g.owner_person_id FROM blob_wakes w JOIN blob_scopes s ON s.scope=w.scope JOIN sync_scopes k ON k.scope_id=w.scope LEFT JOIN person_scope_geneses g ON g.person_scope_id=s.person_scope_id LEFT JOIN quarantined_scopes q ON q.scope_id=w.scope WHERE q.scope_id IS NULL AND (?1 IS NULL OR w.scope>=?1) AND EXISTS(SELECT 1 FROM blob_downloads d WHERE d.scope=w.scope) ORDER BY w.scope LIMIT 256")?;
        stmt.query_map([after], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })?
        .collect()
    };
    let rows = match load() {
        Ok(rows) => rows,
        Err(error) => {
            crate::diag::record("blobs::load", &error);
            return Vec::new();
        }
    };
    let mut jobs = Vec::new();
    for (scope, workspace, package, mut generation, id, owner) in rows {
        if matches!(kind, ReloadKind::Wake | ReloadKind::RecordIdle) {
            if let Err(error) = tx.execute(
                "UPDATE blob_wakes SET generation=generation+1 WHERE scope=?1",
                [scope.as_slice()],
            ) {
                crate::diag::record("blobs::wake", &error);
                return Vec::new();
            }
            generation += 1;
        }
        let (Ok(scope), Ok(workspace)) =
            (<[u8; 32]>::try_from(scope), <[u8; 16]>::try_from(workspace))
        else {
            continue;
        };
        let workspace = WorkspaceId::from_bytes(workspace);
        let person = match (id, owner) {
            (Some(id), Some(owner)) => {
                let (Ok(id), Ok(owner)) = (id.try_into(), owner.try_into()) else {
                    continue;
                };
                Some((PersonScopeId(id), WorkspacePersonId::from_bytes(owner)))
            }
            (None, None) => None,
            _ => continue,
        };
        if blob_peers(state,local,workspace,person.map(|(_,owner)| owner)).is_empty() && let Err(error)=tx.execute("UPDATE blob_downloads SET state='unavailable',reason='no_peer' WHERE scope=?1 AND state!='failed'",[scope.as_slice()]) {crate::diag::record("blobs::no_peer",&error);return Vec::new()}
        jobs.push(RecordJobWake {
            scope,
            workspace,
            package,
            generation,
            person,
        });
    }
    if let Err(error) = tx.commit() {
        crate::diag::record("blobs::wake_commit", &error);
        return Vec::new();
    }
    jobs
}

fn key_demands(state: &RuntimeState) -> Vec<RecordJobWake> {
    scope_wakes(state, "SELECT s.scope_id, s.workspace_id, s.package_identity, s.demand_generation, s.person_scope_id, g.owner_person_id
         FROM sync_scope_key_demands s LEFT JOIN person_scope_geneses g USING(person_scope_id)
         LEFT JOIN quarantined_scopes q USING(scope_id)
         WHERE q.scope_id IS NULL ORDER BY s.workspace_id, s.package_identity, s.scope_id")
}

fn person_peers(
    state: &RuntimeState,
    local: PublicIdentity,
    workspace: WorkspaceId,
    owner: WorkspacePersonId,
) -> Vec<PublicIdentity> {
    let Some(projection) = state.memberships.get(&workspace) else {
        return Vec::new();
    };
    let Some(group) = projection.person_group(local) else {
        return Vec::new();
    };
    if crate::principals::derive(workspace, group) != owner {
        return Vec::new();
    }
    projection
        .person_devices(group)
        .filter(|peer| *peer != local)
        .collect()
}

fn blob_peers(
    state: &RuntimeState,
    local: PublicIdentity,
    workspace: WorkspaceId,
    owner: Option<WorkspacePersonId>,
) -> Vec<PublicIdentity> {
    match owner {
        Some(owner) => person_peers(state, local, workspace, owner),
        None => peers_of(state, local, workspace),
    }
}

/// The current Members of a Workspace this Installation is still a Member of.
fn peers_of(
    state: &RuntimeState,
    local: PublicIdentity,
    workspace: WorkspaceId,
) -> Vec<PublicIdentity> {
    let Some(projection) = state.memberships.get(&workspace) else {
        return Vec::new();
    };
    if !projection.contains_member(local) {
        return Vec::new();
    }
    // Agent keys are Members but never peers: they live on their Steward's
    // Installation, receive no Protection Grants and are asked for no keys.
    projection
        .installation_members()
        .into_iter()
        .filter(|peer| *peer != local)
        .collect()
}

async fn consume(
    state: &Weak<Mutex<RuntimeState>>,
    key: &JobKey,
    generation: i64,
) -> Result<(), StateUnavailable> {
    let key = key.clone();
    crate::blocking::run_with_state(state, move |state| {
        consume_locked(state, &key, generation);
    })
    .await
}

fn consume_locked(state: &mut RuntimeState, key: &JobKey, generation: i64) {
    let result = match key {
        JobKey::Membership { workspace, peer } => state.connection.execute(
            "INSERT INTO membership_peer_progress
                 (workspace_id, peer_public_identity, consumed_generation)
             VALUES (?1, ?2, ?3)
             ON CONFLICT DO UPDATE SET
                 consumed_generation = MAX(consumed_generation, excluded.consumed_generation)",
            rusqlite::params![
                workspace.as_bytes().as_slice(),
                peer.as_bytes().as_slice(),
                generation
            ],
        ),
        JobKey::ScopeKeyDemand { scope, peer, .. } | JobKey::PersonRecords { scope, peer, demand: true, .. } => state.connection.execute(
            "INSERT INTO sync_scope_key_demand_peer_progress
                 (scope_id, peer_public_identity, consumed_generation)
             SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM sync_scope_key_demands WHERE scope_id=?1)
             ON CONFLICT DO UPDATE SET
                 consumed_generation = MAX(consumed_generation, excluded.consumed_generation)",
            rusqlite::params![scope.as_slice(), peer.as_bytes().as_slice(), generation],
        ),
        JobKey::Blobs { scope, peer, .. } => state.connection.execute(
            "INSERT INTO blob_peer_progress(scope,peer_public_identity,consumed_generation) VALUES(?1,?2,?3) ON CONFLICT DO UPDATE SET consumed_generation=MAX(consumed_generation,excluded.consumed_generation)",
            rusqlite::params![scope.as_slice(),peer.as_bytes().as_slice(),generation],
        ),
        JobKey::Records { scope, peer, .. } | JobKey::PersonRecords { scope, peer, demand: false, .. } => state.connection.execute(
            "INSERT INTO sync_peer_progress
                 (scope_id, peer_public_identity, consumed_generation)
             VALUES (?1, ?2, ?3)
             ON CONFLICT DO UPDATE SET
                 consumed_generation = MAX(consumed_generation, excluded.consumed_generation)",
            rusqlite::params![scope.as_slice(), peer.as_bytes().as_slice(), generation],
        ),
        JobKey::PersonCatalog { .. } => return, // The page and its progress commit together.
    };
    if result.is_err() {
        // Progress that cannot be recorded only means the job is due again.
        eprintln!("sync progress for a {} job was not recorded", key.kind());
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use super::*;
    use crate::synchronization::scheduler::no_jitter;

    const PACKAGE: &str = "cloudless.test";
    const DEMAND_PACKAGE: &str = "cloudless.keyless";

    #[test]
    fn peer_busy_is_not_a_failure_or_a_reachability_claim() {
        let fixture = Fixture::open("peer-busy-classification");
        let key = JobKey::Records {
            workspace: fixture.workspace,
            package: PACKAGE.to_owned(),
            scope: crate::synchronization::scope_digest(PACKAGE, fixture.workspace),
            peer: fixture.peer,
        };
        let outcome = record_outcome(&key, Err(LogSessionError::PeerBusy));
        assert_eq!(
            outcome,
            SessionOutcome::Busy,
            "busy is responding-peer backpressure"
        );
        assert_ne!(outcome, SessionOutcome::Unreachable);
        assert!(!matches!(outcome, SessionOutcome::Completed { .. }));
    }

    #[test]
    fn membership_dial_errors_are_unreachable_but_session_and_protocol_failures_are_not() {
        let fixture = Fixture::open("membership-dial-classification");
        let key = JobKey::Membership {
            workspace: fixture.workspace,
            peer: fixture.peer,
        };
        assert_eq!(
            membership_outcome(
                &key,
                Err(MembershipSessionError::Transport(
                    "membership peer dial timed out".into()
                ))
            ),
            SessionOutcome::Unreachable
        );
        assert_eq!(
            membership_outcome(&key, Err(MembershipSessionError::Unavailable)),
            SessionOutcome::Unreachable
        );
        assert_eq!(
            membership_outcome(&key, Err(MembershipSessionError::Busy)),
            SessionOutcome::Busy,
            "a busy responder is backpressure, as in package sync"
        );
        for error in [
            MembershipSessionError::Timeout,
            MembershipSessionError::Protocol("invalid frame".into()),
            MembershipSessionError::Invalid,
        ] {
            assert_eq!(
                membership_outcome(&key, Err(error)),
                SessionOutcome::Failed,
                "post-connect/session and protocol failures are not a no-peer observation"
            );
        }
        fixture.finish();
    }

    /// A scripted runner. Only the session is scripted: the scheduler, the
    /// driver, the durable loads and the real storage under them are real.
    struct FakeRunner {
        dispatches: Mutex<Vec<(JobKey, Instant)>>,
        outcome: SessionOutcome,
        /// When set, a session waits for this before returning.
        release: Arc<Notify>,
        hold: AtomicBool,
        /// When set, a session never returns and ignores the stop signal.
        wedge: AtomicBool,
        started: Arc<Notify>,
        running: AtomicUsize,
    }

    impl FakeRunner {
        fn new(outcome: SessionOutcome) -> Arc<Self> {
            Arc::new(Self {
                dispatches: Mutex::new(Vec::new()),
                outcome,
                release: Arc::new(Notify::new()),
                hold: AtomicBool::new(false),
                wedge: AtomicBool::new(false),
                started: Arc::new(Notify::new()),
                running: AtomicUsize::new(0),
            })
        }

        fn dispatches(&self) -> Vec<(JobKey, Instant)> {
            self.dispatches
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        }

        fn dispatches_for(&self, peer: PublicIdentity) -> usize {
            self.dispatches()
                .iter()
                .filter(|(key, _)| key.peer() == peer)
                .count()
        }
    }

    impl SessionRunner for FakeRunner {
        fn run(
            &self,
            job: DueJob,
            _stop: watch::Receiver<bool>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = SessionOutcome> + Send>> {
            self.dispatches
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push((job.key, Instant::now()));
            let outcome = self.outcome;
            let release = Arc::clone(&self.release);
            let started = Arc::clone(&self.started);
            let hold = self.hold.load(Ordering::Acquire);
            let wedge = self.wedge.load(Ordering::Acquire);
            self.running.fetch_add(1, Ordering::AcqRel);
            Box::pin(async move {
                started.notify_waiters();
                if wedge {
                    std::future::pending::<()>().await;
                }
                if hold {
                    release.notified().await;
                }
                outcome
            })
        }
    }

    /// A Workspace with one record scope and one other Member, in real storage.
    ///
    /// Storage, the durable wakes and the record scope are the real ones; the
    /// second Member's projection is built directly, because this fixture has
    /// no networking to admit one through.
    struct Fixture {
        state: Arc<Mutex<RuntimeState>>,
        local: PublicIdentity,
        peer: PublicIdentity,
        workspace: WorkspaceId,
        root: crate::test_directory::TestDirectory,
    }

    impl Fixture {
        fn open(name: &str) -> Self {
            let root = crate::test_directory::TestDirectory::new(name);
            std::fs::create_dir_all(&root).expect("the test root is created");
            let stored = crate::storage::open(&root, 0).expect("a migrated database");
            let mut connection = stored.connection;
            let secret = stored.secret_key;
            let local = PublicIdentity::from_bytes(*secret.public().as_bytes())
                .expect("the local identity is valid");
            let summary = crate::workspace::create(&mut connection, &secret, "Scheduling", 0)
                .expect("the Workspace is created");
            let workspace = summary.id();
            // Creation commits the creator's group create and attachment, each
            // of which bumps the membership wake; the fixture starts with no
            // membership work pending so only record jobs are due.
            connection
                .execute("UPDATE membership_sync_wakes SET wake_generation = 0", [])
                .expect("the membership wake is reset");
            crate::synchronization::append(
                &mut connection,
                &secret,
                workspace,
                PACKAGE,
                "message.post",
                b"seed",
                crate::synchronization::MembershipStanding::Current,
                true,
                0,
            )
            .expect("the scope exists");
            let peer = PublicIdentity::from_bytes(
                *iroh_base::SecretKey::from_bytes(&[9; 32])
                    .public()
                    .as_bytes(),
            )
            .expect("the peer identity is valid");
            let projection = crate::membership::WorkspaceProjection::for_replication_test(
                workspace,
                local,
                crate::MembershipOperationId::digest([1]),
                std::collections::BTreeMap::new(),
                vec![local, peer],
            );
            let memberships = BTreeMap::from([(workspace, projection)]);
            let state = Arc::new(Mutex::new(RuntimeState::for_scheduler_tests(
                connection,
                secret,
                memberships,
            )));
            Self {
                state,
                local,
                peer,
                workspace,
                root,
            }
        }

        fn with_demand(name: &str) -> Self {
            let fixture = Self::open(name);
            {
                let state = fixture.state.lock().unwrap();
                assert!(
                    crate::synchronization::declare_member_key_demand(
                        &state.connection,
                        fixture.workspace,
                        DEMAND_PACKAGE
                    )
                    .unwrap()
                );
            }
            fixture
        }

        /// Creates distinct, persistently due held scopes and missing-key demands.
        /// The first held scope is the one already created by `open`.
        fn with_saturated_jobs(name: &str, records: usize, demands: usize) -> Self {
            assert!(records > 0 && demands > 0);
            let fixture = Self::open(name);
            {
                let stored =
                    crate::storage::open(&fixture.root, 0).expect("existing storage opens");
                let mut connection = stored.connection;
                for index in 1..records {
                    let package = format!("cloudless.record.{index}");
                    crate::synchronization::append(
                        &mut connection,
                        &stored.secret_key,
                        fixture.workspace,
                        &package,
                        "message.post",
                        b"seed",
                        crate::synchronization::MembershipStanding::Current,
                        true,
                        0,
                    )
                    .expect("the held record scope exists");
                }
                for index in 0..demands {
                    let package = format!("cloudless.keyless.{index}");
                    assert!(
                        crate::synchronization::declare_member_key_demand(
                            &connection,
                            fixture.workspace,
                            &package,
                        )
                        .expect("the missing-key demand is durable")
                    );
                }
            }
            {
                let mut state = fixture.state.lock().unwrap();
                // Membership is already synchronized in this fixture; reserve
                // the cap's one slot for the two non-membership classes.
                for (workspace, generation) in membership_wakes(&state) {
                    consume_locked(
                        &mut state,
                        &JobKey::Membership {
                            workspace,
                            peer: fixture.peer,
                        },
                        generation,
                    );
                }
            }
            fixture
        }

        fn finish(self) {
            drop(self.state);
            drop(self.root);
        }
    }

    fn start(
        fixture: &Fixture,
        runner: Arc<FakeRunner>,
        limits: SchedulerLimits,
    ) -> Arc<SyncWorker> {
        SyncWorker::start(
            Arc::clone(
                &fixture
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .sync_wake,
            ),
            Arc::downgrade(&fixture.state),
            fixture.local,
            runner,
            MembershipDemand::new(),
            limits,
            no_jitter,
        )
    }

    /// Waits for `check` on paused time, letting the driver run between polls.
    ///
    /// The driver's loads run on real `spawn_blocking` threads, so the bound is
    /// a real wall-clock deadline: paused tokio time never advances, and a
    /// yield count runs out before a slow runner's blocking thread finishes.
    async fn until(what: &str, mut check: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while std::time::Instant::now() < deadline {
            if check() {
                return;
            }
            tokio::task::yield_now().await;
        }
        if check() {
            return;
        }
        panic!("timed out waiting until {what}");
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn paused_scheduler_snapshot_observes_in_flight_completion() {
        let fixture = Fixture::open("paused-completion-snapshot");
        let runner = FakeRunner::new(SessionOutcome::Failed);
        runner.hold.store(true, Ordering::Release);
        let worker = start(&fixture, Arc::clone(&runner), SchedulerLimits::CURRENT);
        until("held session starts", || !runner.dispatches().is_empty()).await;
        worker.wake.notify_one();
        until("snapshot observes in-flight session", || {
            worker.snapshot_for_test().iter().any(|peer| peer.in_flight)
        })
        .await;
        worker.pause_for_test(true);
        runner.release.notify_waiters();
        until("paused snapshot observes completion", || {
            worker
                .snapshot_for_test()
                .iter()
                .all(|peer| !peer.in_flight)
        })
        .await;
        assert_eq!(
            runner.dispatches().len(),
            1,
            "pause does not dispatch another job"
        );
        worker.shutdown().await;
        drop(worker);
        fixture.finish();
    }

    // Verifies: TEAM.SYS.TRANS-R08
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn fair_selection_delivers_every_demand_under_saturated_records() {
        const RECORDS: usize = 3;
        const DEMANDS: usize = 2;
        const RELOAD_BOUND: usize = 2 * RECORDS;
        let fixture = Fixture::with_saturated_jobs("fair-selection", RECORDS, DEMANDS);
        let limits = SchedulerLimits {
            max_scheduled_jobs: 1,
            retry_base: Duration::from_millis(1),
            retry_cap: Duration::from_millis(1),
            ..SchedulerLimits::CURRENT
        };
        // Forced membership must precede either non-membership class, even
        // when those classes together saturate the remaining slot.
        {
            let mut state = fixture.state.lock().unwrap();
            let forced = BTreeSet::from([(fixture.workspace, fixture.peer)]);
            let loaded = load_due_jobs(
                &mut state,
                fixture.local,
                ReloadKind::Wake,
                SchedulerLimits {
                    max_scheduled_jobs: 2,
                    ..limits
                },
                &BTreeMap::new(),
                Instant::now(),
                &forced,
                &mut SelectionCursor::default(),
            );
            assert!(loaded.len() <= 2, "forced membership respects the cap");
            assert!(matches!(loaded[0].key, JobKey::Membership { .. }));
        }

        let runner = FakeRunner::new(SessionOutcome::Failed);
        let worker = start(&fixture, Arc::clone(&runner), limits);
        let mut seen_loads = 0;
        for _ in 0..RELOAD_BOUND {
            if seen_loads != 0 {
                tokio::time::advance(Duration::from_millis(2)).await;
                worker.sweep_for_test();
            }
            until("one saturated reload completes", || {
                worker.loads_for_test() > seen_loads
            })
            .await;
            seen_loads = worker.loads_for_test();
            assert!(seen_loads <= RELOAD_BOUND, "bounded reload count");
            until("the selected job is dispatched", || {
                runner.dispatches().len() >= seen_loads
            })
            .await;
            until(
                "the failed session completes before the next reload",
                || {
                    worker
                        .snapshot_for_test()
                        .iter()
                        .all(|peer| !peer.in_flight)
                        && !worker.snapshot_for_test().is_empty()
                },
            )
            .await;
            assert!(
                worker
                    .snapshot_for_test()
                    .iter()
                    .map(|peer| peer.jobs)
                    .sum::<usize>()
                    <= limits.max_scheduled_jobs,
                "the scheduled set never exceeds the cap"
            );
        }
        let dispatched = runner.dispatches();
        assert!(
            dispatched
                .iter()
                .any(|(key, _)| matches!(key, JobKey::Records { .. })),
            "held-record work still dispatches"
        );
        for index in 0..DEMANDS {
            let package = format!("cloudless.keyless.{index}");
            assert!(
                dispatched.iter().any(|(key, _)| matches!(
                    key,
                    JobKey::ScopeKeyDemand { package: selected, .. } if selected == &package
                )),
                "demand {index} must dispatch within {RELOAD_BOUND} reloads despite failing held records"
            );
        }

        worker.shutdown().await;
        drop(worker);
        // A new driver starts with fresh volatile selection state, but the
        // missing-key rows are still durable and dispatchable.
        let restarted_runner = FakeRunner::new(SessionOutcome::Failed);
        let restarted = start(&fixture, Arc::clone(&restarted_runner), limits);
        until("restart dispatches durable work", || {
            !restarted_runner.dispatches().is_empty()
        })
        .await;
        for _ in 1..RELOAD_BOUND {
            if restarted_runner
                .dispatches()
                .iter()
                .any(|(key, _)| matches!(key, JobKey::ScopeKeyDemand { .. }))
            {
                break;
            }
            until("restart session completes before the next reload", || {
                restarted
                    .snapshot_for_test()
                    .iter()
                    .all(|peer| !peer.in_flight)
            })
            .await;
            tokio::time::advance(Duration::from_millis(2)).await;
            let before = restarted.loads_for_test();
            restarted.sweep_for_test();
            until("restart reload completes", || {
                restarted.loads_for_test() > before
            })
            .await;
            until("restart selected job dispatches", || {
                restarted_runner.dispatches().len() >= restarted.loads_for_test()
            })
            .await;
        }
        assert!(
            restarted_runner
                .dispatches()
                .iter()
                .any(|(key, _)| { matches!(key, JobKey::ScopeKeyDemand { .. }) }),
            "demand remains dispatchable after restart"
        );
        restarted.shutdown().await;
        drop(restarted);
        fixture.finish();
    }

    // Verifies: TEAM.SYS.TRANS-R08
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn fair_selection_dispatches_single_demand_with_single_record() {
        let fixture = Fixture::with_saturated_jobs("fair-single", 1, 1);
        let limits = SchedulerLimits {
            max_scheduled_jobs: 1,
            retry_base: Duration::from_millis(1),
            retry_cap: Duration::from_millis(1),
            ..SchedulerLimits::CURRENT
        };
        let runner = FakeRunner::new(SessionOutcome::Failed);
        let worker = start(&fixture, Arc::clone(&runner), limits);
        let mut loads = 0;
        for _ in 0..2 {
            if loads != 0 {
                tokio::time::advance(Duration::from_millis(2)).await;
                worker.sweep_for_test();
            }
            until("single-slot load", || worker.loads_for_test() > loads).await;
            loads = worker.loads_for_test();
            until("single-slot dispatch", || {
                runner.dispatches().len() >= loads
            })
            .await;
            until("failed single-slot session finishes", || {
                worker
                    .snapshot_for_test()
                    .iter()
                    .all(|peer| !peer.in_flight)
            })
            .await;
            assert!(
                worker
                    .snapshot_for_test()
                    .iter()
                    .map(|peer| peer.jobs)
                    .sum::<usize>()
                    <= 1,
                "single-slot cap is preserved"
            );
        }
        assert!(
            runner.dispatches().iter().any(|(key, _)| matches!(
                key,
                JobKey::ScopeKeyDemand { package, .. } if package == "cloudless.keyless.0"
            )),
            "single demand must dispatch within 2 reloads"
        );
        worker.shutdown().await;
        drop(worker);
        fixture.finish();
    }

    // Verifies: TEAM.SYS.TRANS-R08
    #[test]
    fn fair_selection_bounds_each_record_and_demand_with_multiple_slots() {
        for (name, records, demands) in [("fair-multiple", 2, 4), ("fair-reciprocal", 4, 2)] {
            let fixture = Fixture::with_saturated_jobs(name, records, demands);
            let mut state = fixture.state.lock().unwrap();
            let mut selection = SelectionCursor::default();
            let slots = 3;
            let bound = (2 * records.max(demands)).div_ceil(slots);
            let mut record_keys = BTreeSet::new();
            let mut demand_keys = BTreeSet::new();
            for _ in 0..bound {
                let loaded = load_due_jobs(
                    &mut state,
                    fixture.local,
                    ReloadKind::Wake,
                    SchedulerLimits {
                        max_scheduled_jobs: slots,
                        ..SchedulerLimits::CURRENT
                    },
                    &BTreeMap::new(),
                    Instant::now(),
                    &BTreeSet::new(),
                    &mut selection,
                );
                assert_eq!(loaded.len(), slots, "load is work-conserving under the cap");
                let unique: BTreeSet<_> = loaded.iter().map(|job| job.key.clone()).collect();
                assert_eq!(
                    unique.len(),
                    loaded.len(),
                    "each unit appears at most once per load"
                );
                for job in loaded {
                    match job.key {
                        JobKey::Records { .. } => {
                            record_keys.insert(job.key);
                        }
                        JobKey::ScopeKeyDemand { .. } => {
                            demand_keys.insert(job.key);
                        }
                        JobKey::Membership { .. } => panic!("membership was already consumed"),
                        JobKey::Blobs { .. }
                        | JobKey::PersonRecords { .. }
                        | JobKey::PersonCatalog { .. } => {
                            panic!("fixture has only Workspace records and key demand")
                        }
                    }
                }
            }
            assert_eq!(
                record_keys.len(),
                records,
                "each record must be selected within {bound} reloads"
            );
            assert_eq!(
                demand_keys.len(),
                demands,
                "each demand must be selected within {bound} reloads"
            );
            drop(state);
            fixture.finish();
        }
    }

    // Verifies: TEAM.SYS.TRANS-R08
    #[test]
    fn fair_selection_does_not_accrue_debt_while_demand_is_empty() {
        let fixture = Fixture::with_saturated_jobs("fair-empty", 1, 1);
        let mut state = fixture.state.lock().unwrap();
        let mut selection = SelectionCursor::default();
        let limits = SchedulerLimits {
            max_scheduled_jobs: 1,
            ..SchedulerLimits::CURRENT
        };
        let all = load_due_jobs(
            &mut state,
            fixture.local,
            ReloadKind::Wake,
            SchedulerLimits {
                max_scheduled_jobs: 2,
                ..limits
            },
            &BTreeMap::new(),
            Instant::now(),
            &BTreeSet::new(),
            &mut selection,
        );
        let demand = all
            .iter()
            .find(|job| matches!(job.key, JobKey::ScopeKeyDemand { .. }))
            .unwrap();
        consume_locked(&mut state, &demand.key, demand.generation);
        for _ in 0..8 {
            let loaded = load_due_jobs(
                &mut state,
                fixture.local,
                ReloadKind::Wake,
                limits,
                &BTreeMap::new(),
                Instant::now(),
                &BTreeSet::new(),
                &mut selection,
            );
            assert_eq!(loaded.len(), 1);
            assert!(matches!(loaded[0].key, JobKey::Records { .. }));
        }
        state
            .connection
            .execute("DELETE FROM sync_scope_key_demand_peer_progress", [])
            .unwrap();
        let first = load_due_jobs(
            &mut state,
            fixture.local,
            ReloadKind::Wake,
            limits,
            &BTreeMap::new(),
            Instant::now(),
            &BTreeSet::new(),
            &mut selection,
        );
        let second = load_due_jobs(
            &mut state,
            fixture.local,
            ReloadKind::Wake,
            limits,
            &BTreeMap::new(),
            Instant::now(),
            &BTreeSet::new(),
            &mut selection,
        );
        assert!(
            first
                .iter()
                .chain(&second)
                .any(|job| matches!(job.key, JobKey::ScopeKeyDemand { .. })),
            "returning demand is selected within its two-reload bound"
        );
        drop(state);
        fixture.finish();
    }

    // Verifies: TEAM.SYS.TRANS-R06 (pending TEAM.SYS.TRANS-R08 in phase 4)
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn scope_key_demand_startup_empty_session_consumes_until_idle_without_retiring() {
        let fixture = Fixture::with_demand("demand-empty");
        let runner = FakeRunner::new(SessionOutcome::Completed { truncated: false });
        let worker = start(&fixture, Arc::clone(&runner), SchedulerLimits::CURRENT);
        let demand_calls = || {
            runner
                .dispatches()
                .iter()
                .filter(|(key, _)| matches!(key, JobKey::ScopeKeyDemand { .. }))
                .count()
        };
        until("initial startup load dispatches demand", || {
            demand_calls() == 1
        })
        .await;
        let scope = crate::synchronization::scope_digest(DEMAND_PACKAGE, fixture.workspace);
        until("completed empty demand stores its per-peer progress", || {
            let state = fixture.state.lock().unwrap();
            state.connection.query_row::<i64, _, _>(
                "SELECT consumed_generation FROM sync_scope_key_demand_peer_progress WHERE scope_id=?1",
                [scope.as_slice()], |row| row.get(0),
            ).ok() == Some(1)
        }).await;
        for _ in 0..10 {
            worker.wake();
            tokio::task::yield_now().await;
        }
        assert_eq!(demand_calls(), 1, "empty sessions cannot redial on wake");
        {
            let state = fixture.state.lock().unwrap();
            assert_eq!(
                state
                    .connection
                    .query_row::<i64, _, _>(
                        "SELECT COUNT(*) FROM sync_scope_key_demands WHERE scope_id=?1",
                        [scope.as_slice()],
                        |row| row.get(0),
                    )
                    .unwrap(),
                1,
                "empty session retains demand"
            );
        }
        until("the initial session completion is published", || {
            worker
                .snapshot_for_test()
                .iter()
                .all(|peer| !peer.in_flight)
        })
        .await;
        let (acquired, acquired_rx) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let held = Arc::clone(&fixture.state);
        let holding = std::thread::spawn(move || {
            let _guard = held.lock().unwrap();
            let _ = acquired.send(());
            let _ = released.recv();
        });
        acquired_rx.await.unwrap();
        let loaded = settled_load_baseline(&worker.loads, &worker.completed_loads).await;
        tokio::time::advance(SchedulerLimits::CURRENT.record_idle + Duration::from_millis(1)).await;
        assert_eq!(
            demand_calls(),
            1,
            "idle work cannot finish while its state load is held"
        );
        drop(release);
        holding.join().unwrap();
        // Advancing paused time and yielding do not complete a blocking SQLite
        // load. Observe its completion and dispatch, not a yield-count guess.
        until("the idle reload completes", || {
            worker.loads_for_test() > loaded
        })
        .await;
        until("idle reconciliation reoffers demand", || {
            demand_calls() >= 2
        })
        .await;
        worker.shutdown().await;
        drop(worker);
        fixture.finish();
    }

    // Verifies: TEAM.SYS.TRANS-R06 (pending TEAM.SYS.TRANS-R08 in phase 4)
    #[test]
    fn scope_key_demand_load_respects_progress_peers_membership_and_bounds() {
        let fixture = Fixture::with_demand("demand-load");
        let scope = crate::synchronization::scope_digest(DEMAND_PACKAGE, fixture.workspace);
        let now = Instant::now();
        let mut state = fixture.state.lock().unwrap();
        let limits = SchedulerLimits::CURRENT;
        let mut selection = SelectionCursor::default();
        let jobs = load_due_jobs(
            &mut state,
            fixture.local,
            ReloadKind::Wake,
            limits,
            &BTreeMap::new(),
            now,
            &BTreeSet::new(),
            &mut selection,
        );
        let demand = jobs
            .iter()
            .find(|job| matches!(job.key, JobKey::ScopeKeyDemand { .. }))
            .expect("a peer without progress is due")
            .clone();
        assert_eq!(demand.generation, 1);
        consume_locked(&mut state, &demand.key, 1);
        assert!(
            !load_due_jobs(
                &mut state,
                fixture.local,
                ReloadKind::Wake,
                limits,
                &BTreeMap::new(),
                now,
                &BTreeSet::new(),
                &mut selection
            )
            .iter()
            .any(|job| job.key == demand.key)
        );
        let idle = load_due_jobs(
            &mut state,
            fixture.local,
            ReloadKind::RecordIdle,
            limits,
            &BTreeMap::from([(demand.key.clone(), now - limits.record_idle)]),
            now,
            &BTreeSet::new(),
            &mut selection,
        );
        assert!(idle.iter().any(|job| job.key == demand.key));
        let new_peer = PublicIdentity::from_bytes(
            *iroh_base::SecretKey::from_bytes(&[8; 32])
                .public()
                .as_bytes(),
        )
        .unwrap();
        state.memberships.insert(
            fixture.workspace,
            crate::membership::WorkspaceProjection::for_replication_test(
                fixture.workspace,
                fixture.local,
                crate::MembershipOperationId::digest([1]),
                BTreeMap::new(),
                vec![fixture.local, fixture.peer, new_peer],
            ),
        );
        assert!(
            load_due_jobs(
                &mut state,
                fixture.local,
                ReloadKind::Wake,
                limits,
                &BTreeMap::new(),
                now,
                &BTreeSet::new(),
                &mut selection
            )
            .iter()
            .any(
                |job| matches!(&job.key, JobKey::ScopeKeyDemand { peer, .. } if *peer == new_peer)
            )
        );
        let bounded = load_due_jobs(
            &mut state,
            fixture.local,
            ReloadKind::RecordIdle,
            SchedulerLimits {
                max_scheduled_jobs: 1,
                ..limits
            },
            &BTreeMap::new(),
            now,
            &BTreeSet::new(),
            &mut selection,
        );
        assert_eq!(bounded.len(), 1);
        assert!(
            state
                .connection
                .query_row::<i64, _, _>(
                    "SELECT COUNT(*) FROM sync_scope_key_demands WHERE scope_id=?1",
                    [scope.as_slice()],
                    |row| row.get(0),
                )
                .unwrap()
                == 1
        );
        state.memberships.clear();
        assert!(
            !load_due_jobs(
                &mut state,
                fixture.local,
                ReloadKind::Wake,
                limits,
                &BTreeMap::new(),
                now,
                &BTreeSet::new(),
                &mut selection
            )
            .iter()
            .any(|job| matches!(job.key, JobKey::ScopeKeyDemand { .. }))
        );
        drop(state);
        fixture.finish();
    }

    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn wake_burst_during_a_session_causes_one_follow_up_reload() {
        let fixture = Fixture::open("wake-burst");
        let runner = FakeRunner::new(SessionOutcome::Completed { truncated: false });
        runner.hold.store(true, Ordering::Release);
        let worker = start(&fixture, Arc::clone(&runner), SchedulerLimits::CURRENT);

        until("the first session is dispatched", || {
            !runner.dispatches().is_empty()
        })
        .await;
        let after_first = worker.loads_for_test();
        for _ in 0..1_000 {
            worker.wake();
        }
        runner.hold.store(false, Ordering::Release);
        runner.release.notify_waiters();
        until("the follow-up load has run", || {
            worker.loads_for_test() > after_first
        })
        .await;
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }

        // A thousand wakes cost at most two follow-up loads: one for the
        // waiter that was already parked, and one stored permit. Without
        // coalescing this would be a thousand.
        let follow_ups = worker.loads_for_test() - after_first;
        assert!(
            (1..=2).contains(&follow_ups),
            "a thousand wakes coalesced into {follow_ups} follow-up loads"
        );
        assert_eq!(
            runner.dispatches_for(fixture.peer),
            1,
            "the wakes carried no new work, so nothing is dialled again"
        );
        worker.shutdown().await;
        drop(worker);
        fixture.finish();
    }

    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn shutdown_during_backoff_returns_without_advancing_time() {
        let fixture = Fixture::open("shutdown-backoff");
        let runner = FakeRunner::new(SessionOutcome::Unreachable);
        let worker = start(&fixture, Arc::clone(&runner), SchedulerLimits::CURRENT);
        for expected in 1..=3 {
            until("the peer has failed again", || {
                runner.dispatches_for(fixture.peer) >= expected
            })
            .await;
            // Step past the backoff this failure created, so the next attempt
            // is due. Shutdown must not do the same.
            tokio::time::advance(Duration::from_secs(5)).await;
        }

        let before = Instant::now();
        worker.shutdown().await;
        assert!(
            Instant::now().duration_since(before) < Duration::from_secs(1),
            "shutdown does not wait out a backoff"
        );
        drop(worker);
        fixture.finish();
    }

    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn shutdown_waits_at_most_the_grace_for_sessions_that_ignore_stop() {
        let fixture = Fixture::open("shutdown-grace");
        let runner = FakeRunner::new(SessionOutcome::Completed { truncated: false });
        runner.wedge.store(true, Ordering::Release);
        let worker = start(&fixture, Arc::clone(&runner), SchedulerLimits::CURRENT);
        until("a session is running", || !runner.dispatches().is_empty()).await;

        let before = Instant::now();
        worker.shutdown().await;
        assert_eq!(
            Instant::now().duration_since(before),
            SchedulerLimits::CURRENT.shutdown_grace,
            "shutdown waits exactly the grace for a session that ignores it"
        );
        drop(worker);
        fixture.finish();
    }

    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn revoked_peer_in_backoff_is_never_dialled() {
        let fixture = Fixture::open("revoked-backoff");
        let runner = FakeRunner::new(SessionOutcome::Unreachable);
        let worker = start(&fixture, Arc::clone(&runner), SchedulerLimits::CURRENT);
        until("the peer has failed once", || {
            runner.dispatches_for(fixture.peer) >= 1
        })
        .await;
        let dispatched = runner.dispatches_for(fixture.peer);

        // The peer leaves the Workspace while it is waiting out its backoff.
        fixture
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .replace_membership_for_test(fixture.workspace, None);
        worker.wake();
        tokio::time::advance(Duration::from_secs(2)).await;
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }

        assert_eq!(
            runner.dispatches_for(fixture.peer),
            dispatched,
            "a peer that is no longer a Member is never dialled again"
        );
        worker.shutdown().await;
        drop(worker);
        fixture.finish();
    }

    // Call only after the intended thread acknowledges acquisition of the runtime
    // lock. No blocking load can then finish; wait for earlier driver publication.
    async fn settled_load_baseline(loads: &AtomicUsize, completed_loads: &AtomicUsize) -> usize {
        let completed = completed_loads.load(Ordering::Relaxed);
        until("prior completed loads are published by the driver", || {
            loads.load(Ordering::Relaxed) == completed
        })
        .await;
        loads.load(Ordering::Relaxed)
    }

    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn busy_lock_baseline_waits_for_intended_holder_and_prior_load_publication() {
        let fixture = Fixture::open("busy-lock-publication");
        let loads = Arc::new(AtomicUsize::new(0));
        let completed_loads = Arc::new(AtomicUsize::new(0));
        let wake = Arc::new(Notify::new());
        let (stop, stop_rx) = watch::channel(false);
        let driver = Driver {
            state: Arc::downgrade(&fixture.state),
            local: fixture.local,
            runner: FakeRunner::new(SessionOutcome::Completed { truncated: false }),
            demand: MembershipDemand::new(),
            limits: SchedulerLimits::CURRENT,
            wake: Arc::clone(&wake),
            paused: Arc::new(AtomicBool::new(false)),
            selection: Arc::new(Mutex::new(SelectionCursor::default())),
            stop: stop_rx,
            sweep: Arc::new(AtomicBool::new(false)),
            loads: Arc::clone(&loads),
            completed_loads: Arc::clone(&completed_loads),
            snapshot: Arc::new(Mutex::new(Vec::new())),
            in_flight: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        // Keep the real driver's load pending at its blocking boundary, then leave
        // its completion unpolled until the intended state holder has acquired.
        let transient = fixture.state.lock().unwrap();
        let mut driver = Box::pin(driver.run(no_jitter));
        assert!(
            driver
                .as_mut()
                .poll(&mut std::task::Context::from_waker(std::task::Waker::noop()))
                .is_pending()
        );
        let (begin, begin_rx) = std::sync::mpsc::channel::<()>();
        let (acquired, mut acquired_rx) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let held = Arc::clone(&fixture.state);
        let holding = std::thread::spawn(move || {
            let _ = begin_rx.recv();
            let _guard = held.lock().unwrap();
            let _ = acquired.send(());
            let _ = released.recv();
        });
        assert!(
            fixture.state.try_lock().is_err(),
            "an unrelated holder satisfies the old probe"
        );
        assert!(
            matches!(
                acquired_rx.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ),
            "only the intended holder can acknowledge"
        );
        drop(transient);
        until("blocking load completes without async publication", || {
            completed_loads.load(Ordering::Relaxed) == 1
        })
        .await;
        assert_eq!(
            loads.load(Ordering::Relaxed),
            0,
            "real driver completion is deliberately unpolled"
        );
        begin.send(()).unwrap();
        until("the intended thread holds the runtime lock", || {
            acquired_rx.try_recv().is_ok()
        })
        .await;
        let running = tokio::spawn(driver);
        let before = settled_load_baseline(&loads, &completed_loads).await;
        assert_eq!(
            before,
            completed_loads.load(Ordering::Relaxed),
            "prior async publication has settled"
        );
        wake.notify_one();
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            loads.load(Ordering::Relaxed),
            before,
            "a busy lock delays the load instead of skipping it"
        );
        release.send(()).unwrap();
        holding.join().unwrap();
        until("the delayed wake is loaded", || {
            loads.load(Ordering::Relaxed) > before
        })
        .await;
        stop.send_replace(true);
        running.await.unwrap();
        fixture.finish();
    }

    /// Verifies: TEAM.SYS.TRANS-R07
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn busy_runtime_lock_delays_but_does_not_drop_a_wake() {
        let fixture = Fixture::open("busy-lock");
        let runner = FakeRunner::new(SessionOutcome::Completed { truncated: false });
        let worker = start(&fixture, Arc::clone(&runner), SchedulerLimits::CURRENT);
        until("the first pass has run", || worker.loads_for_test() >= 1).await;
        let (acquired, mut acquired_rx) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let held = Arc::clone(&fixture.state);
        let holding = std::thread::spawn(move || {
            let _guard = held
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let _ = acquired.send(());
            let _ = released.recv();
        });
        until("the intended thread holds the runtime lock", || {
            acquired_rx.try_recv().is_ok()
        })
        .await;
        let before = settled_load_baseline(&worker.loads, &worker.completed_loads).await;

        worker.wake();
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            worker.loads_for_test(),
            before,
            "a busy lock delays the load instead of skipping it"
        );

        let _ = release.send(());
        holding.join().expect("the holding thread finishes");
        until("the delayed wake is loaded", || {
            worker.loads_for_test() > before
        })
        .await;

        worker.shutdown().await;
        drop(worker);
        fixture.finish();
    }
    // Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08, TEAM.SYS.TRANS-R09
    #[test]
    fn blob_record_and_key_selection_crosses_pages_and_the_cap_without_starvation() {
        const BLOBS: usize = 270;
        let fixture = Fixture::with_saturated_jobs("blob-three-class", 3, 2);
        let mut state = fixture.state.lock().unwrap();
        {
            let tx = state.connection.transaction().unwrap();
            for index in 0..BLOBS {
                let package = format!("dev.test.blob.{index}");
                let scope = crate::synchronization::scope_digest(&package, fixture.workspace);
                tx.execute("INSERT INTO sync_scopes(scope_id,package_identity,workspace_id,journal_id,content_key_id,content_key) SELECT ?1,?2,workspace_id,journal_id,content_key_id,content_key FROM sync_scopes LIMIT 1",rusqlite::params![scope.as_slice(),package]).unwrap();
                tx.execute(
                    "INSERT INTO blob_scopes(scope,workspace_id,package) VALUES(?1,?2,?3)",
                    rusqlite::params![
                        scope.as_slice(),
                        fixture.workspace.as_bytes().as_slice(),
                        package
                    ],
                )
                .unwrap();
                tx.execute("INSERT INTO blob_owners(scope,owner,id,sha256,size,fetch) VALUES(?1,'fetch',?2,?2,1,1)",rusqlite::params![scope.as_slice(),[1u8;32].as_slice()]).unwrap();
                tx.execute(
                    "INSERT INTO blob_wakes(scope,generation) VALUES(?1,1)",
                    [scope.as_slice()],
                )
                .unwrap();
                tx.execute("INSERT INTO blob_downloads(scope,id,token,size) VALUES(?1,?2,randomblob(16),1)",rusqlite::params![scope.as_slice(),[1u8;32].as_slice()]).unwrap();
            }
            tx.commit().unwrap();
        }
        let mut selection = SelectionCursor::default();
        let mut seen = BTreeSet::new();
        let mut classes = [false; 3];
        for _ in 0..3 * BLOBS {
            let jobs = load_due_jobs(
                &mut state,
                fixture.local,
                ReloadKind::FullSweep,
                SchedulerLimits {
                    max_scheduled_jobs: 2,
                    ..SchedulerLimits::CURRENT
                },
                &BTreeMap::new(),
                Instant::now(),
                &BTreeSet::new(),
                &mut selection,
            );
            assert_eq!(
                jobs.len(),
                2,
                "three classes remain work-conserving under the two-job cap"
            );
            for job in jobs {
                match &job.key {
                    JobKey::Records { .. } => classes[0] = true,
                    JobKey::ScopeKeyDemand { .. } => classes[1] = true,
                    JobKey::Blobs { .. } => {
                        classes[2] = true;
                        seen.insert(job.key);
                    }
                    JobKey::Membership { .. } => panic!("fixture membership is consumed"),
                    JobKey::PersonRecords { .. } | JobKey::PersonCatalog { .. } => {
                        panic!("fixture has no Person scopes")
                    }
                }
            }
        }
        assert_eq!(classes, [true; 3]);
        assert_eq!(
            seen.len(),
            BLOBS,
            "continuation selects every blob beyond the page and job caps over reloads"
        );
        let forced = BTreeSet::from([(fixture.workspace, fixture.peer)]);
        let jobs = load_due_jobs(
            &mut state,
            fixture.local,
            ReloadKind::FullSweep,
            SchedulerLimits {
                max_scheduled_jobs: 1,
                ..SchedulerLimits::CURRENT
            },
            &BTreeMap::new(),
            Instant::now(),
            &forced,
            &mut selection,
        );
        assert!(matches!(jobs[0].key, JobKey::Membership { .. }));
        drop(state);
        fixture.finish();
    }
}
