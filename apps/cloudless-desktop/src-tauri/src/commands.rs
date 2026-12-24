#[cfg(test)]
use crate::test_temp_dir as tempfile;

use std::str::FromStr;
use std::sync::Arc;

use cloudless_core::{
    DevicePairingInvitation, PairingClaimId, PrincipalId, PublicIdentity, WorkspaceId,
    WorkspaceInvitation,
};
use cloudless_package_host::{PackageHostCommand, ReconcileWorkspaces, WorkspaceDeletionFailure};
use tauri::{State, ipc::Channel};

use crate::DesktopState;
use crate::dto::{
    CompletedDevicePairingDto, InstallationDto, InvitationDto, InvitationSensitivity,
    MembershipDto, PendingDevicePairingDto, PrincipalsSnapshotDto, WorkspaceDto,
    WorkspacePrincipalDto, WorkspaceStateDto,
};
use crate::error::BridgeError;

pub const COMMAND_NAMES: [&str; 21] = [
    "installation_details",
    "list_workspaces",
    "create_workspace",
    "create_workspace_invitation",
    "join_workspace",
    "create_device_pairing_invitation",
    "claim_device_pairing",
    "pending_device_pairings",
    "approve_device_pairing",
    "decline_device_pairing",
    "complete_device_pairing",
    "current_membership",
    "principals_snapshot",
    "subscribe_principals",
    "rename_workspace_principal",
    "add_workspace_agent",
    "remove_workspace_agent",
    "remove_workspace_person",
    "remove_workspace_device",
    "rename_workspace",
    "delete_workspace",
];

async fn blocking<T, F>(state: &DesktopState, operation: F) -> Result<T, BridgeError>
where
    T: Send + 'static,
    F: FnOnce(Arc<cloudless_core::CoreRuntime>) -> Result<T, BridgeError> + Send + 'static,
{
    let runtime = state.runtime();
    let lease = state.lifecycle.blocking_work();
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        operation(runtime)
    })
    .await
    .map_err(|_| BridgeError::shutdown())?
}

#[tauri::command]
pub async fn installation_details(
    state: State<'_, DesktopState>,
) -> Result<InstallationDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            blocking(&state, |runtime| {
                Ok(InstallationDto {
                    identity: runtime.public_identity().to_string(),
                    display_name: runtime.display_name(),
                })
            })
            .await
        })
        .await?
}

#[tauri::command]
pub async fn list_workspaces(
    state: State<'_, DesktopState>,
) -> Result<Vec<WorkspaceDto>, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            blocking(&state, |runtime| {
                runtime
                    .list_workspaces()
                    .map(|values| values.into_iter().map(WorkspaceDto::from).collect())
                    .map_err(BridgeError::from)
            })
            .await
        })
        .await?
}

/// Renames a Workspace on this Installation only (ADR 0049). Running Package Instances see the
/// new name from their next start.
#[tauri::command]
pub async fn rename_workspace(
    workspace_id: String,
    name: String,
    state: State<'_, DesktopState>,
) -> Result<WorkspaceDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                runtime
                    .rename_workspace(workspace, &name)
                    .map(WorkspaceDto::from)
                    .map_err(BridgeError::from)
            })
            .await
        })
        .await?
}

/// Deletes a Workspace and all of its data on this Installation (ADR 0050). Only its creator may,
/// and only while no other Person is a Member; the Package Host stops its Package Instances first.
#[tauri::command]
pub async fn delete_workspace(
    workspace_id: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace = cloudless_package_host::WorkspaceId::new(workspace_id)
                .map_err(|_| BridgeError::invalid_input())?;
            let deletion = state
                .package_host()
                .delete_workspace(&workspace)
                .await
                .map_err(|failure| match failure {
                    WorkspaceDeletionFailure::Refused(refused) => BridgeError::from(refused),
                    WorkspaceDeletionFailure::Host(error) => {
                        BridgeError::workspace_deletion(&error)
                    }
                })?;
            for instance in &deletion.removed {
                state.remove_instance_tokens(instance).await;
            }
            Ok(())
        })
        .await?
}

#[tauri::command]
pub async fn create_workspace(
    name: String,
    person_name: String,
    state: State<'_, DesktopState>,
) -> Result<WorkspaceStateDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let created = blocking(&state, move |runtime| {
                let workspace = runtime
                    .create_workspace_with_person_name(&name, &person_name)
                    .map_err(BridgeError::from)?;
                let membership = roster(&runtime, workspace.id())?;
                Ok(WorkspaceStateDto {
                    workspace: workspace.into(),
                    membership,
                })
            })
            .await?;
            reconcile_packages(&state).await?;
            Ok(created)
        })
        .await?
}

