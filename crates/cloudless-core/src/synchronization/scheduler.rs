//! What to synchronize next, and with whom.
//!
//! This is a pure decision: no I/O, no clock of its own, no storage. The driver
//! supplies the jobs a durable load found, the time, and each session's
//! outcome; this module decides which job is dispatched next and what durable
//! progress and health that implies.
//!
//! Backoff belongs to a peer, not to the schedule: a peer that has gone away
//! waits longer between attempts, and every other peer keeps its own pace.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::time::Duration;

// The scheduler's clock is the runtime's, so a test with paused time sees
// exactly the deadlines the driver waits on.
use tokio::time::Instant;

use super::{PersonScopeId, limits::SchedulerLimits, person_catalog::CatalogKey};
use crate::{PublicIdentity, WorkspaceId, WorkspacePersonId};

/// One unit of synchronization work with one peer.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum JobKey {
    Membership {
        workspace: WorkspaceId,
        peer: PublicIdentity,
    },
    Records {
        scope: [u8; 32],
        workspace: WorkspaceId,
        package: String,
        peer: PublicIdentity,
    },
    Blobs {
        scope: [u8; 32],
        workspace: WorkspaceId,
        package: String,
        peer: PublicIdentity,
        person: Option<(PersonScopeId, WorkspacePersonId)>,
    },
    ScopeKeyDemand {
        scope: [u8; 32],
        workspace: WorkspaceId,
        package: String,
        peer: PublicIdentity,
    },
    PersonRecords {
        scope: [u8; 32],
        id: PersonScopeId,
        workspace: WorkspaceId,
        package: String,
        peer: PublicIdentity,
        demand: bool,
    },
    PersonCatalog {
        catalog: CatalogKey,
        peer: PublicIdentity,
    },
}

impl JobKey {
    pub(crate) const fn peer(&self) -> PublicIdentity {
        match self {
            Self::Membership { peer, .. }
            | Self::Records { peer, .. }
            | Self::ScopeKeyDemand { peer, .. }
            | Self::Blobs { peer, .. }
            | Self::PersonRecords { peer, .. }
            | Self::PersonCatalog { peer, .. } => *peer,
        }
    }

    pub(crate) const fn workspace(&self) -> WorkspaceId {
        match self {
            Self::Membership { workspace, .. }
            | Self::Records { workspace, .. }
            | Self::ScopeKeyDemand { workspace, .. }
            | Self::Blobs { workspace, .. }
            | Self::PersonRecords { workspace, .. } => *workspace,
            Self::PersonCatalog { catalog, .. } => catalog.workspace,
        }
    }

    pub(crate) const fn is_private(&self) -> bool {
        matches!(
            self,
            Self::PersonRecords { .. }
                | Self::PersonCatalog { .. }
                | Self::Blobs {
                    person: Some(_),
                    ..
                }
        )
    }

    const fn is_catalog(&self) -> bool {
        matches!(self, Self::PersonCatalog { .. })
    }

    const fn is_membership(&self) -> bool {
        matches!(self, Self::Membership { .. })
    }

    /// What this job is, for a log line that names no peer and no payload.
    pub(crate) const fn kind(&self) -> &'static str {
        if self.is_membership() {
            "membership"
        } else if matches!(self, Self::Blobs { .. }) {
            "blobs"
        } else if matches!(self, Self::PersonCatalog { .. }) {
            "Person catalog"
        } else if matches!(self, Self::PersonRecords { .. }) {
            "Person records"
        } else {
            "records"
        }
    }
}

/// A job the durable load found due, with the generation it was due for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DueJob {
    pub(crate) key: JobKey,
    pub(crate) generation: i64,
}

/// How one session ended, as the scheduler sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionOutcome {
    /// The session finished. `truncated` means one side had more to send.
    Completed {
        truncated: bool,
    },
    /// The peer could not be reached at all.
    Unreachable,
    /// The peer answered, and the session failed anyway.
    Failed,
    /// The peer was reached but uses an incompatible protocol version.
    UpgradeRequired,
    /// The responding peer deferred the session under its capacity bound.
    Busy,
    /// The peer does not consider this Installation a Member.
    RefusedNotAuthorized,
    /// The local gate refused before anything was dialled.
    LocalNotAuthorized,
    Cancelled,
}

/// What one peer's last session says about reaching it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PeerOutcome {
    Reachable,
    Unreachable,
    Failed,
    UpgradeRequired,
}

/// What the driver must do after a session completes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SchedulerAction {
    /// Record durable progress for this (job, peer) pair.
    Consume { key: JobKey, generation: i64 },
    /// Run a membership session with this peer next.
    ForceMembership {
        workspace: WorkspaceId,
        peer: PublicIdentity,
    },
    /// Report what this session says about reaching the peer.
    Health { key: JobKey, outcome: PeerOutcome },
}

#[derive(Debug, Clone)]
struct JobState {
    generation: i64,
    /// The generation the job was dispatched for, so a wake that lands while a
    /// session is running is not consumed by that session.
    dispatched_generation: i64,
    in_flight: bool,
    /// A job the scheduler added itself, which a durable load must not drop
    /// before it has been dispatched.
    forced: bool,
    optional_failures: u32,
    optional_retry: Option<Instant>,
}

