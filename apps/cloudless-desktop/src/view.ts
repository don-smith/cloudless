import { copyButtonMarkup } from "@cloudless/package-ui-sdk";
import type { CloudlessBridge } from "./bridge";
import { isBridgeError } from "./contracts";
import type { Installation, Membership, PendingDevicePairing, PrincipalsSnapshot, ShellErrorCode, Workspace } from "./contracts";
import { buildShellPresentation, type ShellPresentation } from "./presentation";
import {
  browserStatusMessageTimers,
  renderStatusMessage,
  STATUS_MESSAGE_HIDE_MS,
  type StatusMessageTimers,
} from "./status-message";
import type { ShellRoute } from "./shell";
import { ADDRESS_ICONS, entryLabel, tierTag, WORKSPACE_CHOOSER_TITLE } from "./address-bar";
import type { SettingsTab } from "./shell-address";
import type { NavigationEntry } from "./shell-navigation";
import { offersRemoval, type RemovalSubject } from "./member-presentation";

export type MemberRemovalTarget = Readonly<{ workspaceId: string; subject: RemovalSubject }>;

type MemberRemoval = Readonly<{
  subject: RemovalSubject;
  outcome: "pending" | "committed" | "uncertain" | "stale";
}>;

export type ShellModel = Readonly<{
  installation: Installation | null;
  workspaces: readonly Workspace[];
  memberships: Readonly<Record<string, Membership>>;
  principals: Readonly<Record<string, PrincipalsSnapshot>>;
  activeWorkspaceId: string | null;
  workspaceUpgradeRequired?: Readonly<Partial<Record<string, boolean>>>;
  loading: boolean;
  error: ShellErrorCode | null;
  notice: string | null;
  membershipRefreshUnavailable: string | null;
  memberRemovals: Readonly<Record<string, MemberRemoval>>;
  pendingPairings: Readonly<Partial<Record<string, readonly PendingDevicePairing[]>>>;
  /** The settings group whose action produced `error` or `notice`; null shows it at the top of the screen. */
  feedbackSection: FeedbackSection | null;
  /** The Workspace that originated a scoped result, even if the selection has changed. */
  feedbackWorkspaceId?: string;
}>;

/** A group of the Workspace settings or chooser screen that shows its own action results (`TEAM.SYS.SHELL-R08`). */
export type FeedbackSection = "workspace-name" | "your-name" | "members" | "invitations" | "pairing" | "pair-device" | "delete" | "create" | "join";

const initialModel: ShellModel = {
  installation: null,
  workspaces: [],
  memberships: {},
  principals: {},
  activeWorkspaceId: null,
  loading: false,
  error: null,
  notice: null,
  membershipRefreshUnavailable: null,
  memberRemovals: {},
  pendingPairings: {},
  feedbackSection: null,
};

export class ShellRenderer {
  public constructor(
    private readonly controls: Pick<HTMLElement, "innerHTML">,
    private readonly persistentPackagePane?: object,
  ) {}

  public packagePane(): object | undefined {
    return this.persistentPackagePane;
  }

  public async render(model: ShellModel, route: ShellRoute = { kind: "workspace-chooser" }): Promise<void> {
    const presentation = await buildShellPresentation(model, routeWorkspaceId(route));
    this.controls.innerHTML = renderShell(presentation, route);
  }
}

export class ShellController {
  private model: ShellModel = initialModel;
  private readonly watched = new Map<string, number>();
  private readonly principalRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly principalRetryDelays = new Map<string, number>();
  private nextWatch = 0;
  private disposed = false;
  private noticeTimer: unknown = null;

  public constructor(
    private readonly bridge: CloudlessBridge,
    private readonly update: (model: ShellModel) => void,
    private readonly copy: (value: Promise<string>) => Promise<void> = writeClipboardTextWhenReady,
    private readonly timers: StatusMessageTimers = browserStatusMessageTimers,
  ) {}

  public snapshot(): ShellModel { return this.model; }

  public dispose(): void {
    this.disposed = true;
    this.watched.clear();
    for (const retry of this.principalRetries.values()) clearTimeout(retry);
    this.principalRetries.clear();
    this.cancelNoticeTimer();
  }

  /** Closes the error notification; the failed action can still be retried from its control. */
  public dismissError(): void {
    this.set({ error: null });
  }

  /** Closes the warning that the roster could not be refreshed after an Agent change. */
  public dismissMembershipRefreshWarning(): void {
    this.set({ membershipRefreshUnavailable: null });
  }

  public selectWorkspace(workspaceId: string): void {
    if (!this.model.workspaces.some(({ id }) => id === workspaceId)) return;
    this.set({ activeWorkspaceId: workspaceId });
  }

  public async load(): Promise<void> {
    await this.perform(async () => {
      const [installation, workspaces] = await Promise.all([
        this.bridge.installationDetails(),
        this.bridge.listWorkspaces(),
      ]);
      const memberships = await this.loadMemberships(workspaces);
      const activeWorkspaceId = workspaces.some(({ id }) => id === this.model.activeWorkspaceId)
        ? this.model.activeWorkspaceId
        : workspaces[0]?.id ?? null;
      this.set({ installation, workspaces, memberships: this.mergeMemberships(memberships), activeWorkspaceId });
      await Promise.all(workspaces.map(({ id }) => this.loadOptionalPrincipals(id)));
    });
  }

  public async createWorkspace(name: string, personName: string): Promise<void> {
    await this.perform(async () => {
      const created = await this.bridge.createWorkspace(name, personName);
      this.set({
        workspaces: [...this.model.workspaces, created.workspace],
        memberships: this.mergeMemberships({ [created.workspace.id]: created.membership }),
        activeWorkspaceId: created.workspace.id,
        notice: `Created ${created.workspace.name}`,
        // The new Workspace's page has no create group, so the result shows at its top.
        feedbackSection: null,
      });
      await this.loadOptionalPrincipals(created.workspace.id);
    }, "create");
  }