#[tauri::command]
pub async fn create_workspace_invitation(
    workspace_id: String,
    state: State<'_, DesktopState>,
) -> Result<InvitationDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace_id =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let runtime = state.runtime();
            let invitation = runtime
                .create_workspace_invitation(workspace_id)
                .await
                .map_err(BridgeError::from)?;
            Ok(InvitationDto {
                value: invitation.to_string(),
                sensitivity: InvitationSensitivity::BearerAdmission,
            })
        })
        .await?
}

#[tauri::command]
pub async fn join_workspace(
    invitation: String,
    person_name: String,
    state: State<'_, DesktopState>,
) -> Result<WorkspaceStateDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let invitation = WorkspaceInvitation::from_str(&invitation)
                .map_err(|_| BridgeError::invalid_input())?;
            let runtime = state.runtime();
            let (workspace, _) = runtime
                .join_workspace_with_person_name(&invitation, &person_name)
                .await
                .map_err(BridgeError::from)?;
            reconcile_packages(&state).await?;
            Ok(WorkspaceStateDto {
                membership: roster(&runtime, workspace.id())?,
                workspace: workspace.into(),
            })
        })
        .await?
}

#[tauri::command]
pub async fn create_device_pairing_invitation(
    workspace_id: String,
    state: State<'_, DesktopState>,
) -> Result<InvitationDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let invitation = state
                .runtime()
                .create_device_pairing_invitation(workspace)
                .await?;
            Ok(InvitationDto {
                value: invitation.encoded().to_owned(),
                sensitivity: InvitationSensitivity::BearerAdmission,
            })
        })
        .await?
}

#[tauri::command]
pub async fn claim_device_pairing(
    invitation: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let invitation = DevicePairingInvitation::from_str(&invitation)
                .map_err(|_| BridgeError::invalid_input())?;
            state
                .runtime()
                .claim_device_pairing(&invitation)
                .await
                .map_err(BridgeError::from)
        })
        .await?
}

#[tauri::command]
pub async fn pending_device_pairings(
    workspace_id: String,
    state: State<'_, DesktopState>,
) -> Result<Vec<PendingDevicePairingDto>, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                runtime
                    .pending_device_pairings(workspace)
                    .map(|claims| {
                        claims
                            .into_iter()
                            .map(PendingDevicePairingDto::from)
                            .collect()
                    })
                    .map_err(BridgeError::from)
            })
            .await
        })
        .await?
}

#[tauri::command]
pub async fn approve_device_pairing(
    workspace_id: String,
    claim_id: String,
    label: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    decide_device_pairing(state.inner().clone(), workspace_id, claim_id, Some(label)).await
}

#[tauri::command]
pub async fn decline_device_pairing(
    workspace_id: String,
    claim_id: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    decide_device_pairing(state.inner().clone(), workspace_id, claim_id, None).await
}

async fn decide_device_pairing(
    state: DesktopState,
    workspace_id: String,
    claim_id: String,
    label: Option<String>,
) -> Result<(), BridgeError> {
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let claim =
                PairingClaimId::from_str(&claim_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                match label {
                    Some(label) => runtime.approve_device_pairing(workspace, claim, &label),
                    None => runtime.decline_device_pairing(workspace, claim),
                }
                .map_err(BridgeError::from)
            })
            .await
        })
        .await?
}

#[tauri::command]
pub async fn complete_device_pairing(
    invitation: String,
    state: State<'_, DesktopState>,
) -> Result<CompletedDevicePairingDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let invitation = DevicePairingInvitation::from_str(&invitation)
                .map_err(|_| BridgeError::invalid_input())?;
            let paired = state.runtime().complete_device_pairing(&invitation).await?;
            Ok(CompletedDevicePairingDto {
                workspace: paired.workspace.into(),
                package_error: reconcile_packages(&state).await.err(),
            })
        })
        .await?
}

#[tauri::command]
pub async fn current_membership(
    workspace_id: String,
    state: State<'_, DesktopState>,
) -> Result<MembershipDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace_id =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| roster(&runtime, workspace_id)).await
        })
        .await?
}