#[derive(Debug, Clone, Default)]
struct PeerState {
    failures: u32,
    not_before: Option<Instant>,
    in_flight: bool,
}

/// What a test sees of the scheduler's state.
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PeerSnapshot {
    pub(crate) peer: PublicIdentity,
    pub(crate) failures: u32,
    pub(crate) jobs: usize,
    pub(crate) in_flight: bool,
}

/// The scheduling decision, as a pure state machine.
#[derive(Debug)]
pub(crate) struct SchedulerCore {
    jobs: BTreeMap<JobKey, JobState>,
    peers: BTreeMap<PublicIdentity, PeerState>,
    order: VecDeque<PublicIdentity>,
    last_attempt: BTreeMap<JobKey, Instant>,
    in_flight: usize,
    limits: SchedulerLimits,
    jitter: fn(Duration) -> Duration,
}

impl SchedulerCore {
    pub(crate) fn new(limits: SchedulerLimits, jitter: fn(Duration) -> Duration) -> Self {
        Self {
            jobs: BTreeMap::new(),
            peers: BTreeMap::new(),
            order: VecDeque::new(),
            last_attempt: BTreeMap::new(),
            in_flight: 0,
            limits,
            jitter,
        }
    }

    /// Replaces the durable job set, keeping what this scheduler still owns.
    ///
    /// In-flight jobs are kept, because their session is still running, and so
    /// are jobs the scheduler forced on itself and has not dispatched yet.
    pub(crate) fn replace_due(&mut self, due: Vec<DueJob>, _now: Instant) {
        let mut kept = self
            .jobs
            .iter()
            .filter(|(_, state)| state.in_flight || state.forced)
            .map(|(key, state)| (key.clone(), state.clone()))
            .collect::<BTreeMap<_, _>>();
        for job in due {
            if kept.len() >= self.limits.max_scheduled_jobs && !kept.contains_key(&job.key) {
                break;
            }
            match kept.get_mut(&job.key) {
                Some(state) => state.generation = state.generation.max(job.generation),
                None => {
                    kept.insert(
                        job.key.clone(),
                        JobState {
                            generation: job.generation,
                            dispatched_generation: 0,
                            in_flight: false,
                            forced: false,
                            optional_failures: self
                                .jobs
                                .get(&job.key)
                                .map_or(0, |job| job.optional_failures),
                            optional_retry: self
                                .jobs
                                .get(&job.key)
                                .and_then(|job| job.optional_retry),
                        },
                    );
                }
            }
        }
        self.jobs = kept;
        self.reconcile_peers();
    }

    /// Adds a membership job that survives the next durable load.
    pub(crate) fn force_membership(&mut self, workspace: WorkspaceId, peer: PublicIdentity) {
        let key = JobKey::Membership { workspace, peer };
        if self.jobs.len() >= self.limits.max_scheduled_jobs && !self.jobs.contains_key(&key) {
            // The displaced job remains durable. Membership keeps precedence
            // without growing a second, uncapped queue of forced jobs.
            let replaceable = self
                .jobs
                .iter()
                .rev()
                .find(|(key, job)| !key.is_membership() && !job.in_flight);
            let Some((replaceable, _)) = replaceable else {
                return;
            };
            let replaceable = replaceable.clone();
            self.jobs.remove(&replaceable);
        }
        let entry = self.jobs.entry(key).or_insert(JobState {
            generation: 0,
            dispatched_generation: 0,
            in_flight: false,
            forced: true,
            optional_failures: 0,
            optional_retry: None,
        });
        entry.forced = true;
        self.reconcile_peers();
    }

    /// Drops peers with no jobs left and admits peers that gained one.
    fn reconcile_peers(&mut self) {
        let with_jobs = self.jobs.keys().map(JobKey::peer).collect::<BTreeSet<_>>();
        for peer in &with_jobs {
            if !self.peers.contains_key(peer) {
                self.peers.insert(*peer, PeerState::default());
                self.order.push_back(*peer);
            }
        }
        // A peer that is still running a session keeps its state until it ends.
        self.peers
            .retain(|peer, state| with_jobs.contains(peer) || state.in_flight);
        let live = self.peers.keys().copied().collect::<BTreeSet<_>>();
        self.order.retain(|peer| live.contains(peer));
    }

    fn is_failing(&self, peer: PublicIdentity) -> bool {
        self.peers
            .get(&peer)
            .is_some_and(|state| state.failures >= self.limits.failing_threshold)
    }

    fn catalog_has_capacity(&self) -> bool {
        self.jobs
            .iter()
            .filter(|(key, job)| key.is_catalog() && job.in_flight)
            .count()
            < self.limits.catalog_sessions
    }