  /** Resolves `true` once the Invitation is on the clipboard, so the control can confirm it. */
  public copyInvitation(workspaceId: string): Promise<boolean> {
    return this.copyAdmission(workspaceId, false);
  }

  public copyDevicePairingInvitation(workspaceId: string): Promise<boolean> {
    return this.copyAdmission(workspaceId, true);
  }

  private async copyAdmission(workspaceId: string, pairing: boolean): Promise<boolean> {
    if (this.model.loading) return false;
    const section = pairing ? "pairing" : "invitations";
    let copiedInvitation = false;
    await this.perform(async () => {
      const invitation = pairing ? this.bridge.createDevicePairingInvitation(workspaceId) : this.bridge.createWorkspaceInvitation(workspaceId);
      const [created, copied] = await Promise.allSettled([
        invitation,
        this.copy(invitation.then(({ value }) => value)),
      ]);
      // A failed create also fails the copy; report the cause, not its echo.
      if (created.status === "rejected") throw created.reason;
      if (copied.status === "rejected") {
        this.set({ error: "clipboard_write", feedbackWorkspaceId: workspaceId });
        return;
      }
      copiedInvitation = true;
      this.set({ notice: pairing ? "Device pairing invitation copied. Keep it private." : "Workspace Invitation copied. Keep it private.", feedbackWorkspaceId: workspaceId });
    }, section, workspaceId);
    return copiedInvitation;
  }

  public async refreshMembership(workspaceId: string): Promise<void> {
    const removal = this.model.memberRemovals[workspaceId];
    if (removal?.outcome === "pending") return;
    await this.perform(
      () => this.refreshRoster(workspaceId, removal, "Membership refreshed"), "members", removal ? workspaceId : undefined,
    );
  }

  public async joinWorkspace(invitation: string, personName: string): Promise<void> {
    await this.perform(async () => {
      const joined = await this.bridge.joinWorkspace(invitation, personName);
      const existing = this.model.workspaces.filter(({ id }) => id !== joined.workspace.id);
      this.set({
        workspaces: [...existing, joined.workspace],
        memberships: this.mergeMemberships({ [joined.workspace.id]: joined.membership }),
        activeWorkspaceId: joined.workspace.id,
        notice: `Joined ${joined.workspace.name}`,
        feedbackSection: null,
      });
      await this.loadOptionalPrincipals(joined.workspace.id);
    }, "join");
  }

  public async claimDevicePairing(invitation: string): Promise<void> {
    if (this.model.loading) return;
    await this.perform(async () => {
      await this.bridge.claimDevicePairing(invitation);
      this.set({ notice: "Request sent. Match this device’s identity and approve it on the existing device." });
    }, "pair-device");
  }

  public async completeDevicePairing(invitation: string): Promise<void> {
    if (this.model.loading) return;
    await this.perform(async () => {
      const paired = await this.bridge.completeDevicePairing(invitation);
      const { workspace } = paired;
      const existing = this.model.workspaces.filter(({ id }) => id !== workspace.id);
      this.set({ workspaces: [...existing, workspace], activeWorkspaceId: workspace.id,
        notice: `Device paired to ${workspace.name}`, feedbackSection: null });
      try {
        await this.refreshRoster(workspace.id, undefined);
      } catch {
        this.set({ error: "paired_roster_read_failed", feedbackWorkspaceId: workspace.id });
        await this.loadOptionalPrincipals(workspace.id);
        return;
      }
      if (paired.packageError) this.set({ error: paired.packageError.code, feedbackWorkspaceId: workspace.id });
    }, "pair-device");
  }

  public async refreshDevicePairings(workspaceId: string): Promise<void> {
    if (this.model.loading) return;
    await this.perform(() => this.readDevicePairings(workspaceId), "pairing", workspaceId);
  }

  private async readDevicePairings(workspaceId: string): Promise<void> {
    this.set({ pendingPairings: { ...this.model.pendingPairings, [workspaceId]: undefined } });
    try {
      const pending = await this.bridge.pendingDevicePairings(workspaceId);
      this.set({ pendingPairings: { ...this.model.pendingPairings, [workspaceId]: pending } });
    } catch {
      throw { code: "pairing_request_read_failed", retryable: true };
    }
  }

  public async decideDevicePairing(workspaceId: string, claimId: string, label: string | null): Promise<void> {
    if (this.model.loading || !this.model.pendingPairings[workspaceId]?.some(({ id }) => id === claimId)) return;
    await this.perform(async () => {
      const decide = () => label === null ? this.bridge.declineDevicePairing(workspaceId, claimId)
        : this.bridge.approveDevicePairing(workspaceId, claimId, label);
      try {
        await decide();
      } catch (error) {
        if (!isBridgeError(error) || error.code !== "invalid_input") {
          // An uncertain or stale decision is never replayed. Invalidate the old review and read current Core state.
          await Promise.allSettled([this.readDevicePairings(workspaceId), this.refreshRoster(workspaceId, undefined)]);
        }
        throw error;
      }
      const reads = await Promise.allSettled([this.readDevicePairings(workspaceId), this.refreshRoster(workspaceId, undefined)]);
      const action = label === null ? "declined" : "approved";
      this.set({ notice: reads.some(({ status }) => status === "rejected")
        ? `Pairing ${action}, but the current roster or requests could not be read. Refresh to check the current state.`
        : label === null ? "Pairing declined." : "Pairing approved. Finish pairing on the new device.", feedbackWorkspaceId: workspaceId });
    }, "pairing", workspaceId);
  }