fn roster(
    runtime: &cloudless_core::CoreRuntime,
    workspace: WorkspaceId,
) -> Result<MembershipDto, BridgeError> {
    let roster = runtime
        .device_roster(workspace)
        .map_err(|_| BridgeError::new(crate::error::BridgeErrorCode::RosterReadFailed, true))?;
    let mut membership = MembershipDto::from_core(roster.membership, &roster.principals)?;
    for device in roster.devices {
        let identity = device.identity.to_string();
        if let Some(member) = membership
            .members
            .iter_mut()
            .find(|member| member.identity == identity)
        {
            member.device_label = device.label;
        }
    }
    let local_agents: std::collections::BTreeSet<_> = roster
        .locally_custodied_agents
        .into_iter()
        .map(|id| id.to_string())
        .collect();
    for member in &mut membership.members {
        if member.kind == crate::dto::PrincipalKindDto::Agent {
            member.local_agent_custody = Some(local_agents.contains(&member.principal_id));
        }
    }
    Ok(membership)
}

fn snapshot_dto(
    workspace: WorkspaceId,
    snapshot: (u64, Vec<cloudless_core::WorkspacePrincipal>),
) -> PrincipalsSnapshotDto {
    PrincipalsSnapshotDto {
        workspace_id: workspace.to_string(),
        cursor: snapshot.0.to_string(),
        principals: snapshot
            .1
            .into_iter()
            .map(WorkspacePrincipalDto::from)
            .collect(),
    }
}

#[tauri::command]
pub async fn principals_snapshot(
    workspace_id: String,
    state: State<'_, DesktopState>,
) -> Result<PrincipalsSnapshotDto, BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                runtime
                    .principals_snapshot(workspace)
                    .map(|snapshot| snapshot_dto(workspace, snapshot))
                    .map_err(BridgeError::from)
            })
            .await
        })
        .await?
}

#[tauri::command]
pub async fn rename_workspace_principal(
    workspace_id: String,
    principal_id: String,
    name: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let principal =
                PrincipalId::from_str(&principal_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                runtime
                    .rename_principal(workspace, principal, &name)
                    .map_err(BridgeError::from)
            })
            .await
        })
        .await?
}

#[tauri::command]
pub async fn add_workspace_agent(
    workspace_id: String,
    name: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                add_agent_mutation(&runtime, workspace, &name)
            })
            .await
        })
        .await?
}

fn add_agent_mutation(
    runtime: &cloudless_core::CoreRuntime,
    workspace: WorkspaceId,
    name: &str,
) -> Result<(), BridgeError> {
    runtime
        .add_agent(workspace, name)
        .map(|_| ())
        .map_err(BridgeError::from)
}

#[tauri::command]
pub async fn remove_workspace_agent(
    workspace_id: String,
    agent_id: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let agent =
                PrincipalId::from_str(&agent_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                remove_agent_mutation(&runtime, workspace, agent)
            })
            .await
        })
        .await?
}

fn remove_agent_mutation(
    runtime: &cloudless_core::CoreRuntime,
    workspace: WorkspaceId,
    agent: PrincipalId,
) -> Result<(), BridgeError> {
    runtime
        .remove_agent(workspace, agent)
        .map_err(BridgeError::from)
}

#[tauri::command]
pub async fn remove_workspace_person(
    workspace_id: String,
    person_id: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let person =
                PrincipalId::from_str(&person_id).map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                remove_person_mutation(&runtime, workspace, person)
            })
            .await
        })
        .await?
}

fn remove_person_mutation(
    runtime: &cloudless_core::CoreRuntime,
    workspace: WorkspaceId,
    person: PrincipalId,
) -> Result<(), BridgeError> {
    runtime
        .revoke_person(workspace, person)
        .map(|_| ())
        .map_err(BridgeError::member_removal)
}

#[tauri::command]
pub async fn remove_workspace_device(
    workspace_id: String,
    device_identity: String,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let device = PublicIdentity::from_str(&device_identity)
                .map_err(|_| BridgeError::invalid_input())?;
            blocking(&state, move |runtime| {
                remove_device_mutation(&runtime, workspace, device)
            })
            .await
        })
        .await?
}

fn remove_device_mutation(
    runtime: &cloudless_core::CoreRuntime,
    workspace: WorkspaceId,
    device: PublicIdentity,
) -> Result<(), BridgeError> {
    runtime
        .remove_device(workspace, device)
        .map(|_| ())
        .map_err(BridgeError::device_removal)
}