    /// The next job to dispatch, if any slot and any peer is eligible.
    ///
    /// At most one session per peer, at most `outbound_sessions` in all, and at
    /// most `failing_peer_slots` of those for peers that keep failing. Peers are
    /// served round-robin; for one peer, membership goes before other jobs.
    pub(crate) fn next_dispatch(&mut self, now: Instant) -> Option<DueJob> {
        if self.in_flight >= self.limits.outbound_sessions {
            return None;
        }
        let failing_in_flight = self
            .peers
            .iter()
            .filter(|(peer, state)| state.in_flight && self.is_failing(**peer))
            .count();
        let catalog_has_capacity = self.catalog_has_capacity();
        for index in 0..self.order.len() {
            let peer = self.order[index];
            let Some(state) = self.peers.get(&peer) else {
                continue;
            };
            if state.in_flight || state.not_before.is_some_and(|due| due > now) {
                continue;
            }
            if self.is_failing(peer) && failing_in_flight >= self.limits.failing_peer_slots {
                continue;
            }
            let Some(key) = self.next_job_for(peer, now, catalog_has_capacity) else {
                continue;
            };
            let generation = {
                let job = self.jobs.get_mut(&key).expect("the job was just chosen");
                job.in_flight = true;
                job.dispatched_generation = job.generation;
                job.forced = false;
                job.generation
            };
            self.peers
                .get_mut(&peer)
                .expect("the peer was just chosen")
                .in_flight = true;
            self.in_flight += 1;
            self.order.remove(index);
            self.order.push_back(peer);
            self.last_attempt.insert(key.clone(), now);
            return Some(DueJob { key, generation });
        }
        None
    }

    fn next_job_for(
        &self,
        peer: PublicIdentity,
        now: Instant,
        catalog_has_capacity: bool,
    ) -> Option<JobKey> {
        let mut non_membership: Option<&JobKey> = None;
        for (key, state) in &self.jobs {
            if key.peer() != peer
                || state.in_flight
                || (key.is_catalog() && !catalog_has_capacity)
                || state.optional_retry.is_some_and(|retry| retry > now)
            {
                continue;
            }
            if key.is_membership() {
                return Some(key.clone());
            }
            if non_membership
                .is_none_or(|chosen| self.last_attempt.get(key) < self.last_attempt.get(chosen))
            {
                non_membership = Some(key);
            }
        }
        non_membership.cloned()
    }

    /// Records one session's outcome and reports what the driver must do.
    pub(crate) fn complete(
        &mut self,
        key: &JobKey,
        outcome: SessionOutcome,
        now: Instant,
    ) -> Vec<SchedulerAction> {
        let peer = key.peer();
        self.in_flight = self.in_flight.saturating_sub(1);
        if let Some(state) = self.peers.get_mut(&peer) {
            state.in_flight = false;
        }
        let dispatched = self
            .jobs
            .get(key)
            .map_or(0, |job| job.dispatched_generation);
        if let Some(job) = self.jobs.get_mut(key) {
            job.in_flight = false;
        }
        let mut actions = Vec::new();
        match outcome {
            SessionOutcome::Completed { truncated } => {
                if key.is_private() {
                    if let Some(job) = self.jobs.get_mut(key) {
                        job.optional_failures = 0;
                        job.optional_retry = None;
                    }
                } else {
                    self.succeed(peer);
                }
                actions.push(SchedulerAction::Health {
                    key: key.clone(),
                    outcome: PeerOutcome::Reachable,
                });
                if truncated {
                    // There is more to exchange, so the job stays due and the
                    // generation is not consumed.
                } else {
                    actions.push(SchedulerAction::Consume {
                        key: key.clone(),
                        generation: dispatched,
                    });
                    self.remove_if_unchanged(key, dispatched);
                }
            }
            SessionOutcome::Unreachable => {
                self.fail(key, now);
                actions.push(SchedulerAction::Health {
                    key: key.clone(),
                    outcome: PeerOutcome::Unreachable,
                });
            }
            SessionOutcome::Busy => {
                // Keep the same bounded backoff without changing reachability
                // or consuming work that has not been exchanged.
                self.fail(key, now);
            }
            SessionOutcome::Failed | SessionOutcome::UpgradeRequired => {
                self.fail(key, now);
                actions.push(SchedulerAction::Health {
                    key: key.clone(),
                    outcome: if outcome == SessionOutcome::UpgradeRequired {
                        PeerOutcome::UpgradeRequired
                    } else {
                        PeerOutcome::Failed
                    },
                });
            }
            SessionOutcome::RefusedNotAuthorized => {
                self.fail(key, now);
                actions.push(SchedulerAction::Health {
                    key: key.clone(),
                    outcome: PeerOutcome::Failed,
                });
                // A peer that does not know this Installation as a Member is
                // exactly the case a membership session resolves.
                actions.push(SchedulerAction::ForceMembership {
                    workspace: key.workspace(),
                    peer,
                });
            }
            SessionOutcome::LocalNotAuthorized | SessionOutcome::Cancelled => {
                self.jobs.remove(key);
            }
        }
        self.reconcile_peers();
        actions
    }

    /// Removes a job whose generation has not moved since it was dispatched.
    ///
    /// A wake that landed while the session ran leaves the job due again.
    fn remove_if_unchanged(&mut self, key: &JobKey, dispatched: i64) {
        if self
            .jobs
            .get(key)
            .is_some_and(|job| job.generation <= dispatched && !job.forced)
        {
            self.jobs.remove(key);
        }
    }