  /** Deletes the Workspace and all of its data on this Installation (ADR 0050). */
  public async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.perform(async () => {
      const name = this.model.workspaces.find(({ id }) => id === workspaceId)?.name ?? "the Workspace";
      await this.bridge.deleteWorkspace(workspaceId);
      this.watched.delete(workspaceId);
      const retry = this.principalRetries.get(workspaceId);
      if (retry !== undefined) clearTimeout(retry);
      this.principalRetries.delete(workspaceId);
      const workspaces = this.model.workspaces.filter(({ id }) => id !== workspaceId);
      const memberships = Object.fromEntries(Object.entries(this.model.memberships).filter(([id]) => id !== workspaceId));
      const principals = Object.fromEntries(Object.entries(this.model.principals).filter(([id]) => id !== workspaceId));
      this.set({
        workspaces,
        memberships,
        principals,
        workspaceUpgradeRequired: Object.fromEntries(Object.entries(this.model.workspaceUpgradeRequired ?? {}).filter(([id]) => id !== workspaceId)),
        memberRemovals: this.memberRemovalsAfter(workspaceId),
        pendingPairings: Object.fromEntries(Object.entries(this.model.pendingPairings).filter(([id]) => id !== workspaceId)),
        activeWorkspaceId: this.model.activeWorkspaceId === workspaceId ? workspaces[0]?.id ?? null : this.model.activeWorkspaceId,
        notice: `Deleted ${name}`,
        // The deleted Workspace's page is gone, so the result shows at the top of the next screen.
        feedbackSection: null,
      });
    }, "delete");
  }

  /** Renames the Workspace on this Installation only; other Members keep their own name for it. */
  public async renameWorkspace(workspaceId: string, name: string): Promise<void> {
    await this.perform(async () => {
      const renamed = await this.bridge.renameWorkspace(workspaceId, name);
      this.set({
        workspaces: this.model.workspaces.map((workspace) => workspace.id === renamed.id ? renamed : workspace),
        notice: "Workspace renamed",
      });
    }, "workspace-name");
  }

  public async rename(workspaceId: string, name: string): Promise<void> {
    await this.perform(async () => {
      const self = this.model.memberships[workspaceId]?.members.find(({ identity, kind }) => kind === "person" && identity === this.model.installation?.identity);
      if (!self) throw { code: "invalid_input", retryable: false };
      await this.bridge.renameWorkspacePrincipal(workspaceId, self.principalId, name);
      this.set({ notice: "Name updated" });
      await this.loadOptionalPrincipals(workspaceId);
    }, "your-name");
  }

  public async addAgent(workspaceId: string, name: string): Promise<void> {
    await this.perform(async () => {
      await this.bridge.addWorkspaceAgent(workspaceId, name);
      this.set({ notice: "Agent added" });
      await this.refreshAfterAgentMutation(workspaceId);
    }, "members");
  }

  public async removeAgent(workspaceId: string, agentId: string): Promise<void> {
    await this.perform(async () => {
      await this.bridge.removeWorkspaceAgent(workspaceId, agentId);
      this.set({ notice: "Agent removed" });
      await this.refreshAfterAgentMutation(workspaceId);
    }, "members");
  }

  public removePerson(workspaceId: string, personId: string): Promise<void> {
    return this.removeMember(workspaceId, { kind: "person", id: personId });
  }

  public removeDevice(workspaceId: string, deviceIdentity: string): Promise<void> {
    return this.removeMember(workspaceId, { kind: "device", id: deviceIdentity });
  }

  private async removeMember(workspaceId: string, subject: RemovalSubject): Promise<void> {
    if (this.model.loading || !canRemoveMember(this.model, { workspaceId, subject })) return;
    const person = subject.kind === "person";
    const notRemovable = person ? "member_not_removable" : "device_not_removable";
    await this.perform(async () => {
      this.set({ memberRemovals: this.memberRemovalsAfter(workspaceId, { subject, outcome: "pending" }) });
      let outcome: MemberRemoval["outcome"] = "committed";
      try {
        if (person) await this.bridge.removeWorkspacePerson(workspaceId, subject.id);
        else await this.bridge.removeWorkspaceDevice(workspaceId, subject.id);
      } catch (error) {
        if (isBridgeError(error) && error.code === "uncertain_storage_outcome") {
          outcome = "uncertain";
        } else if (isBridgeError(error) && error.code === notRemovable) {
          outcome = "stale";
        } else {
          this.set({ memberRemovals: this.memberRemovalsAfter(workspaceId) });
          throw error;
        }
      }
      const removal = { subject, outcome };
      this.set({
        memberRemovals: this.memberRemovalsAfter(workspaceId, removal),
        ...(outcome === "committed" ? { notice: person ? "Person removed" : "Device removed" } : {}),
        ...(outcome === "stale" ? { error: notRemovable } : {}),
        ...(outcome !== "uncertain" ? this.memberRemovalFeedback(workspaceId) : {}),
      });
      // The mutation is never replayed. If the read fails, keep Person removal blocked for this Workspace.
      await this.refreshRoster(workspaceId, removal).catch(() => undefined);
    }, "members", workspaceId);
  }

  private memberRemovalFeedback(workspaceId: string): Pick<ShellModel, "feedbackSection" | "feedbackWorkspaceId"> {
    return { feedbackSection: "members", feedbackWorkspaceId: workspaceId };
  }

  private memberRemovalsAfter(workspaceId: string, removal?: MemberRemoval): ShellModel["memberRemovals"] {
    const memberRemovals = { ...this.model.memberRemovals };
    if (removal) memberRemovals[workspaceId] = removal;
    else delete memberRemovals[workspaceId];
    return memberRemovals;
  }

  private async refreshRoster(workspaceId: string, removal: MemberRemoval | undefined, notice?: string): Promise<void> {
    const membership = await this.bridge.currentMembership(workspaceId);
    if (membership.workspaceId !== workspaceId) throw { code: "invalid_input", retryable: false };
    const memberships = this.mergeMemberships({ [workspaceId]: membership });
    let result: Partial<ShellModel> = notice ? { notice } : {};
    // A read started before this mutation cannot reconcile its outcome.
    if (removal && this.model.memberRemovals[workspaceId] === removal) {
      const { subject } = removal;
      const person = subject.kind === "person";
      const present = memberships[workspaceId]?.members.some(({ identity, principalId, kind }) =>
        kind === "person" && (person ? principalId : identity) === subject.id);
      if (removal.outcome === "committed" && present) return;
      result = { ...result, memberRemovals: this.memberRemovalsAfter(workspaceId) };
      if (removal.outcome === "uncertain") {
        result = { ...result, ...(present
          ? { notice: null, error: person ? "member_removal_unconfirmed" : "device_removal_unconfirmed" }
          : { notice: person ? "This Person is no longer a Workspace Member" : "This device is no longer on the current roster" }) };
      }
    }
    this.set({
      memberships,
      membershipRefreshUnavailable: this.model.membershipRefreshUnavailable === workspaceId
        ? null : this.model.membershipRefreshUnavailable,
      ...(removal && (result.error || result.notice) ? this.memberRemovalFeedback(workspaceId) : {}),
      ...result,
    });
    await this.loadOptionalPrincipals(workspaceId);
  }

  public async renameAgent(workspaceId: string, agentId: string, name: string): Promise<void> {
    await this.perform(async () => {
      await this.bridge.renameWorkspacePrincipal(workspaceId, agentId, name);
      this.set({ notice: "Agent name updated" });
      await this.loadOptionalPrincipals(workspaceId);
    }, "members");
  }

  private async refreshAfterAgentMutation(workspaceId: string): Promise<void> {
    try {
      const membership = await this.bridge.currentMembership(workspaceId);
      this.set({
        memberships: this.mergeMemberships({ [workspaceId]: membership }),
        membershipRefreshUnavailable: this.model.membershipRefreshUnavailable === workspaceId
          ? null : this.model.membershipRefreshUnavailable,
      });
    } catch {
      this.set({ membershipRefreshUnavailable: workspaceId });
    }
    await this.loadOptionalPrincipals(workspaceId);
  }

  private mergeMemberships(memberships: Readonly<Record<string, Membership>>): Record<string, Membership> {
    const merged = { ...this.model.memberships };
    for (const [id, membership] of Object.entries(memberships)) {
      const previous = merged[id];
      if (!previous || BigInt(membership.epoch) >= BigInt(previous.epoch)) merged[id] = membership;
    }
    return merged;
  }

  private receivePrincipals(snapshot: PrincipalsSnapshot): void {
    if (!this.model.workspaces.some(({ id }) => id === snapshot.workspaceId)) return;
    this.set({ principals: this.mergePrincipals({ [snapshot.workspaceId]: snapshot }) });
  }

  private mergePrincipals(snapshots: Readonly<Record<string, PrincipalsSnapshot>>): Record<string, PrincipalsSnapshot> {
    const merged = { ...this.model.principals };
    for (const [id, snapshot] of Object.entries(snapshots)) {
      const previous = merged[id];
      if (!previous || BigInt(snapshot.cursor) >= BigInt(previous.cursor)) merged[id] = snapshot;
    }
    return merged;
  }

  private async loadOptionalPrincipals(workspaceId: string): Promise<void> {
    try {
      this.receivePrincipals(await this.bridge.principalsSnapshot(workspaceId));
    } catch {
      // The Workspace is already durable; subscription can supply its optional presentation later.
    }
    this.watchPrincipals(workspaceId);
  }

  private watchPrincipals(workspaceId: string): void {
    if (this.disposed || this.watched.has(workspaceId) || this.principalRetries.has(workspaceId)) return;
    const attempt = ++this.nextWatch;
    this.watched.set(workspaceId, attempt);
    const cursor = this.model.principals[workspaceId]?.cursor ?? "0";
    const terminated = () => {
      if (this.disposed || this.watched.get(workspaceId) !== attempt) return;
      this.watched.delete(workspaceId);
      const delay = this.principalRetryDelays.get(workspaceId) ?? 1000;
      this.principalRetryDelays.set(workspaceId, Math.min(delay * 2, 30_000));
      this.principalRetries.set(workspaceId, setTimeout(() => {
        this.principalRetries.delete(workspaceId);
        this.watchPrincipals(workspaceId);
      }, delay));
    };
    void this.bridge.subscribePrincipals(workspaceId, cursor, (snapshot) => {
      if (this.disposed || this.watched.get(workspaceId) !== attempt) return;
      this.principalRetryDelays.delete(workspaceId);
      this.receivePrincipals(snapshot);
      // The Principal wake also covers membership transitions on a remote peer.
      void this.bridge.currentMembership(workspaceId).then((membership) => {
        if (this.disposed || !this.model.workspaces.some(({ id }) => id === workspaceId)) return;
        this.set({ memberships: this.mergeMemberships({ [workspaceId]: membership }) });
      }).catch(() => undefined);
    }, terminated, (upgradeRequired) => {
      if (this.disposed || this.watched.get(workspaceId) !== attempt || !this.model.workspaces.some(({ id }) => id === workspaceId)) return;
      if (upgradeRequired === (this.model.workspaceUpgradeRequired?.[workspaceId] === true)) return;
      this.set({ workspaceUpgradeRequired: { ...this.model.workspaceUpgradeRequired, [workspaceId]: upgradeRequired } });
    }).catch(terminated);
  }

  private async loadMemberships(workspaces: readonly Workspace[]): Promise<Record<string, Membership>> {
    const pairs = await Promise.all(workspaces.map(async (workspace) =>
      [workspace.id, await this.bridge.currentMembership(workspace.id)] as const));
    return Object.fromEntries(pairs);
  }

  /** Runs one action; its result shows in `section`, or at the top of the screen when none is given. */
  private async perform(
    operation: () => Promise<void>, section: FeedbackSection | null = null, feedbackWorkspaceId?: string,
  ): Promise<void> {
    this.set({ loading: true, error: null, notice: null, feedbackSection: section, feedbackWorkspaceId: undefined });
    try {
      await operation();
    } catch (error: unknown) {
      this.set({
        error: isBridgeError(error) ? error.code : "invalid_input",
        ...(feedbackWorkspaceId !== undefined ? { feedbackWorkspaceId } : {}),
      });
    } finally {
      this.set({ loading: false });
    }
  }

  private set(change: Partial<ShellModel>): void {
    if (change.error || change.notice) {
      // A late result must not move the other message into or out of its Workspace.
      if (this.model.feedbackWorkspaceId !== change.feedbackWorkspaceId) {
        change = { error: null, notice: null, feedbackWorkspaceId: undefined, ...change };
      }
    }
    this.model = { ...this.model, ...change };
    if ("notice" in change) this.scheduleNoticeHide(change.notice ?? null);
    this.update(this.model);
  }

  /** A notice hides itself after the shared delay unless a later change replaced it (`TEAM.SYS.SHELL-R08`). */
  private scheduleNoticeHide(notice: string | null): void {
    this.cancelNoticeTimer();
    if (notice === null || this.disposed) return;
    this.noticeTimer = this.timers.setTimeout(() => {
      this.noticeTimer = null;
      if (this.model.notice === notice) this.set({ notice: null });
    }, STATUS_MESSAGE_HIDE_MS);
  }

  private cancelNoticeTimer(): void {
    if (this.noticeTimer === null) return;
    this.timers.clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
  }
}

