import type { Installation, Member, Membership, PrincipalsSnapshot, Workspace } from "./contracts";

export type RemovalSubject = Readonly<{ kind: "person" | "device"; id: string }>;

const ORIGINAL_DEVICE = "Original device";

type DevicePresentation = Readonly<{
  identity: string;
  label: string;
  isCurrent: boolean;
  isManager: boolean;
  canRemove: boolean;
}>;

export type MemberPresentation = Readonly<{
  principalId: string;
  name: string;
  duplicateName: boolean;
  role: "Manager" | "Member";
  indicator: string | null;
  devices: readonly DevicePresentation[];
  canRemoveAgent: boolean;
  canRenameAgent: boolean;
  agentId: string | null;
  canRemovePerson: boolean;
}>;

function isManager(self: Member | undefined, workspace: Workspace): boolean {
  return self?.kind === "person" && self.role === "manager" && self.identity === workspace.createdBy;
}

function canRemovePerson(self: Member | undefined, workspace: Workspace, person: readonly Member[]): boolean {
  return isManager(self, workspace) && person[0]?.kind === "person" && person.every(({ identity, role }) => identity !== workspace.createdBy && role !== "manager");
}

function canRemoveDevice(self: Member | undefined, workspace: Workspace, devices: readonly Member[], device: Member): boolean {
  return self?.kind === "person" && device.kind === "person" && devices.length > 1
    && device.identity !== workspace.createdBy && device.identity !== self.identity
    && (self.principalId === device.principalId || isManager(self, workspace));
}

/** These are presentation checks only; Core authorizes every removal. */
export function offersRemoval(
  installation: Installation | null,
  workspace: Workspace | undefined,
  membership: Membership | undefined,
  subject: RemovalSubject,
): boolean {
  if (!installation || !workspace || membership?.workspaceId !== workspace.id) return false;
  const self = membership.members.find(({ identity }) => identity === installation.identity);
  if (subject.kind === "person") {
    return canRemovePerson(self, workspace, membership.members.filter(({ principalId }) => principalId === subject.id));
  }
  const device = membership.members.find(({ identity }) => identity === subject.id);
  return device !== undefined && canRemoveDevice(self, workspace,
    membership.members.filter(({ principalId }) => principalId === device.principalId), device);
}

function visibleDeviceLabel(label: string): string {
  return label.normalize("NFC").replace(/ +/g, " ");
}

function qualifyDeviceLabels(devices: readonly Member[]): ReadonlyMap<string, string> {
  const byLabel = new Map<string, { identity: string; label: string }[]>();
  for (const { identity, deviceLabel } of devices) {
    const label = deviceLabel ?? ORIGINAL_DEVICE;
    const visible = visibleDeviceLabel(label);
    const matches = byLabel.get(visible);
    if (matches) matches.push({ identity, label });
    else byLabel.set(visible, [{ identity, label }]);
  }
  const qualified = new Map<string, string>();
  for (const matches of byLabel.values()) {
    if (matches.length < 2) continue;
    // Rank by stable internal identity, not roster order or which device is local.
    matches.sort((a, b) => a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0);
    let ordinal = 0;
    for (const { identity, label } of matches) {
      let display: string;
      do {
        display = `${label} (device ${++ordinal})`;
      } while (byLabel.has(visibleDeviceLabel(display)));
      qualified.set(identity, display);
    }
  }
  return qualified;
}

export async function presentMembers(
  installation: Installation,
  workspace: Workspace,
  membership: Membership,
  snapshot?: PrincipalsSnapshot,
): Promise<readonly MemberPresentation[]> {
  const scoped = snapshot?.workspaceId === membership.workspaceId ? snapshot.principals : [];
  const counts = new Map<string, number>();
  const byPrincipal = new Map<string, Member[]>();
  for (const member of membership.members) {
    const group = byPrincipal.get(member.principalId);
    if (group) group.push(member);
    else byPrincipal.set(member.principalId, [member]);
  }
  for (const principal of scoped) {
    if (principal.name && byPrincipal.has(principal.principalId)) counts.set(principal.name, (counts.get(principal.name) ?? 0) + 1);
  }
  const self = membership.members.find(({ identity }) => identity === installation.identity);
  return Array.from(byPrincipal, ([principalId, group]) => {
    const member = group[0]!;
    const hasLocalAgentCustody = self?.kind === "person" && member.localAgentCustody === true;
    const principal = scoped.find((row) => row.principalId === principalId);
    const steward = scoped.find((row) => row.principalId === member.stewardPrincipalId);
    const visibleDevices = member.kind === "person" && (self?.principalId === principalId || isManager(self, workspace)) ? group : [];
    const qualified = qualifyDeviceLabels(visibleDevices);
    const devices = visibleDevices.map((device) => ({
      identity: device.identity,
      label: qualified.get(device.identity) ?? device.deviceLabel ?? ORIGINAL_DEVICE,
      isCurrent: device.identity === installation.identity,
      isManager: device.identity === workspace.createdBy,
      canRemove: canRemoveDevice(self, workspace, group, device),
    }));
    return {
      principalId,
      name: principal?.name ?? (member.kind === "agent" ? "Unnamed Agent" : "Unnamed Member"),
      duplicateName: principal?.name != null && (counts.get(principal.name) ?? 0) > 1,
      role: group.some(({ role }) => role === "manager") ? "Manager" : "Member",
      indicator: member.kind === "agent" ? `Agent · stewarded by ${steward?.name ?? "an unnamed Member"}` : null,
      devices,
      canRemoveAgent: member.kind === "agent" && (hasLocalAgentCustody || isManager(self, workspace)),
      canRenameAgent: member.kind === "agent" && hasLocalAgentCustody,
      agentId: member.kind === "agent" ? principalId : null,
      canRemovePerson: canRemovePerson(self, workspace, group),
    };
  });
}