    fn succeed(&mut self, peer: PublicIdentity) {
        if let Some(state) = self.peers.get_mut(&peer) {
            state.failures = 0;
            state.not_before = None;
        }
    }

    fn fail(&mut self, key: &JobKey, now: Instant) {
        let limits = self.limits;
        let jitter = self.jitter;
        let failure = if key.is_private() {
            // An optional private route cannot delay Workspace work on the same peer.
            self.jobs
                .get_mut(key)
                .map(|job| (&mut job.optional_failures, &mut job.optional_retry))
        } else {
            self.peers
                .get_mut(&key.peer())
                .map(|peer| (&mut peer.failures, &mut peer.not_before))
        };
        if let Some((failures, retry)) = failure {
            *failures = failures.saturating_add(1);
            let shift = failures.saturating_sub(1).min(20);
            let delay = limits
                .retry_base
                .saturating_mul(1_u32 << shift)
                .min(limits.retry_cap);
            *retry = Some(now + jitter(delay).min(limits.retry_cap));
        }
    }

    /// The next usable retry, considering both shared and optional-route backoff.
    pub(crate) fn next_deadline(&self) -> Option<Instant> {
        if self.in_flight >= self.limits.outbound_sessions {
            return None;
        }
        let catalog_has_capacity = self.catalog_has_capacity();
        self.jobs
            .iter()
            .filter(|(key, job)| !job.in_flight && (!key.is_catalog() || catalog_has_capacity))
            .filter_map(|(key, job)| {
                let peer = self.peers.get(&key.peer())?;
                if peer.in_flight {
                    return None;
                }
                peer.not_before.max(job.optional_retry)
            })
            .min()
    }

    #[cfg(test)]
    pub(crate) const fn in_flight(&self) -> usize {
        self.in_flight
    }

    /// When a (job, peer) pair was last attempted, so an idle reload can tell
    /// which pairs have gone quiet.
    pub(crate) fn last_attempts(&self) -> BTreeMap<JobKey, Instant> {
        self.last_attempt.clone()
    }

    #[cfg(test)]
    pub(crate) fn snapshot(&self) -> Vec<PeerSnapshot> {
        self.peers
            .iter()
            .map(|(peer, state)| PeerSnapshot {
                peer: *peer,
                failures: state.failures,
                jobs: self.jobs.keys().filter(|key| key.peer() == *peer).count(),
                in_flight: state.in_flight,
            })
            .collect()
    }
}

/// Spreads retries of peers that failed together, by up to ±20 %.
pub(crate) fn production_jitter(delay: Duration) -> Duration {
    let mut sample = [0_u8; 2];
    let _ = getrandom::fill(&mut sample);
    let ratio = u64::from(SchedulerLimits::CURRENT.jitter_ratio_percent);
    let span = delay.as_millis().min(u128::from(u64::MAX)) as u64 * ratio / 50;
    let offset = if span == 0 {
        0
    } else {
        u64::from(u16::from_be_bytes(sample)) % (span + 1)
    };
    let base = delay.as_millis().min(u128::from(u64::MAX)) as u64;
    let lower = base.saturating_sub(span / 2);
    Duration::from_millis(lower.saturating_add(offset))
}