export function canRemoveMember(model: ShellModel, { workspaceId, subject }: MemberRemovalTarget): boolean {
  return !model.memberRemovals[workspaceId]
    && offersRemoval(model.installation, model.workspaces.find(({ id }) => id === workspaceId), model.memberships[workspaceId], subject);
}

/**
 * Writes text that is still being produced. WebKit only allows a clipboard write
 * that starts during the user's click, so call this synchronously from the click
 * and let the write wait for the text.
 */
export function writeClipboardTextWhenReady(text: Promise<string>): Promise<void> {
  const blob = text.then((value) => new Blob([value], { type: "text/plain" }));
  return navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
}

const escape = (value: string): string => value
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;");

export type ShellRendererInput = Readonly<{
  packageSettings?: string;
  /** The rendered Package page, for the `package-page` route. */
  packagePage?: string;
  /** The Agent whose name is being edited in place, by Principal ID. */
  editingAgentId?: string | null;
  pendingMemberRemoval?: RemovalSubject;
  hidePersonRemoval?: boolean;
  /** The Add Personal Package flow is open, so its + button is hidden until the flow closes. */
  packageInstallOpen?: boolean;
  /** Home's launcher and Recent, for the `home` route. */
  home?: HomeInput;
}>;

/** A visible Package on Home's launcher. `id` is the Shell's own key for it. */
export type HomePackage = Readonly<{ id: string; name: string; tier: "team" | "personal"; availability: string }>;

