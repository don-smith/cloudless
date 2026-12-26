import type { ShellErrorCode } from "./contracts";
import { presentMembers, type MemberPresentation } from "./member-presentation";
import type { PackageHostSnapshot } from "./package-contracts";
import type { FeedbackSection, ShellModel } from "./view";

export type ShellPresentation = Readonly<{
  activeWorkspaceIndex: number | null;
  workspace: Readonly<{
    name: string;
    ownPersonName: string;
    members: readonly MemberPresentation[];
    memberCount: number;
    membershipLoaded: boolean;
    canPairDevice: boolean;
    canInvitePerson: boolean;
    /** This Installation created the Workspace and is its only Person (ADR 0050). */
    canDelete: boolean;
  }> | null;
  loading: boolean;
  notice: string | null;
  membershipRefreshUnavailable: string | null;
  memberRemoval: Readonly<{ workspaceId: string; outcome: ShellModel["memberRemovals"][string]["outcome"] }> | null;
  /** Where `error` and `notice` show; null is the top of the screen. */
  feedbackSection: FeedbackSection | null;
  feedbackWorkspaceId?: string;
  error: Readonly<{ message: string; canRetry: boolean }> | null;
}>;

export type PackageInstancePresentation = Readonly<{
  name: string;
  availability: string;
  actionIndex: number;
  installationLocal: boolean;
  /** The admission tier, which picks the sidebar group. An override is `local` but in the Team tier. */
  tier: "team" | "personal";
  sourceLabel: "Team" | "Personal";
  canRecover: boolean;
  canDispose: boolean;
}>;

export type PackageNavigationPresentation = Readonly<{
  teamPackages: readonly PackageInstancePresentation[];
  privatePackages: readonly PackageInstancePresentation[];
}>;

export async function buildShellPresentation(
  model: ShellModel,
  selectedWorkspaceId: string | null,
): Promise<ShellPresentation> {
  const workspace = model.workspaces.find(({ id }) => id === selectedWorkspaceId) ?? null;
  const roster = workspace ? model.memberships[workspace.id] : undefined;
  const membership = roster?.workspaceId === workspace?.id ? roster : undefined;
  const members = model.installation && workspace && membership
    ? await presentMembers(model.installation, workspace, membership, model.principals[workspace.id])
    : [];
  const activeWorkspaceIndex = model.activeWorkspaceId === null
    ? null
    : model.workspaces.findIndex(({ id }) => id === model.activeWorkspaceId);
  const removal = workspace ? model.memberRemovals[workspace.id] : undefined;
  const self = membership?.members.find(({ identity, kind }) => kind === "person" && identity === model.installation?.identity);

  return {
    activeWorkspaceIndex: activeWorkspaceIndex === -1 ? null : activeWorkspaceIndex,
    workspace: workspace ? {
      name: workspace.name,
      ownPersonName: model.principals[workspace.id]?.principals.find(({ keys, kind }) => kind === "person" && keys.includes(model.installation?.identity ?? ""))?.name ?? "",
      members,
      memberCount: members.length,
      membershipLoaded: membership !== undefined && model.installation !== null,
      canPairDevice: self !== undefined,
      canInvitePerson: self?.role === "manager" && self.identity === workspace.createdBy,
      canDelete: model.installation !== null && membership !== undefined
        && workspace.createdBy === model.installation.identity
        && membership.members.every(({ kind, identity }) => kind !== "person" || identity === model.installation?.identity),
    } : null,
    loading: model.loading,
    notice: model.notice,
    membershipRefreshUnavailable: model.membershipRefreshUnavailable,
    memberRemoval: workspace && removal ? { workspaceId: workspace.id, outcome: removal.outcome } : null,
    feedbackSection: model.feedbackSection,
    feedbackWorkspaceId: model.feedbackWorkspaceId,
    // Retry reloads the Workspaces, which answers a load failure; a group's own action is retried from its control.
    error: model.error ? { message: errorMessage(model.error, model.feedbackSection === "pair-device"), canRetry: model.feedbackSection === null } : null,
  };
}

export function buildPackageNavigationPresentation(
  snapshot: PackageHostSnapshot | null,
  activeWorkspaceId: string,
): PackageNavigationPresentation {
  if (!snapshot) return { teamPackages: [], privatePackages: [] };
  const rows = snapshot.instances
    .filter(({ key }) => key.workspaceId === activeWorkspaceId)
    .flatMap((instance, actionIndex) => {
      const catalog = snapshot.packages.find(({ identity }) => identity === instance.key.packageIdentity);
      if (!catalog) return [];
      const descriptor = lifecycleDescriptor(instance.lifecycle);
      const sourceLabel: PackageInstancePresentation["sourceLabel"] = catalog.source === "local" ? "Personal" : "Team";
      const registration = snapshot.registrations.find(({ expectedIdentity }) => expectedIdentity === catalog.identity);
      // An installation registration names its tier; a bundled Package has none and is in the Team tier.
      const tier: PackageInstancePresentation["tier"] = registration?.tier
        ?? (catalog.source === "local" ? "personal" : "team");
      return [{
        name: catalog.displayName,
        actionIndex,
        installationLocal: catalog.source === "local",
        tier,
        sourceLabel,
        ...descriptor,
      }];
    });
  return {
    teamPackages: rows.filter(({ tier }) => tier === "team"),
    privatePackages: rows.filter(({ tier }) => tier === "personal"),
  };
}