#[tauri::command]
pub async fn subscribe_principals(
    workspace_id: String,
    after_cursor: String,
    on_event: Channel<PrincipalsStreamEvent>,
    state: State<'_, DesktopState>,
) -> Result<(), BridgeError> {
    let state = state.inner().clone();
    let dispatch = state.clone();
    dispatch
        .dispatch(async move {
            let workspace =
                WorkspaceId::from_str(&workspace_id).map_err(|_| BridgeError::invalid_input())?;
            let after: u64 = after_cursor
                .parse()
                .map_err(|_| BridgeError::invalid_input())?;
            if after.to_string() != after_cursor {
                return Err(BridgeError::invalid_input());
            }
            let runtime = state.runtime();
            let watch_runtime = Arc::clone(&runtime);
            let lease = state.lifecycle.blocking_work();
            let (mut changes, mut upgrade_required) =
                tauri::async_runtime::spawn_blocking(move || {
                    let _lease = lease;
                    Ok::<_, BridgeError>((
                        watch_runtime.subscribe_principals(workspace)?,
                        watch_runtime.subscribe_workspace_upgrade_required(workspace)?,
                    ))
                })
                .await
                .map_err(|_| BridgeError::shutdown())??;
            if *changes.borrow() < after {
                return Err(BridgeError::invalid_input());
            }
            let lifecycle = state.lifecycle.clone();
            let forwarder = lifecycle.forwarder();
            tauri::async_runtime::spawn(async move {
                let _forwarder = forwarder;
                forward_principals(
                    &lifecycle,
                    &mut changes,
                    &mut upgrade_required,
                    after,
                    || {
                        let runtime = Arc::clone(&runtime);
                        let lease = lifecycle.blocking_work();
                        async move {
                            tauri::async_runtime::spawn_blocking(move || {
                                let _lease = lease;
                                runtime.principals_snapshot(workspace)
                            })
                            .await
                            .ok()?
                            .ok()
                            .map(|snapshot| snapshot_dto(workspace, snapshot))
                        }
                    },
                    |event| on_event.send(event).is_ok(),
                )
                .await;
            });
            Ok(())
        })
        .await?
}

#[derive(serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PrincipalsStreamEvent {
    Snapshot { snapshot: PrincipalsSnapshotDto },
    SyncStatus { upgrade_required: bool },
    Terminated,
}

async fn forward_principals<F, Read, Send>(
    lifecycle: &crate::lifecycle::Lifecycle,
    changes: &mut tokio::sync::watch::Receiver<u64>,
    upgrade_required: &mut tokio::sync::watch::Receiver<bool>,
    after: u64,
    mut read: F,
    mut send: Send,
) where
    F: FnMut() -> Read,
    Read: std::future::Future<Output = Option<PrincipalsSnapshotDto>>,
    Send: FnMut(PrincipalsStreamEvent) -> bool,
{
    let mut cursor = after;
    let mut prior_upgrade_required = None;
    loop {
        if lifecycle.status().phase != crate::lifecycle::Phase::Running {
            break;
        }
        // This is independent of the Principal cursor and also sent on reconnect.
        let required = *upgrade_required.borrow_and_update();
        if prior_upgrade_required.replace(required) != Some(required)
            && !send(PrincipalsStreamEvent::SyncStatus {
                upgrade_required: required,
            })
        {
            break;
        }
        let generation = *changes.borrow_and_update();
        if generation < cursor {
            break;
        }
        if generation > cursor {
            let Some(snapshot) = read().await else {
                break;
            };
            let Ok(next) = snapshot.cursor.parse::<u64>() else {
                break;
            };
            if next > cursor {
                cursor = next;
                if !send(PrincipalsStreamEvent::Snapshot { snapshot }) {
                    break;
                }
            }
            continue;
        }
        tokio::select! { biased;
            _ = lifecycle.cancelled() => break,
            result = changes.changed() => if result.is_err() { break; },
            result = upgrade_required.changed() => if result.is_err() { break; },
        }
    }
    let _ = send(PrincipalsStreamEvent::Terminated);
}