export type HomeInput = Readonly<{
  /** Visible Packages, already filtered by the Installation's visibility setting; `null` while loading. */
  packages: readonly HomePackage[] | null;
  /** Recently visited addresses in this Workspace, newest first, Home itself excluded. */
  recent: readonly NavigationEntry[];
}>;

/** Workspace settings tabs, in order. Each has its own Shell address (ADR 0055). */
export const SETTINGS_TABS: readonly Readonly<{ id: SettingsTab; label: string }>[] = [
  { id: "general", label: "General" },
  { id: "members", label: "Members" },
  { id: "packages", label: "Packages" },
];

const ICON_ATTRIBUTES = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true" focusable="false"';
const REMOVE_ICON = `<svg ${ICON_ATTRIBUTES}><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`;
const EDIT_ICON = `<svg ${ICON_ATTRIBUTES}><path d="M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4"/></svg>`;

export function renderShell(
  presentation: ShellPresentation,
  route: ShellRoute,
  input: ShellRendererInput = {},
): string {
  const workspaceId = routeWorkspaceId(route);
  const showFeedback = presentation.feedbackWorkspaceId === undefined || presentation.feedbackWorkspaceId === workspaceId;
  const error = showFeedback && presentation.error
    ? renderStatusMessage(
      { message: presentation.error.message, failed: true },
      "data-workspace-error-dismiss",
      presentation.error.canRetry ? '<button id="retry" type="button">Retry</button>' : "",
    )
    : "";
  const refreshWarning = presentation.membershipRefreshUnavailable && workspaceId === presentation.membershipRefreshUnavailable
    ? renderStatusMessage(
      { message: "Agent change succeeded, but members could not be refreshed. Check the roster before another change.", failed: true },
      "data-membership-refresh-dismiss",
      '<button id="retry-membership-refresh" type="button">Refresh members</button>',
    )
    : "";
  const removal = presentation.memberRemoval?.workspaceId === workspaceId ? presentation.memberRemoval.outcome : null;
  const removalWarning = !presentation.loading && removal !== null && removal !== "pending"
    ? renderStatusMessage({ message: {
      committed: "Removal saved, but the roster could not confirm it. Refresh members before another removal.",
      uncertain: "Cloudless could not confirm the removal or refresh the roster. Refresh members or restart Cloudless before another removal.",
      stale: "The roster could not be refreshed. Refresh members before another removal.",
    }[removal], failed: false, persistent: true }, null, '<button id="retry-member-removal-refresh" type="button">Refresh members</button>')
    : "";
  const status = showFeedback && !presentation.loading && presentation.notice !== null
    ? renderStatusMessage({ message: presentation.notice, failed: false }, "") : null;
  const result = error || status || "";
  /**
   * The result of the last action, shown in the group that started it, or at the top of the
   * screen for a load or a result whose group is gone (`TEAM.SYS.SHELL-R08`).
   */
  const feedbackFor = (section: FeedbackSection | null): string => {
    const own = presentation.feedbackSection === section ? result : "";
    const extra = section === "members" ? refreshWarning + removalWarning : "";
    return own || extra ? `<div class="status-message-slot">${own}${extra}</div>` : "";
  };
  const topFeedback = (sections: readonly FeedbackSection[]): string =>
    presentation.feedbackSection === null || !sections.includes(presentation.feedbackSection)
      ? (result ? `<div class="status-message-slot">${result}</div>` : "")
      : "";

  if (route.kind === "workspace-chooser") {
    // The settings page structure without tabs: Join first, because people join more often than they create.
    const join = settingsGroup("join-workspace", "Join a Workspace", "", `${feedbackFor("join")}<form id="join-workspace"><label for="invitation-value">Workspace Invitation</label>
      <textarea id="invitation-value" data-sensitive required maxlength="8192" autocapitalize="off" autocorrect="off" spellcheck="false" writingsuggestions="false"></textarea><label for="join-person-name">Your name in this Workspace</label><input id="join-person-name" required maxlength="256" autocomplete="name"><button ${presentation.loading ? "disabled" : ""}>Join</button></form>`);
    const pair = settingsGroup("pair-device", "Link this device", "Use a device pairing invitation from an existing device. Pairing does not create a new Person.", `${feedbackFor("pair-device")}
      ${presentation.installationIdentity ? `<p>This device’s identity: <code class="pairing-identity">${escape(presentation.installationIdentity)}</code></p>` : ""}
      <form id="pair-device"><label for="pairing-invitation">Device pairing invitation</label><textarea id="pairing-invitation" data-sensitive required maxlength="8192" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" writingsuggestions="false"></textarea>
      <p>Send the request, compare the identity on both devices, and approve it on the existing device. Paste the same invitation again to finish pairing.</p><div class="member-actions"><button value="claim"${presentation.loading ? " disabled" : ""}>Send pairing request</button><button value="finish"${presentation.loading ? " disabled" : ""}>Finish pairing</button></div></form>`);
    const create = settingsGroup("create-workspace", "Create a Workspace", "", `${feedbackFor("create")}<form id="create-workspace"><label for="workspace-name">Workspace name</label>
      <input id="workspace-name" required maxlength="64" autocapitalize="off" autocorrect="off" spellcheck="false" writingsuggestions="false"><label for="create-person-name">Your name in this Workspace</label><input id="create-person-name" required maxlength="256" autocomplete="name"><button ${presentation.loading ? "disabled" : ""}>Create</button></form>`);
    return `<section class="shell-screen workspace-page workspace-chooser" aria-labelledby="chooser-heading"><header class="package-page-header workspace-page-header"><p class="package-page-kind">Workspaces</p><h1 id="chooser-heading" class="package-page-title">${WORKSPACE_CHOOSER_TITLE}</h1><p class="package-page-subtitle">Join a Workspace with a Workspace Invitation, or create a new one.</p></header><div class="workspace-settings-panel workspace-chooser-panel">${topFeedback(["create", "join", "pair-device"])}
    ${join}
    ${create}
    ${pair}</div></section>`;
  }

  if (route.kind === "package-page") {
    // The Package page keeps its own message space; a Workspace result shows above it only when present.
    return `${error || refreshWarning || status ? `<div class="status-message-slot">${error}${refreshWarning}${status ?? ""}</div>` : ""}${input.packagePage ?? '<section class="shell-screen"><p class="empty-state">Package information is loading.</p></section>'}`;
  }

  if (route.kind === "home") {
    // Home has no settings groups, so any Workspace result shows at its top.
    const top = error || status ? `<div class="status-message-slot">${error}${status ?? ""}</div>` : "";
    return `${top}${renderHome(presentation.workspace?.name ?? null, input.home ?? { packages: null, recent: [] })}`;
  }

  const workspace = presentation.workspace;
  if (!workspace) return `${result || refreshWarning ? `<div class="status-message-slot">${result}${refreshWarning}</div>` : ""}<section class="shell-screen"><h1>Workspace unavailable</h1><p>Choose another Workspace or retry.</p></section>`;

  const tab: SettingsTab = route.kind === "workspace-settings" ? route.tab ?? "general" : "general";
  const disabled = presentation.loading ? " disabled" : "";
  const memberCount = workspace.memberCount === 1 ? "1 Member." : `${workspace.memberCount} Members.`;
  // Every group that shows its own result. A result whose group is on another tab waits there;
  // only a load failure, or a result whose group is gone, shows at the top of the tab.
  const sections: readonly FeedbackSection[] = ["workspace-name", "your-name", "members", "invitations", "pairing", ...(workspace.canDelete ? ["delete" as const] : [])];
  let groups: string;
  if (tab === "general") {
    groups = `${settingsGroup("workspace-name", "Workspace name", "The name this Workspace has on this Installation. Other Members keep their own name for it.", `${feedbackFor("workspace-name")}<form id="rename-workspace"><label for="rename-workspace-name">Workspace name</label><div class="inline-field"><input id="rename-workspace-name" required maxlength="64" autocomplete="off" value="${escape(workspace.name)}"><button${disabled}>Rename</button></div></form>`)}
    ${settingsGroup("your-name", "Your name", "The name other Members see for you in this Workspace.", `${feedbackFor("your-name")}<form id="rename-person"><label for="rename-person-name">Name in this Workspace</label><div class="inline-field"><input id="rename-person-name" required maxlength="256" autocomplete="name" value="${escape(workspace.ownPersonName)}"><button${disabled}>Save name</button></div></form>`)}
    ${workspace.canDelete ? renderDeleteWorkspace(workspace.name, presentation.loading, feedbackFor("delete")) : ""}`;
  } else if (tab === "members") {
    const memberRows = workspace.members.map((member, index) => {
      const editing = member.canRenameAgent && member.agentId !== null && member.agentId === input.editingAgentId;
      const name = editing
        ? `<form class="member-name-form" data-rename-agent="${index}"><input class="member-name-input" required maxlength="256" autocomplete="off" spellcheck="false" aria-label="Agent name" value="${escape(member.name)}"${disabled}></form>`
        : member.canRenameAgent
          ? `<button type="button" class="member-name-edit" data-edit-agent="${index}" aria-label="Rename agent ${escape(member.name)}" title="Rename"${disabled}><strong>${escape(member.name)}</strong>${EDIT_ICON}</button>`
          : `<strong>${escape(member.name)}</strong>`;
      const details = [member.indicator, member.duplicateName ? "Duplicate name" : null].filter((value) => value !== null);
      const removable = removal === null && member.canRemovePerson && !input.hidePersonRemoval;
      const confirming = removable && input.pendingMemberRemoval?.kind === "person" && input.pendingMemberRemoval.id === member.principalId;
      const pendingDevice = input.pendingMemberRemoval?.kind === "device"
        ? member.devices.find((device) => device.identity === input.pendingMemberRemoval?.id && device.canRemove) : undefined;
      const devices = member.devices.map((device) => {
        const canRemove = device.canRemove && removal === null && !input.hidePersonRemoval;
        const details = [device.identity.slice(0, 12), device.isCurrent ? "This device" : null, device.isManager ? "Workspace Manager" : null].filter(Boolean).join(" · ");
        return `<li class="member-device"><span title="${escape(device.identity)}">${escape(device.label)} <small>${escape(details)}</small></span>${canRemove && pendingDevice !== device
          ? `<button type="button" class="secondary" data-remove-device="${escape(device.identity)}" aria-label="Remove device ${escape(device.label)} (${escape(device.identity.slice(0, 12))})"${disabled}>Remove a device</button>` : ""}</li>`;
      }).join("");
      const remove = member.canRemoveAgent
        ? `<button type="button" class="icon-button member-remove" data-remove-agent="${index}" aria-label="Remove agent ${escape(member.name)}" title="Remove agent"${disabled}>${REMOVE_ICON}</button>`
        : removable && !confirming
          ? `<button type="button" class="secondary" data-remove-member="${index}" aria-label="Remove a Person: ${escape(member.name)}"${disabled}>Remove a Person</button>`
          : "";
      const confirmingDevice = removal === null && !input.hidePersonRemoval ? pendingDevice : undefined;
      const confirmation = confirming || confirmingDevice
        ? `<div class="member-removal-confirmation" data-member-removal-confirmation role="group" aria-labelledby="member-removal-question" aria-describedby="member-removal-warning"><p id="member-removal-question">${confirmingDevice ? `Remove ${escape(confirmingDevice.label)} (${escape(confirmingDevice.identity.slice(0, 12))}) from ${escape(member.name)}?` : `Remove ${escape(member.name)} and all their devices?`}</p><p id="member-removal-warning">${confirmingDevice ? "Removing this device does not erase data it already received." : "Removing this member does not erase data they already received."}</p><div class="member-actions"><button type="button" class="secondary" data-cancel-member-removal>Cancel</button><button type="button" class="danger" data-confirm-member-removal${disabled}>${confirmingDevice ? "Remove device" : "Remove Person"}</button></div></div>`
        : "";
      return `<li class="member-row${confirmation ? " member-row--confirming" : ""}"><span class="member-identity">${name}${details.map((detail) => `<small>${escape(detail)}</small>`).join("")}</span><span class="member-actions"><span class="member-role">${member.role}</span>${remove}</span>${devices ? `<ul class="member-devices" aria-label="Devices for ${escape(member.name)}">${devices}</ul>` : ""}${confirmation}</li>`;
    }).join("");
    const members = memberRows || (workspace.membershipLoaded
      ? '<li class="empty-state">No Members are listed.</li>'
      : '<li class="empty-state">Membership is loading.</li>');
    const refresh = removalWarning ? "" : `<div><button type="button" id="refresh-membership" class="secondary"${disabled}>Refresh members</button></div>`;
    groups = `${settingsGroup("members", "Members", "People and Agents in this Workspace. A Person and the Workspace Manager can view that Person’s devices. Manager rights stay with the original creator device. You can rename an Agent you added by selecting its name.", `${feedbackFor("members")}<ol class="members">${members}</ol><form id="add-agent"><label for="agent-name">Add an Agent</label><div class="inline-field"><input id="agent-name" required maxlength="256" autocomplete="off" placeholder="Agent name"><button${disabled}>Add agent</button></div></form>${refresh}`)}
    ${workspace.canInvitePerson ? settingsGroup("invitations", "Invite a Person", "Each Workspace Invitation admits one new Person, once.", `${feedbackFor("invitations")}<div><button type="button" id="copy-invitation" class="copy-action"${disabled}>${copyButtonMarkup("Copy Workspace Invitation")}</button></div><p class="sensitive">Workspace Invitations are sensitive bearer admission material. Share them privately.</p>`) : ""}
    ${workspace.canPairDevice ? settingsGroup("pairing", "Add a device", "Pair a fresh installation to your Person. Update all Workspace devices before pairing.", `${feedbackFor("pairing")}${renderPairingRequests(workspace.pendingPairings, disabled)}`) : ""}`;
  } else {
    groups = settingsGroup("package-instances", "Package Instances", "Packages in this Workspace. Hide one from Home and the address bar list, or open it for details and controls.", input.packageSettings ?? '<p class="empty-state">Package information is loading.</p>', input.packageSettings === undefined || input.packageInstallOpen === true ? "" : '<button type="button" class="package-add" data-package-install-action="open" aria-label="Add Personal Package" title="Add Personal Package">+</button>');
  }
  return `<section class="shell-screen workspace-page" aria-labelledby="workspace-page-heading"><header class="package-page-header workspace-page-header"><p class="package-page-kind">Workspace</p><h1 id="workspace-page-heading" class="package-page-title">${escape(workspace.name)}</h1><p class="package-page-subtitle">${memberCount}</p></header>${renderSettingsTabs(tab)}<div id="workspace-settings-panel" class="workspace-settings-panel" role="tabpanel" aria-labelledby="workspace-settings-tab-${tab}">${topFeedback(sections)}
    ${groups}</div></section>`;
}