export type LifecycleDescriptor = Pick<
  PackageInstancePresentation,
  "availability" | "canRecover" | "canDispose"
>;

/** How one Package Instance lifecycle reads, and which recovery controls it allows. */
export function lifecycleDescriptor(
  lifecycle: PackageHostSnapshot["instances"][number]["lifecycle"],
): LifecycleDescriptor {
  switch (lifecycle) {
    case "admitted":
      return { availability: "Getting ready", canRecover: false, canDispose: true };
    case "activating":
    case "recovering":
      return { availability: "Getting ready", canRecover: false, canDispose: false };
    case "active":
      return { availability: "Available", canRecover: false, canDispose: true };
    case "suspending":
      return { availability: "Pausing", canRecover: false, canDispose: false };
    case "suspended":
      return { availability: "Paused", canRecover: true, canDispose: true };
    case "failed":
    case "crash_loop":
      return { availability: "Needs recovery", canRecover: true, canDispose: true };
    case "disposing":
      return { availability: "Removing", canRecover: false, canDispose: false };
    case "disposed":
      return { availability: "Unavailable", canRecover: false, canDispose: false };
  }
}

export const WORKSPACE_UPGRADE_GUIDANCE = "These Installations use incompatible Cloudless versions. Update all devices in this Workspace before retrying.";

function errorMessage(code: ShellErrorCode, linking: boolean): string {
  if (linking) {
    switch (code) {
      case "invalid_input": return "Paste a current device pairing invitation and enter a device name of up to 256 UTF-8 bytes.";
      case "expired": return "This pairing invitation has expired or is no longer available. Copy a new one on your existing device.";
      case "already_used": return "Another device used this pairing invitation. Copy a new invitation on your existing device.";
      case "readiness":
      case "timeout": return "Cloudless could not reach the existing device in time. Keep it online and retry here with the same invitation.";
      case "admission_no_longer_current": return "The issuing or linked device no longer has access. Check Members on a current device before trying again.";
      case "uncertain_storage_outcome": return "Cloudless could not confirm the link. Restart and check whether the Workspace already opened. If it did not, retry with the same invitation.";
    }
  }
  const messages: Record<ShellErrorCode, string> = {
    clipboard_write: "The invitation could not be copied to the clipboard. Try again.",
    invalid_input: "The supplied value is invalid.",
    authentication: "Cloudless could not authenticate this invitation or request.",
    expired: "The invitation has expired. Ask for a new one.",
    already_used: "This invitation has already been used.",
    readiness: "Invitation addressing is not ready. Try again.",
    timeout: "Workspace onboarding timed out. Try again.",
    connection_interrupted: "The connection to the existing device was interrupted. Keep it online and retry here with the same invitation.",
    overload: "Workspace onboarding is busy. Try again.",
    invalid_bootstrap: "The received Workspace history is invalid.",
    local_conflict: "Local Workspace state conflicts with this Workspace Invitation.",
    admission_no_longer_current: "This admission is no longer current.",
    upgrade_required: WORKSPACE_UPGRADE_GUIDANCE,
    roster_read_failed: "Cloudless could not read the roster. Refresh members, or restart Cloudless if the problem persists.",
    paired_roster_read_failed: "This device joined, but Cloudless could not read the roster. Refresh members; do not pair again.",
    device_removal_forbidden: "Cloudless refused this device removal. Only a different device of that Person or the Workspace Manager can remove it.",
    device_not_removable: "This device can no longer be removed from the Workspace.",
    device_removal_failed: "Cloudless could not remove this device.",
    device_removal_unconfirmed: "Cloudless could not confirm the removal. This device is still on the current roster.",
    uncertain_storage_outcome: "Cloudless could not confirm the change. Restart Cloudless and check the current state before you try again.",
    package_reconciliation: "Some Packages could not start for this Workspace. Try again, or reopen Cloudless.",
    shutdown: "Cloudless is shutting down. Try again after reopening.",
    not_steward: "Only the steward can rename this Agent. Only the steward or Workspace Manager can remove it.",
    principal_not_bound: "This Package is not linked to the Agent.",
    not_workspace_creator: "Only the Installation that created this Workspace can delete it.",
    workspace_has_members: "This Workspace has other Members, so it cannot be deleted.",
    workspace_deletion_failed: "The Workspace's Packages could not be stopped, so nothing was deleted. Try again.",
    member_removal_forbidden: "Only the Workspace creator can remove a Person.",
    member_not_removable: "This Person can no longer be removed from the Workspace.",
    member_removal_failed: "Cloudless could not remove this Person.",
    member_removal_unconfirmed: "Cloudless could not confirm the removal. This Person is still on the current roster.",
  };
  return messages[code];
}