async fn reconcile_packages(state: &DesktopState) -> Result<(), BridgeError> {
    state
        .package_host()
        .execute(PackageHostCommand::ReconcileWorkspaces(
            ReconcileWorkspaces {},
        ))
        .await
        .map_err(|error| BridgeError::reconcile(&error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R06, TEAM.SYS.MEM-R08
    #[tokio::test]
    async fn remove_workspace_person_changes_the_roster_only_for_the_creator() {
        use cloudless_core::{CoreRuntime, CoreRuntimeConfig};

        let directory = tempfile::tempdir().unwrap();
        let creator = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(
            directory.path().join("creator"),
        ))
        .await
        .unwrap();
        let target = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(
            directory.path().join("target"),
        ))
        .await
        .unwrap();
        let remaining = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(
            directory.path().join("remaining"),
        ))
        .await
        .unwrap();
        let workspace = creator.create_workspace("Team").unwrap().id();
        for person in [&target, &remaining] {
            person.remember_loopback_peer_for_tests(&creator);
            creator.remember_loopback_peer_for_tests(person);
            let invitation = creator
                .create_workspace_invitation(workspace)
                .await
                .unwrap();
            person.join_workspace(&invitation).await.unwrap();
        }
        let member = target.public_identity();
        let person = creator
            .workspace_person(workspace, member)
            .unwrap()
            .unwrap()
            .id();
        let creator_person = creator
            .workspace_person(workspace, creator.public_identity())
            .unwrap()
            .unwrap()
            .id();
        let creator_before = roster(&creator, workspace).unwrap();
        let remaining_before = roster(&remaining, workspace).unwrap();
        assert_eq!(creator_before.members.len(), 3);
        assert_eq!(remaining_before.version, creator_before.version);
        assert_eq!(
            serde_json::to_value(
                remove_person_mutation(&remaining, workspace, person).unwrap_err()
            )
            .unwrap(),
            serde_json::json!({"code":"member_removal_forbidden","retryable":false})
        );
        assert_eq!(
            roster(&remaining, workspace).unwrap().version,
            remaining_before.version
        );
        assert_eq!(
            roster(&creator, workspace).unwrap().version,
            creator_before.version
        );
        assert_eq!(
            serde_json::to_value(
                remove_person_mutation(&creator, workspace, creator_person).unwrap_err()
            )
            .unwrap(),
            serde_json::json!({"code":"member_not_removable","retryable":false})
        );

        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/fixtures/bridge-contract.json"
        ))
        .unwrap();
        remove_person_mutation(&creator, workspace, person).unwrap();
        assert_eq!(
            &serde_json::to_value(()).unwrap(),
            fixture["memberMutationResponses"]
                .get("removeWorkspacePerson")
                .unwrap()
        );
        let after = roster(&creator, workspace).unwrap();
        assert_eq!(after.members.len(), 2);
        assert!(
            after
                .members
                .iter()
                .all(|row| row.identity != member.to_string())
        );
        assert_eq!(
            serde_json::to_value(remove_person_mutation(&creator, workspace, person).unwrap_err())
                .unwrap(),
            serde_json::json!({"code":"member_not_removable","retryable":false})
        );
        assert_eq!(roster(&creator, workspace).unwrap().version, after.version);
        for runtime in [&creator, &target, &remaining] {
            runtime.shutdown().await.unwrap();
        }
    }

    /// Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08
    #[tokio::test]
    async fn device_roster_projects_authenticated_label_and_device_removal_keeps_person() {
        use cloudless_core::{CoreRuntime, CoreRuntimeConfig};

        let directory = tempfile::tempdir().unwrap();
        let creator = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(
            directory.path().join("creator"),
        ))
        .await
        .unwrap();
        let device = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(
            directory.path().join("device"),
        ))
        .await
        .unwrap();
        let workspace = creator
            .create_workspace_with_person_name("Team", "Avery")
            .unwrap()
            .id();
        let offer = creator
            .create_device_pairing_invitation(workspace)
            .await
            .unwrap();
        device.claim_device_pairing(&offer).await.unwrap();
        let claim = creator.pending_device_pairings(workspace).unwrap()[0];
        let claim_dto = serde_json::to_value(PendingDevicePairingDto::from(claim)).unwrap();
        assert_eq!(
            claim_dto,
            serde_json::json!({"id": claim.id.to_string(), "deviceIdentity": device.public_identity().to_string()})
        );
        creator
            .approve_device_pairing(workspace, claim.id, "Travel laptop")
            .unwrap();
        let imported = device.complete_device_pairing(&offer).await.unwrap();
        let current = roster(&device, workspace).unwrap();
        let attached = current
            .members
            .iter()
            .find(|row| row.identity == device.public_identity().to_string())
            .unwrap();
        assert_eq!(attached.device_label.as_deref(), Some("Travel laptop"));
        assert_eq!(attached.role, crate::dto::MemberRoleDto::Member);
        assert_eq!(attached.principal_id, imported.person_id.to_string());
        assert_eq!(
            creator
                .principal(workspace, imported.person_id)
                .unwrap()
                .unwrap()
                .name(),
            Some("Avery")
        );
        assert_eq!(
            remove_device_mutation(&device, workspace, creator.public_identity())
                .unwrap_err()
                .code,
            crate::error::BridgeErrorCode::DeviceNotRemovable
        );
        assert_eq!(
            remove_person_mutation(&device, workspace, imported.person_id)
                .unwrap_err()
                .code,
            crate::error::BridgeErrorCode::MemberRemovalForbidden
        );
        remove_device_mutation(&creator, workspace, device.public_identity()).unwrap();
        let after = roster(&creator, workspace).unwrap();
        assert_eq!(after.members.len(), 1);
        assert_eq!(
            after.members[0].principal_id,
            imported.person_id.to_string()
        );
        assert!(after.members[0].device_label.is_none());
        device.shutdown().await.unwrap();
        creator.shutdown().await.unwrap();
    }

    /// Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08, TEAM.SYS.ID-R09
    #[tokio::test]
    async fn private_roster_projects_agent_custody_only_on_the_exact_steward_installation() {
        use cloudless_core::{CoreRuntime, CoreRuntimeConfig};

        let directory = tempfile::tempdir().unwrap();
        let open = |name| {
            CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(
                directory.path().join(name),
            ))
        };
        let creator = open("creator").await.unwrap();
        let custodian = open("custodian").await.unwrap();
        let sibling = open("sibling").await.unwrap();
        for (first, second) in [
            (&creator, &custodian),
            (&creator, &sibling),
            (&custodian, &sibling),
        ] {
            first.remember_loopback_peer_for_tests(second);
            second.remember_loopback_peer_for_tests(first);
        }
        let workspace = creator.create_workspace("Team").unwrap().id();
        let invitation = creator
            .create_workspace_invitation(workspace)
            .await
            .unwrap();
        custodian.join_workspace(&invitation).await.unwrap();
        let offer = custodian
            .create_device_pairing_invitation(workspace)
            .await
            .unwrap();
        sibling.claim_device_pairing(&offer).await.unwrap();
        let claim = custodian.pending_device_pairings(workspace).unwrap()[0];
        custodian
            .approve_device_pairing(workspace, claim.id, "Travel laptop")
            .unwrap();
        let paired = sibling.complete_device_pairing(&offer).await.unwrap();
        let mut creator_changes = creator.subscribe_principals(workspace).unwrap();
        let mut sibling_changes = sibling.subscribe_principals(workspace).unwrap();
        let agent = custodian.add_agent(workspace, "Agent").unwrap();

        let read_agent = |runtime: &CoreRuntime| {
            roster(runtime, workspace)
                .unwrap()
                .members
                .into_iter()
                .find(|row| row.principal_id == agent.to_string())
        };
        for (runtime, changes) in [
            (&creator, &mut creator_changes),
            (&sibling, &mut sibling_changes),
        ] {
            tokio::time::timeout(std::time::Duration::from_secs(20), async {
                while read_agent(runtime).is_none() {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .expect("the Agent reaches the other current Installations");
        }
        for (runtime, has_custody) in [(&custodian, true), (&sibling, false), (&creator, false)] {
            let row = read_agent(runtime).unwrap();
            assert_eq!(row.steward_principal_id, Some(paired.person_id.to_string()));
            assert_eq!(
                serde_json::to_value(row)
                    .unwrap()
                    .get("localAgentCustody")
                    .and_then(serde_json::Value::as_bool),
                Some(has_custody),
                "only the exact Installation has custody, not its paired sibling or the creator"
            );
        }
        assert!(
            sibling
                .rename_principal(workspace, agent, "Sibling")
                .is_err()
        );
        assert!(sibling.remove_agent(workspace, agent).is_err());
        assert!(
            creator
                .rename_principal(workspace, agent, "Creator")
                .is_err()
        );
        custodian
            .rename_principal(workspace, agent, "Custodian")
            .unwrap();
        let other_agent = custodian.add_agent(workspace, "Another Agent").unwrap();
        custodian.remove_agent(workspace, other_agent).unwrap();
        creator.remove_agent(workspace, agent).unwrap();
        for runtime in [&creator, &custodian, &sibling] {
            runtime.shutdown().await.unwrap();
        }
    }

    #[tokio::test]
    async fn roster_remains_consistent_when_an_agent_is_removed_between_reads() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shell-roster");
        let runtime = cloudless_core::CoreRuntime::open_loopback_for_tests(
            cloudless_core::CoreRuntimeConfig::new(&path),
        )
        .await
        .unwrap();
        let workspace = runtime
            .create_workspace_with_person_name("Team", "Owner")
            .unwrap()
            .id();
        let agent = runtime.add_agent(workspace, "Agent").unwrap();
        let old_membership = runtime.membership_snapshot(workspace).unwrap();
        runtime.remove_agent(workspace, agent).unwrap();
        let (_, new_principals) = runtime.principals_snapshot(workspace).unwrap();
        assert!(MembershipDto::from_core(old_membership, &new_principals).is_err());
        let current = roster(&runtime, workspace).unwrap();
        assert_eq!(current.members.len(), 1);
        assert_eq!(
            current.epoch,
            runtime
                .membership_snapshot(workspace)
                .unwrap()
                .epoch()
                .value()
                .to_string()
        );
        runtime.shutdown().await.unwrap();
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn agent_mutation_acknowledges_core_commit_without_a_roster_read() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shell-agent-ack");
        let runtime = cloudless_core::CoreRuntime::open_loopback_for_tests(
            cloudless_core::CoreRuntimeConfig::new(&path),
        )
        .await
        .unwrap();
        let workspace = runtime
            .create_workspace_with_person_name("Team", "Owner")
            .unwrap()
            .id();
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/fixtures/bridge-contract.json"
        ))
        .unwrap();
        add_agent_mutation(&runtime, workspace, "Agent").unwrap();
        assert_eq!(
            serde_json::to_value(()).unwrap(),
            fixture["agentMutationResponses"]["addWorkspaceAgent"]
        );
        let agent = runtime
            .principal_roster(workspace)
            .unwrap()
            .1
            .into_iter()
            .find(|principal| principal.kind() == cloudless_core::PrincipalKind::Agent)
            .unwrap()
            .id();
        remove_agent_mutation(&runtime, workspace, agent).unwrap();
        assert_eq!(
            serde_json::to_value(()).unwrap(),
            fixture["agentMutationResponses"]["removeWorkspaceAgent"]
        );
        assert!(roster(&runtime, WorkspaceId::from_str(&"0".repeat(32)).unwrap()).is_err());
        runtime.shutdown().await.unwrap();
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn post_start_name_read_failure_signals_termination() {
        let (wake, mut changes) = tokio::sync::watch::channel(1_u64);
        let (_status, mut upgrade_required) = tokio::sync::watch::channel(false);
        let mut reads = 0;
        let mut events = Vec::new();
        forward_principals(
            &crate::lifecycle::Lifecycle::new(),
            &mut changes,
            &mut upgrade_required,
            0,
            || {
                reads += 1;
                let snapshot = (reads == 1).then(|| PrincipalsSnapshotDto {
                    workspace_id: "a".repeat(32),
                    cursor: "1".into(),
                    principals: vec![],
                });
                async move { snapshot }
            },
            |event| {
                if matches!(event, PrincipalsStreamEvent::Snapshot { .. }) {
                    wake.send(2).unwrap();
                }
                events.push(event);
                true
            },
        )
        .await;
        assert_eq!(reads, 2);
        assert!(matches!(
            events.as_slice(),
            [
                PrincipalsStreamEvent::SyncStatus {
                    upgrade_required: false
                },
                PrincipalsStreamEvent::Snapshot { .. },
                PrincipalsStreamEvent::Terminated
            ]
        ));
        assert_eq!(
            serde_json::to_value(events.last().unwrap()).unwrap(),
            serde_json::json!({"kind": "terminated"})
        );
    }

    /// Verifies: TEAM.SYS.SHELL-R05, TEAM.SYS.TRANS-R06
    #[tokio::test]
    async fn private_principal_stream_forwards_background_status_without_advancing_the_cursor() {
        let (_profiles, mut changes) = tokio::sync::watch::channel(3_u64);
        let (status, mut upgrade_required) = tokio::sync::watch::channel(false);
        let mut status = Some(status);
        let mut events = Vec::new();
        forward_principals(
            &crate::lifecycle::Lifecycle::new(),
            &mut changes,
            &mut upgrade_required,
            3,
            || async { panic!("background status must not read a new Principal snapshot") },
            |event| {
                events.push(serde_json::to_value(event).unwrap());
                match events.len() {
                    1 => {
                        status.as_ref().unwrap().send(true).unwrap();
                    }
                    2 => {
                        status.as_ref().unwrap().send(false).unwrap();
                    }
                    3 => {
                        status.take();
                    }
                    _ => {}
                }
                true
            },
        )
        .await;
        assert_eq!(
            events,
            serde_json::json!([
                {"kind": "sync_status", "upgradeRequired": false},
                {"kind": "sync_status", "upgradeRequired": true},
                {"kind": "sync_status", "upgradeRequired": false},
                {"kind": "terminated"},
            ])
            .as_array()
            .unwrap()
            .as_slice()
        );
    }

    #[test]
    fn command_registry_is_exact_and_domain_neutral() {
        assert_eq!(
            COMMAND_NAMES,
            [
                "installation_details",
                "list_workspaces",
                "create_workspace",
                "create_workspace_invitation",
                "join_workspace",
                "create_device_pairing_invitation",
                "claim_device_pairing",
                "pending_device_pairings",
                "approve_device_pairing",
                "decline_device_pairing",
                "complete_device_pairing",
                "current_membership",
                "principals_snapshot",
                "subscribe_principals",
                "rename_workspace_principal",
                "add_workspace_agent",
                "remove_workspace_agent",
                "remove_workspace_person",
                "remove_workspace_device",
                "rename_workspace",
                "delete_workspace",
            ]
        );
        let registry = COMMAND_NAMES.join(" ");
        for forbidden in [
            "conversation",
            "repository",
            "storage_path",
            "endpoint",
            "router",
        ] {
            assert!(!registry.contains(forbidden));
        }
    }

    #[tokio::test]
    async fn blocking_dispatch_retains_lease_after_waiter_drop_through_reconciliation() {
        let root = tempfile::tempdir().unwrap();
        let application = root.path().join("application");
        std::fs::create_dir(&application).unwrap();
        let index = application.join("index.json");
        std::fs::write(&index, br#"{"schemaVersion":1,"packages":[]}"#).unwrap();
        let runtime = Arc::new(
            cloudless_core::CoreRuntime::open_loopback_for_tests(
                cloudless_core::CoreRuntimeConfig::new(root.path().join("core")),
            )
            .await
            .unwrap(),
        );
        let host = Arc::new(
            cloudless_package_host::PackageHost::open(
                cloudless_package_host::PackageHostConfig::new(
                    application,
                    index,
                    root.path().join("private"),
                    cloudless_package_host::InstallationPublicIdentity::new(
                        runtime.public_identity().to_string(),
                    )
                    .unwrap(),
                ),
                runtime.clone(),
            )
            .await
            .unwrap(),
        );
        let state = DesktopState::new(runtime.clone(), host);
        let (entered, received) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel();
        let work = state.clone();
        let dispatch = state.clone();
        let waiter = tokio::spawn(async move {
            dispatch
                .dispatch(async move {
                    blocking(&work, move |runtime| {
                        entered.send(()).unwrap();
                        released.recv().unwrap();
                        runtime.create_workspace("Admitted").unwrap();
                        Ok(())
                    })
                    .await
                    .unwrap();
                    reconcile_packages(&work).await.unwrap();
                })
                .await
        });
        received.await.unwrap();
        waiter.abort();
        // First intent closes admission while the actual blocking adapter owns its lease.
        struct Cleanup(DesktopState);
        impl crate::lifecycle::TerminalAdapter for Cleanup {
            fn stop_updates(&self) {}
            fn cleanup(
                &self,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = crate::lifecycle::ShutdownErrors> + Send + '_>,
            > {
                Box::pin(async {
                    assert_eq!(self.0.packages.snapshot().await.instances.len(), 0);
                    assert_eq!(self.0.runtime.list_workspaces().unwrap().len(), 1);
                    self.0.cleanup().await
                })
            }
            fn install(
                &self,
                _: crate::lifecycle::Install,
            ) -> Result<(), crate::lifecycle::InstallFailure> {
                panic!("Quit never installs")
            }
            fn retire_ownership(&self) -> Result<(), ()> {
                Ok(())
            }
            fn restart(&self) {
                panic!("Quit never restarts")
            }
            fn exit(&self) {}
        }
        state.lifecycle.quit(Arc::new(Cleanup(state.clone())));
        assert_eq!(
            state.lifecycle.status().phase,
            crate::lifecycle::Phase::Stopping
        );
        release.send(()).unwrap();
        state.lifecycle.finished().await;
        assert_eq!(
            state.lifecycle.status().phase,
            crate::lifecycle::Phase::Stopped
        );
    }
}