function renderPairingRequests(claims: readonly PendingDevicePairing[] | undefined, disabled: string): string {
  const rows = claims?.map(({ id, deviceIdentity }) => `<li><form data-pairing-claim="${escape(id)}">
    <p>Compare this authenticated device identity with the new device: <code class="pairing-identity">${escape(deviceIdentity)}</code></p>
    <label for="pairing-label-${escape(id)}">Friendly device label</label><input id="pairing-label-${escape(id)}" data-pairing-label required maxlength="256" autocomplete="off" placeholder="Travel laptop"${disabled}>
    <div class="member-actions"><button name="pairing-decision" value="approve"${disabled}>Approve device</button><button name="pairing-decision" value="decline" type="submit" formnovalidate class="secondary"${disabled}>Decline</button></div></form></li>`).join("") ?? "";
  return `<div><button type="button" id="copy-device-pairing" class="copy-action"${disabled}>${copyButtonMarkup("Copy device pairing invitation")}</button></div>
    <p class="sensitive">Share the one-use invitation privately. It expires after 15 minutes.</p>
    <button type="button" class="secondary" id="refresh-device-pairings"${disabled}>Refresh pairing requests</button>
    ${rows ? `<ul class="pairing-requests">${rows}</ul>` : claims ? '<p>No pending pairing requests.</p>' : ""}`;
}

