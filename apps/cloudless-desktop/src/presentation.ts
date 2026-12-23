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
  const membership = workspace ? model.memberships[workspace.id] : undefined;
  const members = model.installation && workspace && membership
    ? await presentMembers(model.installation, workspace, membership, model.principals[workspace.id])
    : [];
  const activeWorkspaceIndex = model.activeWorkspaceId === null
    ? null
    : model.workspaces.findIndex(({ id }) => id === model.activeWorkspaceId);
  const removal = workspace ? model.memberRemovals[workspace.id] : undefined;

  return {
    activeWorkspaceIndex: activeWorkspaceIndex === -1 ? null : activeWorkspaceIndex,
    workspace: workspace ? {
      name: workspace.name,
      ownPersonName: model.principals[workspace.id]?.principals.find(({ keys, kind }) => kind === "person" && keys.includes(model.installation?.identity ?? ""))?.name ?? "",
      members,
      memberCount: members.length,
      membershipLoaded: membership !== undefined && model.installation !== null,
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
    error: model.error ? { message: errorMessage(model.error), canRetry: model.feedbackSection === null } : null,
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

function errorMessage(code: ShellErrorCode): string {
  const messages: Record<ShellErrorCode, string> = {
    clipboard_write: "The Workspace Invitation could not be copied to the clipboard. Try again.",
    invalid_input: "The supplied value is invalid.",
    authentication: "Workspace Invitation authentication failed.",
    expired: "The Workspace Invitation has expired.",
    already_used: "Another Installation already used this Workspace Invitation.",
    readiness: "Workspace Invitation addressing is not ready. Try again.",
    timeout: "Workspace onboarding timed out. Try again.",
    overload: "Workspace onboarding is busy. Try again.",
    invalid_bootstrap: "The received Workspace history is invalid.",
    local_conflict: "Local Workspace state conflicts with this Workspace Invitation.",
    admission_no_longer_current: "This admission is no longer current.",
    uncertain_storage_outcome: "Storage outcome is uncertain. Restart Cloudless.",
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