/// The same delay every time, so a test asserts a deadline rather than a range.
#[cfg(test)]
pub(crate) const fn no_jitter(delay: Duration) -> Duration {
    delay
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh_base::SecretKey;

    fn identity(seed: u8) -> PublicIdentity {
        PublicIdentity::from_bytes(*SecretKey::from_bytes(&[seed; 32]).public().as_bytes()).unwrap()
    }

    fn workspace() -> WorkspaceId {
        WorkspaceId::from_bytes([7; 16])
    }

    fn records(peer: u8, package: &str) -> JobKey {
        JobKey::Records {
            scope: [peer; 32],
            workspace: workspace(),
            package: package.to_owned(),
            peer: identity(peer),
        }
    }

    fn demand(peer: u8) -> JobKey {
        JobKey::ScopeKeyDemand {
            scope: [peer; 32],
            workspace: workspace(),
            package: "cloudless.keyless".to_owned(),
            peer: identity(peer),
        }
    }

    fn membership(peer: u8) -> JobKey {
        JobKey::Membership {
            workspace: workspace(),
            peer: identity(peer),
        }
    }

    fn due(key: JobKey, generation: i64) -> DueJob {
        DueJob { key, generation }
    }

    fn core() -> SchedulerCore {
        SchedulerCore::new(SchedulerLimits::CURRENT, no_jitter)
    }

    // Verifies: TEAM.SYS.TRANS-R06 (pending TEAM.SYS.TRANS-R08 in phase 4)
    #[test]
    fn scope_key_demand_preserves_membership_priority_per_peer_backoff_and_completion() {
        let now = Instant::now();
        let mut core = core();
        core.replace_due(
            vec![due(demand(1), 1), due(membership(1), 1), due(demand(2), 1)],
            now,
        );
        let first = core.next_dispatch(now).unwrap();
        let second = core.next_dispatch(now).unwrap();
        assert_eq!(
            BTreeSet::from([first.key.clone(), second.key.clone()]),
            BTreeSet::from([membership(1), demand(2)]),
            "membership precedes demand for its peer while another peer runs"
        );
        let failed = core.complete(&demand(2), SessionOutcome::Unreachable, now);
        assert!(
            !failed
                .iter()
                .any(|action| matches!(action, SchedulerAction::Consume { .. })),
            "failed demand cannot be consumed"
        );
        core.complete(
            &membership(1),
            SessionOutcome::Completed { truncated: false },
            now,
        );
        let third = core.next_dispatch(now).unwrap();
        assert_eq!(third.key, demand(1));
        let truncated = core.complete(
            &third.key,
            SessionOutcome::Completed { truncated: true },
            now,
        );
        assert!(
            !truncated
                .iter()
                .any(|action| matches!(action, SchedulerAction::Consume { .. }))
        );
        assert_eq!(
            core.next_dispatch(now).unwrap().key,
            demand(1),
            "truncated demand stays due"
        );
        assert_eq!(core.next_dispatch(now), None, "peer two remains in backoff");
    }

    #[tokio::test(start_paused = true)]
    async fn failed_records_and_scope_key_demand_take_turns_after_peer_backoff() {
        let mut core = SchedulerCore::new(
            SchedulerLimits {
                max_scheduled_jobs: 2,
                ..SchedulerLimits::CURRENT
            },
            no_jitter,
        );
        let jobs = vec![due(records(1, "cloudless.test"), 1), due(demand(1), 1)];
        let mut now = Instant::now();
        // Membership progress is already satisfied; both non-membership jobs
        // fit in the cap and remain due after each failed session and reload.
        core.replace_due(jobs.clone(), now);
        assert_eq!(core.snapshot()[0].jobs, 2);
        for expected in [
            records(1, "cloudless.test"),
            demand(1),
            records(1, "cloudless.test"),
            demand(1),
        ] {
            let dispatched = core.next_dispatch(now).expect("one eligible session");
            assert_eq!(dispatched.key, expected);
            assert_eq!(
                core.next_dispatch(now),
                None,
                "one in-flight session per peer"
            );
            core.complete(&dispatched.key, SessionOutcome::Failed, now);
            core.replace_due(jobs.clone(), now);
            let deadline = core.next_deadline().expect("failed peer has backoff");
            assert!(deadline > now);
            assert_eq!(core.next_dispatch(now), None, "no tight-loop retry");
            tokio::time::sleep_until(deadline).await;
            now = Instant::now();
        }
    }

    #[test]
    fn busy_keeps_work_due_and_backoff_without_reporting_health() {
        let base = Instant::now();
        let mut core = core();
        let key = records(1, "cloudless.test");
        core.replace_due(vec![due(key.clone(), 1)], base);
        let job = core.next_dispatch(base).unwrap();
        assert!(
            core.complete(&job.key, SessionOutcome::Busy, base)
                .is_empty()
        );
        assert_eq!(core.next_dispatch(base), None);
        let retry = base + Duration::from_millis(500);
        assert_eq!(core.next_deadline(), Some(retry));
        assert_eq!(core.next_dispatch(retry).unwrap().key, key);
    }

    #[test]
    fn backoff_applies_only_after_a_failure() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(vec![due(records(1, "cloudless.test"), 1)], base);
        let job = core.next_dispatch(base).expect("a new job dispatches now");
        assert_eq!(core.next_deadline(), None, "nothing is waiting yet");

        core.complete(&job.key, SessionOutcome::Unreachable, base);
        assert_eq!(core.next_dispatch(base), None);
        assert_eq!(
            core.next_deadline(),
            Some(base + Duration::from_millis(500))
        );

        let second = base + Duration::from_millis(500);
        let job = core.next_dispatch(second).expect("backoff elapsed");
        core.complete(&job.key, SessionOutcome::Unreachable, second);
        assert_eq!(core.next_deadline(), Some(second + Duration::from_secs(1)));

        let mut later = second;
        for _ in 0..8 {
            later += Duration::from_secs(120);
            let job = core.next_dispatch(later).expect("backoff elapsed");
            core.complete(&job.key, SessionOutcome::Unreachable, later);
        }
        assert_eq!(core.next_deadline(), Some(later + Duration::from_secs(60)));
    }

    #[test]
    fn success_resets_backoff() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(vec![due(records(1, "cloudless.test"), 1)], base);
        let job = core.next_dispatch(base).unwrap();
        core.complete(&job.key, SessionOutcome::Unreachable, base);
        assert!(core.next_deadline().is_some());

        core.replace_due(vec![due(records(1, "cloudless.test"), 2)], base);
        let later = base + Duration::from_secs(1);
        let job = core.next_dispatch(later).unwrap();
        core.complete(
            &job.key,
            SessionOutcome::Completed { truncated: false },
            later,
        );
        assert_eq!(core.next_deadline(), None);
    }

    #[test]
    fn backoff_of_one_peer_does_not_delay_another() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(
            vec![
                due(records(1, "cloudless.test"), 1),
                due(records(2, "cloudless.test"), 1),
            ],
            base,
        );
        let first = core.next_dispatch(base).unwrap();
        core.complete(&first.key, SessionOutcome::Unreachable, base);
        let second = core
            .next_dispatch(base)
            .expect("the other peer is eligible");
        assert_ne!(second.key.peer(), first.key.peer());
    }

    #[test]
    fn at_most_four_in_flight_and_one_per_peer() {
        let base = Instant::now();
        let mut core = core();
        let jobs = (1..=6)
            .flat_map(|peer| {
                [
                    due(records(peer, "cloudless.one"), 1),
                    due(records(peer, "cloudless.two"), 1),
                ]
            })
            .collect::<Vec<_>>();
        core.replace_due(jobs, base);
        let mut dispatched = Vec::new();
        while let Some(job) = core.next_dispatch(base) {
            dispatched.push(job);
        }
        assert_eq!(dispatched.len(), 4);
        assert_eq!(core.in_flight(), 4);
        let peers = dispatched
            .iter()
            .map(|job| job.key.peer())
            .collect::<BTreeSet<_>>();
        assert_eq!(peers.len(), 4, "one session per peer");
    }

    #[test]
    fn failing_peers_use_at_most_two_slots() {
        let base = Instant::now();
        let mut core = core();
        let jobs = (1..=6)
            .map(|peer| due(records(peer, "cloudless.test"), 1))
            .collect::<Vec<_>>();
        let failing = (1..=4).map(identity).collect::<BTreeSet<_>>();
        // Peers 1..=4 keep failing; 5 and 6 keep succeeding. Each round starts
        // far enough ahead that every backoff has elapsed.
        for round in 0..6 {
            let now = base + Duration::from_secs(300 * round);
            core.replace_due(jobs.clone(), now);
            let mut dispatched = Vec::new();
            while let Some(job) = core.next_dispatch(now) {
                dispatched.push(job);
            }
            for job in dispatched {
                let outcome = if failing.contains(&job.key.peer()) {
                    SessionOutcome::Unreachable
                } else {
                    SessionOutcome::Completed { truncated: false }
                };
                core.complete(&job.key, outcome, now);
            }
        }

        let elapsed = base + Duration::from_secs(3_600);
        core.replace_due(jobs, elapsed);
        let mut dispatched = Vec::new();
        while let Some(job) = core.next_dispatch(elapsed) {
            dispatched.push(job.key.peer());
        }
        assert_eq!(dispatched.len(), 4, "every slot is used");
        assert_eq!(
            dispatched
                .iter()
                .filter(|peer| failing.contains(peer))
                .count(),
            2,
            "failing peers cannot occupy every slot"
        );
    }

    #[test]
    fn membership_job_for_a_peer_dispatches_before_its_record_jobs() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(
            vec![due(records(1, "cloudless.test"), 1), due(membership(1), 1)],
            base,
        );
        let first = core.next_dispatch(base).unwrap();
        assert_eq!(first.key, membership(1));
    }

    #[test]
    fn round_robin_serves_every_peer_before_repeating() {
        let base = Instant::now();
        let mut core = core();
        let jobs = (1..=25)
            .map(|peer| due(records(peer, "cloudless.test"), 1))
            .collect::<Vec<_>>();
        core.replace_due(jobs, base);
        let mut served = Vec::new();
        while let Some(job) = core.next_dispatch(base) {
            served.push(job.key.peer());
            core.complete(
                &job.key,
                SessionOutcome::Completed { truncated: false },
                base,
            );
        }
        assert_eq!(served.len(), 25);
        assert_eq!(
            served.iter().copied().collect::<BTreeSet<_>>().len(),
            25,
            "every peer is served exactly once before any repeats"
        );
    }

    #[test]
    fn truncated_completion_requeues_behind_other_eligible_peers_without_consuming() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(
            vec![
                due(records(1, "cloudless.test"), 5),
                due(records(2, "cloudless.test"), 5),
            ],
            base,
        );
        let first = core.next_dispatch(base).unwrap();
        let actions = core.complete(
            &first.key,
            SessionOutcome::Completed { truncated: true },
            base,
        );
        assert!(
            !actions
                .iter()
                .any(|action| matches!(action, SchedulerAction::Consume { .. })),
            "a truncated session has more to send, so nothing is consumed"
        );
        let next = core.next_dispatch(base).unwrap();
        assert_ne!(
            next.key.peer(),
            first.key.peer(),
            "the other peer is served before the truncated one repeats"
        );
    }

    #[test]
    fn completion_consumes_the_generation_seen_at_dispatch() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(vec![due(records(1, "cloudless.test"), 5)], base);
        let job = core.next_dispatch(base).unwrap();
        // A wake lands while the session is running.
        core.replace_due(vec![due(records(1, "cloudless.test"), 9)], base);
        let actions = core.complete(
            &job.key,
            SessionOutcome::Completed { truncated: false },
            base,
        );
        assert_eq!(
            actions.iter().find_map(|action| match action {
                SchedulerAction::Consume { generation, .. } => Some(*generation),
                _ => None,
            }),
            Some(5),
            "only the generation this session saw is consumed"
        );
        assert!(
            core.next_dispatch(base).is_some(),
            "the later wake leaves the job due again"
        );
    }

    #[test]
    fn refused_not_authorized_forces_a_membership_job() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(vec![due(records(1, "cloudless.test"), 1)], base);
        let job = core.next_dispatch(base).unwrap();
        let actions = core.complete(&job.key, SessionOutcome::RefusedNotAuthorized, base);
        let forced = actions.iter().find_map(|action| match action {
            SchedulerAction::ForceMembership { workspace, peer } => Some((*workspace, *peer)),
            _ => None,
        });
        assert_eq!(forced, Some((workspace(), identity(1))));

        core.force_membership(workspace(), identity(1));
        // A durable load that knows nothing of the forced job must not drop it.
        core.replace_due(Vec::new(), base);
        let elapsed = base + Duration::from_secs(120);
        assert_eq!(
            core.next_dispatch(elapsed).map(|job| job.key),
            Some(membership(1))
        );
    }

    #[test]
    fn local_not_authorized_and_cancelled_drop_the_job_without_backoff() {
        let base = Instant::now();
        let mut core = core();
        core.replace_due(
            vec![
                due(records(1, "cloudless.test"), 1),
                due(records(2, "cloudless.test"), 1),
            ],
            base,
        );
        let first = core.next_dispatch(base).unwrap();
        assert!(
            core.complete(&first.key, SessionOutcome::LocalNotAuthorized, base)
                .is_empty()
        );
        let second = core.next_dispatch(base).unwrap();
        assert!(
            core.complete(&second.key, SessionOutcome::Cancelled, base)
                .is_empty()
        );
        assert_eq!(core.next_deadline(), None, "neither peer is in backoff");
        assert_eq!(core.next_dispatch(base), None, "both jobs are gone");
    }

    #[test]
    fn replace_due_caps_scheduled_jobs() {
        let base = Instant::now();
        let mut core = SchedulerCore::new(
            SchedulerLimits {
                max_scheduled_jobs: 3,
                ..SchedulerLimits::CURRENT
            },
            no_jitter,
        );
        let jobs = (1..=10)
            .map(|peer| due(records(peer, "cloudless.test"), 1))
            .collect::<Vec<_>>();
        core.replace_due(jobs, base);
        let mut dispatched = 0;
        while core.next_dispatch(base).is_some() {
            dispatched += 1;
        }
        assert_eq!(dispatched, 3);
    }

    fn person_catalog(peer: u8, package: &str) -> JobKey {
        JobKey::PersonCatalog {
            catalog: CatalogKey::new(
                workspace(),
                package,
                crate::WorkspacePersonId::from_bytes([7; 32]),
            ),
            peer: identity(peer),
        }
    }

    /// Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R08 (ADR 0063).
    #[test]
    fn person_scope_catalog_saturation_shares_the_record_key_and_blob_budget() {
        let now = Instant::now();
        let mut catalogs = core();
        catalogs.replace_due(
            (1..=8)
                .map(|peer| due(person_catalog(peer, "dev.test.catalog"), 1))
                .collect(),
            now,
        );
        assert!(catalogs.next_dispatch(now).is_some());
        assert!(
            catalogs.next_dispatch(now).is_none(),
            "catalog pages leave slots free while awaiting peers"
        );
        let mut core = SchedulerCore::new(
            SchedulerLimits {
                max_scheduled_jobs: 8,
                ..SchedulerLimits::CURRENT
            },
            no_jitter,
        );
        let blobs = JobKey::Blobs {
            scope: [8; 32],
            workspace: workspace(),
            package: "dev.test.blobs".into(),
            person: None,
            peer: identity(8),
        };
        let private_blob = JobKey::Blobs {
            scope: [9; 32],
            workspace: workspace(),
            package: "dev.test.blobs".into(),
            peer: identity(7),
            person: Some((
                PersonScopeId([6; 32]),
                WorkspacePersonId::from_bytes([5; 32]),
            )),
        };
        let due_keys = [
            person_catalog(1, "catalog.a"),
            person_catalog(2, "catalog.b"),
            person_catalog(3, "catalog.c"),
            membership(1),
            records(4, "dev.test.records"),
            demand(5),
            blobs.clone(),
            private_blob.clone(),
            person_catalog(10, "catalog.over-cap"),
        ];
        core.replace_due(due_keys.into_iter().map(|key| due(key, 1)).collect(), now);
        assert_eq!(
            core.snapshot().iter().map(|peer| peer.jobs).sum::<usize>(),
            8
        );
        let mut running = Vec::new();
        while let Some(job) = core.next_dispatch(now) {
            running.push(job.key);
        }
        assert_eq!(running.len(), 4);
        assert!(running.contains(&membership(1)));
        assert_eq!(
            running
                .iter()
                .filter(|key| matches!(key, JobKey::PersonCatalog { .. }))
                .count(),
            1
        );
        let mut seen = running.iter().cloned().collect::<BTreeSet<_>>();
        while !running.is_empty() {
            for key in running.drain(..) {
                let _ = core.complete(&key, SessionOutcome::Completed { truncated: false }, now);
            }
            while let Some(job) = core.next_dispatch(now) {
                seen.insert(job.key.clone());
                running.push(job.key);
            }
            assert!(running.len() <= 4);
            assert!(
                running
                    .iter()
                    .filter(|key| matches!(key, JobKey::PersonCatalog { .. }))
                    .count()
                    <= 1
            );
        }
        assert!(seen.contains(&blobs));
        assert!(seen.contains(&private_blob));
        assert!(seen.contains(&records(4, "dev.test.records")));
        assert!(seen.contains(&demand(5)));
        assert!(seen.contains(&person_catalog(1, "catalog.a")));
        assert!(!seen.contains(&person_catalog(10, "catalog.over-cap")));
    }

    /// Verifies: TEAM.SYS.TRANS-R06, TEAM.SYS.TRANS-R07 (ADR 0063).
    #[test]
    fn person_scope_optional_failure_keeps_demand_without_delaying_workspace_work() {
        let now = Instant::now();
        let mut core = core();
        let private = person_catalog(1, "dev.test.catalog");
        let record = records(1, "dev.test.records");
        core.replace_due(vec![due(private.clone(), 1)], now);
        assert_eq!(core.next_dispatch(now).unwrap().key, private);
        let actions = core.complete(&private, SessionOutcome::Unreachable, now);
        assert!(
            !actions
                .iter()
                .any(|action| matches!(action, SchedulerAction::Consume { .. }))
        );
        core.replace_due(
            vec![
                due(private.clone(), 1),
                due(record.clone(), 1),
                due(membership(1), 1),
            ],
            now,
        );
        assert_eq!(core.next_dispatch(now).unwrap().key, membership(1));
        core.complete(
            &membership(1),
            SessionOutcome::Completed { truncated: false },
            now,
        );
        assert_eq!(core.next_dispatch(now).unwrap().key, record);
        core.complete(&record, SessionOutcome::Completed { truncated: false }, now);
        assert!(core.next_dispatch(now).is_none());
        let next = core.next_deadline().unwrap();
        assert_eq!(core.next_dispatch(next).unwrap().key, private);
    }

    #[test]
    fn production_jitter_stays_within_the_ratio_and_the_cap() {
        for _ in 0..64 {
            let delay = production_jitter(Duration::from_millis(1_000));
            assert!(delay >= Duration::from_millis(800), "{delay:?}");
            assert!(delay <= Duration::from_millis(1_200), "{delay:?}");
        }
        assert_eq!(production_jitter(Duration::ZERO), Duration::ZERO);
    }

    #[test]
    fn the_outbound_session_bound_matches_the_network_budget() {
        assert_eq!(
            SchedulerLimits::CURRENT.outbound_sessions,
            crate::network::MAX_OUTBOUND_PEERS
        );
    }
    // Verifies: TEAM.SYS.TRANS-R07, TEAM.SYS.TRANS-R09
    #[test]
    fn failing_blob_peers_leave_slots_and_progress_for_membership_records_and_keys() {
        let base = Instant::now();
        let mut core = core();
        let blob = |seed| JobKey::Blobs {
            scope: [seed; 32],
            workspace: workspace(),
            package: "dev.test.blobs".into(),
            person: None,
            peer: identity(seed),
        };
        let mut jobs = (1..=4).map(|seed| due(blob(seed), 1)).collect::<Vec<_>>();
        jobs.extend([
            due(records(5, "dev.test.records"), 1),
            due(demand(6), 1),
            due(membership(5), 1),
        ]);
        let mut seen = BTreeSet::new();
        for round in 0..6 {
            let now = base + Duration::from_secs(300 * round);
            core.replace_due(jobs.clone(), now);
            let mut dispatched = Vec::new();
            while let Some(job) = core.next_dispatch(now) {
                dispatched.push(job.key);
            }
            assert!(dispatched.len() <= 4);
            if round >= 2 {
                assert!(
                    dispatched
                        .iter()
                        .filter(|job| matches!(job, JobKey::Blobs { .. }))
                        .count()
                        <= 2
                );
            }
            for key in dispatched {
                seen.insert(key.clone());
                core.complete(
                    &key,
                    if matches!(key, JobKey::Blobs { .. }) {
                        SessionOutcome::Failed
                    } else {
                        SessionOutcome::Completed { truncated: false }
                    },
                    now,
                );
            }
            // Membership consumed above must allow the same peer's record job,
            // without waiting for failing blob peers to become reachable.
            while let Some(job) = core.next_dispatch(now) {
                seen.insert(job.key.clone());
                core.complete(
                    &job.key,
                    SessionOutcome::Completed { truncated: false },
                    now,
                );
            }
        }
        assert!(seen.contains(&membership(5)));
        assert!(seen.contains(&records(5, "dev.test.records")));
        assert!(seen.contains(&demand(6)));
    }
}