/** The settings tabs. Each selects with a `replace` navigation to its own address. */
function renderSettingsTabs(selected: SettingsTab): string {
  const tabs = SETTINGS_TABS.map(({ id, label }) => {
    const current = id === selected;
    return `<button type="button" class="package-page-tab" role="tab" id="workspace-settings-tab-${id}" aria-controls="workspace-settings-panel" aria-selected="${current}" tabindex="${current ? "0" : "-1"}" data-settings-tab="${id}">${label}</button>`;
  }).join("");
  return `<div class="package-page-tabs workspace-settings-tabs" role="tablist" aria-label="Workspace settings sections" data-settings-tabs>${tabs}</div>`;
}

/** Home: the Package launcher grid, then Recent. It shows only what the Shell already knows. */
function renderHome(workspaceName: string | null, home: HomeInput): string {
  const packages = home.packages === null
    ? '<p class="empty-state">Package information is loading.</p>'
    : home.packages.length === 0
      ? '<p class="empty-state">No Packages are shown in this Workspace. <button type="button" class="home-inline-link" data-home-settings="packages">Manage Packages</button></p>'
      : `<ul class="home-launcher">${[...home.packages].sort((left, right) => left.name.localeCompare(right.name)).map(({ id, name, tier, availability }) =>
        `<li><button type="button" class="home-tile home-tile--${tier}" data-home-package="${escape(id)}" aria-label="${escape(`Open ${name}${tier === "personal" ? ", Personal Package" : ""}`)}"><span class="home-tile__icon">${ADDRESS_ICONS.package}</span><span class="home-tile__text"><span class="home-tile__name">${escape(name)}</span><small>${escape(availability)}</small></span>${tier === "personal" ? tierTag("personal") : ""}</button></li>`).join("")}</ul>`;
  const recent = home.recent.length === 0
    ? '<p class="empty-state">Pages and resources you open in this Workspace appear here.</p>'
    : `<ol class="home-recent">${home.recent.map((entry, index) =>
      `<li><button type="button" class="home-recent__item" data-home-recent="${index}"><span class="home-recent__icon${entry.tier ? ` home-recent__icon--${entry.tier}` : ""}">${ADDRESS_ICONS[entry.tier ? "package" : "recent"]}</span><span class="home-recent__label">${escape(entryLabel(entry))}</span><span class="home-recent__url">${escape(entry.address)}</span></button></li>`).join("")}</ol>`;
  return `<section class="shell-screen home-page" aria-labelledby="home-heading"><header class="package-page-header home-header"><p class="package-page-kind">${workspaceName === null ? "Workspace" : escape(workspaceName)}</p><h1 id="home-heading" class="package-page-title">Home</h1></header>
    <section class="home-section" aria-labelledby="home-packages-heading"><h2 id="home-packages-heading">Packages</h2>${packages}</section>
    <section class="home-section" aria-labelledby="home-recent-heading"><h2 id="home-recent-heading">Recent</h2>${recent}</section></section>`;
}

