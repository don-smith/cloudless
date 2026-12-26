//! Private Shell observation of background sync, independent of Package availability.

use super::*;
use crate::synchronization::scheduler::JobKey;
use std::collections::BTreeSet;
use tokio::sync::watch;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum SyncRoute {
    Membership,
    Records,
}

#[derive(Default)]
pub(super) struct WorkspaceSyncStatus {
    incompatible: BTreeSet<(PublicIdentity, SyncRoute)>,
    upgrade_required: watch::Sender<bool>,
}

impl WorkspaceSyncStatus {
    fn publish(&self) {
        let required = !self.incompatible.is_empty();
        self.upgrade_required
            .send_if_modified(|previous| std::mem::replace(previous, required) != required);
    }
}

impl CoreRuntime {
    /// Reports whether background sync has observed an incompatible protocol from
    /// a current peer. This transient Shell status contains no peer or route details.
    pub fn subscribe_workspace_upgrade_required(
        &self,
        workspace: WorkspaceId,
    ) -> Result<watch::Receiver<bool>, WorkspaceError> {
        let mut state = self.lock_workspace_state()?;
        if !state.memberships.contains_key(&workspace) {
            return Err(WorkspaceError::UnknownWorkspace);
        }
        Ok(state
            .workspace_sync
            .entry(workspace)
            .or_default()
            .upgrade_required
            .subscribe())
    }
}

impl RuntimeState {
    pub(crate) fn observe_workspace_sync_compatibility(
        &mut self,
        job: &JobKey,
        local: PublicIdentity,
        upgrade_required: bool,
    ) {
        let route = match job {
            JobKey::Membership { .. } => SyncRoute::Membership,
            JobKey::Records { .. } | JobKey::ScopeKeyDemand { .. } => SyncRoute::Records,
            JobKey::Blobs { .. } | JobKey::PersonRecords { .. } | JobKey::PersonCatalog { .. } => {
                return;
            }
        };
        let workspace = job.workspace();
        let peer = job.peer();
        if !self.memberships.get(&workspace).is_some_and(|projection| {
            projection.contains_installation_member(local)
                && projection.contains_installation_member(peer)
        }) {
            return;
        }
        if upgrade_required {
            self.workspace_sync
                .entry(workspace)
                .or_default()
                .incompatible
                .insert((peer, route));
        } else if let Some(status) = self.workspace_sync.get_mut(&workspace) {
            // A success only resolves the observation for that peer and route.
            status.incompatible.remove(&(peer, route));
        }
        if let Some(status) = self.workspace_sync.get(&workspace) {
            status.publish();
        }
    }

    pub(super) fn forget_workspace_sync_peer(
        &mut self,
        workspace: WorkspaceId,
        peer: PublicIdentity,
        local_revoked: bool,
    ) {
        if let Some(status) = self.workspace_sync.get_mut(&workspace) {
            status
                .incompatible
                .retain(|(current, _)| !local_revoked && *current != peer);
            status.publish();
        }
    }
}
