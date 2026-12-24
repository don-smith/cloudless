import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  CompletedDevicePairing,
  Installation,
  Invitation,
  Membership,
  PendingDevicePairing,
  PrincipalsSnapshot,
  Workspace,
  WorkspaceState,
} from "./contracts";

export interface CloudlessBridge {
  installationDetails(): Promise<Installation>;
  listWorkspaces(): Promise<readonly Workspace[]>;
  createWorkspace(name: string, personName: string): Promise<WorkspaceState>;
  createWorkspaceInvitation(workspaceId: string): Promise<Invitation>;
  joinWorkspace(invitation: string, personName: string): Promise<WorkspaceState>;
  createDevicePairingInvitation(workspaceId: string): Promise<Invitation>;
  claimDevicePairing(invitation: string): Promise<void>;
  pendingDevicePairings(workspaceId: string): Promise<readonly PendingDevicePairing[]>;
  approveDevicePairing(workspaceId: string, claimId: string, label: string): Promise<void>;
  declineDevicePairing(workspaceId: string, claimId: string): Promise<void>;
  completeDevicePairing(invitation: string): Promise<CompletedDevicePairing>;
  /** Renames a Workspace on this Installation only (ADR 0049). */
  renameWorkspace(workspaceId: string, name: string): Promise<Workspace>;
  /** Deletes a Workspace and its data on this Installation; only its sole creator may (ADR 0050). */
  deleteWorkspace(workspaceId: string): Promise<void>;
  renameWorkspacePrincipal(workspaceId: string, principalId: string, name: string): Promise<void>;
  addWorkspaceAgent(workspaceId: string, name: string): Promise<void>;
  removeWorkspaceAgent(workspaceId: string, agentId: string): Promise<void>;
  removeWorkspacePerson(workspaceId: string, personId: string): Promise<void>;
  removeWorkspaceDevice(workspaceId: string, deviceIdentity: string): Promise<void>;
  principalsSnapshot(workspaceId: string): Promise<PrincipalsSnapshot>;
  subscribePrincipals(workspaceId: string, afterCursor: string, listener: (snapshot: PrincipalsSnapshot) => void, terminated: () => void, syncStatus: (upgradeRequired: boolean) => void): Promise<void>;
  currentMembership(workspaceId: string): Promise<Membership>;
}

export const bridge: CloudlessBridge = Object.freeze({
  installationDetails: () => invoke<Installation>("installation_details"),
  listWorkspaces: () => invoke<Workspace[]>("list_workspaces"),
  createWorkspace: (name: string, personName: string) => invoke<WorkspaceState>("create_workspace", { name, personName }),
  createWorkspaceInvitation: (workspaceId: string) =>
    invoke<Invitation>("create_workspace_invitation", { workspaceId }),
  joinWorkspace: (invitation: string, personName: string) => invoke<WorkspaceState>("join_workspace", { invitation, personName }),
  createDevicePairingInvitation: (workspaceId: string) => invoke<Invitation>("create_device_pairing_invitation", { workspaceId }),
  claimDevicePairing: (invitation: string) => invoke<void>("claim_device_pairing", { invitation }),
  pendingDevicePairings: (workspaceId: string) => invoke<PendingDevicePairing[]>("pending_device_pairings", { workspaceId }),
  approveDevicePairing: (workspaceId: string, claimId: string, label: string) => invoke<void>("approve_device_pairing", { workspaceId, claimId, label }),
  declineDevicePairing: (workspaceId: string, claimId: string) => invoke<void>("decline_device_pairing", { workspaceId, claimId }),
  completeDevicePairing: (invitation: string) => invoke<CompletedDevicePairing>("complete_device_pairing", { invitation }),
  renameWorkspace: (workspaceId: string, name: string) => invoke<Workspace>("rename_workspace", { workspaceId, name }),
  deleteWorkspace: (workspaceId: string) => invoke<void>("delete_workspace", { workspaceId }),
  renameWorkspacePrincipal: (workspaceId: string, principalId: string, name: string) => invoke<void>("rename_workspace_principal", { workspaceId, principalId, name }),
  addWorkspaceAgent: (workspaceId: string, name: string) => invoke<void>("add_workspace_agent", { workspaceId, name }),
  removeWorkspaceAgent: (workspaceId: string, agentId: string) => invoke<void>("remove_workspace_agent", { workspaceId, agentId }),
  removeWorkspacePerson: (workspaceId: string, personId: string) => invoke<void>("remove_workspace_person", { workspaceId, personId }),
  removeWorkspaceDevice: (workspaceId: string, deviceIdentity: string) => invoke<void>("remove_workspace_device", { workspaceId, deviceIdentity }),
  principalsSnapshot: (workspaceId: string) => invoke<PrincipalsSnapshot>("principals_snapshot", { workspaceId }),
  subscribePrincipals: async (workspaceId: string, afterCursor: string, listener: (snapshot: PrincipalsSnapshot) => void, terminated: () => void, syncStatus: (upgradeRequired: boolean) => void) => {
    const onEvent = new Channel<{ kind: "snapshot"; snapshot: PrincipalsSnapshot } | { kind: "sync_status"; upgradeRequired: boolean } | { kind: "terminated" }>((event) => {
      if (event.kind === "terminated") terminated();
      else if (event.kind === "sync_status") syncStatus(event.upgradeRequired);
      else listener(event.snapshot);
    });
    await invoke("subscribe_principals", { workspaceId, afterCursor, onEvent });
  },
  currentMembership: (workspaceId: string) =>
    invoke<Membership>("current_membership", { workspaceId }),
});