/**
 * Deleting a Workspace takes typing its exact name: the confirm button stays disabled until the
 * field matches, and the Shell checks it again on submit (ADR 0050).
 */
function renderDeleteWorkspace(name: string, loading: boolean, feedback: string): string {
  return `<section class="package-page-group workspace-delete" aria-labelledby="delete-workspace-heading"><div class="package-page-group-intro"><h2 id="delete-workspace-heading">Delete Workspace</h2><p>You created this Workspace and no one else is a Member.</p></div><div class="package-page-group-body">${feedback}<p>Deleting erases this Workspace and all of its data on this Installation, including its Agents and every Package's data. Files in folders mapped by Documents stay on disk. This cannot be undone.</p><form id="delete-workspace" data-workspace-name="${escape(name)}"><label for="delete-workspace-confirm">Type <strong>${escape(name)}</strong> to confirm</label><div class="inline-field"><input id="delete-workspace-confirm" autocomplete="off" spellcheck="false"><button type="submit" class="danger" disabled${loading ? ' aria-busy="true"' : ""}>Delete Workspace</button></div></form></div></section>`;
}

/** One Workspace settings or chooser group, in the Package page's two-column group structure, with an optional intro and an optional control beside its title. */
function settingsGroup(id: string, title: string, intro: string, body: string, headingAction = ""): string {
  const heading = `<h2 id="${id}-heading">${escape(title)}</h2>`;
  return `<section class="package-page-group" aria-labelledby="${id}-heading"><div class="package-page-group-intro">${headingAction ? `<div class="section-heading">${heading}${headingAction}</div>` : heading}${intro ? `<p>${escape(intro)}</p>` : ""}</div><div class="package-page-group-body">${body}</div></section>`;
}

function routeWorkspaceId(route: ShellRoute): string | null {
  return route.kind === "workspace-chooser"
    ? null
    : route.kind === "package-instance" ? route.instance.workspaceId : route.workspaceId;
}

