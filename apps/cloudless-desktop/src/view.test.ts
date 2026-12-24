import { describe, expect, it, vi } from "vitest";
import fixture from "../contracts/fixtures/bridge-contract.json";
import type { CloudlessBridge } from "./bridge";
import type { BridgeError, Installation, Invitation, Membership, PrincipalsSnapshot, Workspace, WorkspaceState } from "./contracts";
import { buildShellPresentation } from "./presentation";
import type { ShellRoute } from "./shell";
import { ShellController, ShellRenderer, renderShell, writeClipboardTextWhenReady, type ShellModel } from "./view";

const installation = fixture.installation as Installation;
const workspace = fixture.workspace as Workspace;
const membership = fixture.membership as Membership;
const invitation = fixture.invitation as Invitation;

function fakeBridge(overrides: Partial<CloudlessBridge> = {}): CloudlessBridge {
  const state: WorkspaceState = { workspace, membership };
  return {
    installationDetails: async () => installation,
    listWorkspaces: async () => [workspace],
    createWorkspace: async () => state,
    createWorkspaceInvitation: async () => invitation,
    joinWorkspace: async () => state,
    renameWorkspace: async (workspaceId, name) => ({ ...workspace, id: workspaceId, name }),
    deleteWorkspace: async () => undefined,
    currentMembership: async () => membership,
    renameWorkspacePrincipal: async () => undefined,
    addWorkspaceAgent: async () => undefined,
    removeWorkspaceAgent: async () => undefined,
    createDevicePairingInvitation: async () => fixture.invitation as Invitation,
    claimDevicePairing: async () => undefined,
    completeDevicePairing: async () => ({ workspace, packageError: null }),
    pendingDevicePairings: async () => [],
    approveDevicePairing: async () => undefined,
    declineDevicePairing: async () => undefined,
    removeWorkspaceDevice: async () => undefined,
    removeWorkspacePerson: async () => undefined,
    principalsSnapshot: async (workspaceId): Promise<PrincipalsSnapshot> => ({ ...fixture.principals, workspaceId, cursor: "0" } as PrincipalsSnapshot),
    subscribePrincipals: async () => undefined,
    ...overrides,
  };
}

function model(change: Partial<ShellModel> = {}): ShellModel {
  return {
    installation,
    workspaces: [workspace],
    memberships: { [workspace.id]: membership },
    principals: {},
    activeWorkspaceId: workspace.id,
    loading: false,
    error: null,
    notice: null,
    membershipRefreshUnavailable: null,
    memberRemovals: {},
    pendingPairings: {},
    feedbackSection: null,
    ...change,
  };
}

async function rendered(source: ShellModel, route: ShellRoute): Promise<string> {
  return renderShell(await buildShellPresentation(source, "workspaceId" in route ? route.workspaceId : null), route);
}

describe("Shell Workspace screens", () => {
  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08, TEAM.SYS.ID-R09
  it("shows Agent rename and removal only to the custodian, with removal also available to the original creator", async () => {
    const custodian = membership.members[0]!;
    const sibling = { ...custodian, identity: "7".repeat(64) };
    const agent = {
      kind: "agent", role: "member", principalId: "8".repeat(64), identity: "9".repeat(64),
      stewardPrincipalId: custodian.principalId,
    } as const;
    const route = { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" } as const;
    for (const [identity, localAgentCustody, rename, remove] of [
      [sibling.identity, false, false, false],
      [custodian.identity, true, true, true],
      [workspace.createdBy, false, false, true],
    ] as const) {
      const roster = { ...membership, members: [...membership.members, sibling, { ...agent, localAgentCustody }] };
      const html = await rendered(model({ installation: { ...installation, identity }, memberships: { [workspace.id]: roster } }), route);
      expect(html).toContain("Unnamed Agent");
      expect(html.includes("data-edit-agent"), "rename").toBe(rename);
      expect(html.includes("data-remove-agent"), "remove").toBe(remove);
    }
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.SHELL-R05
  it("accepts background status updates for an open Workspace without onboarding or a Principal snapshot change", async () => {
    const statuses = new Map<string, (upgradeRequired: boolean) => void>();
    const otherWorkspace = { ...workspace, id: "f".repeat(32) };
    const join = vi.fn();
    const claim = vi.fn();
    const complete = vi.fn();
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [workspace, otherWorkspace],
      currentMembership: async (workspaceId) => ({ ...membership, workspaceId }),
      subscribePrincipals: async (id, _cursor, _next, _terminated, syncStatus) => { statuses.set(id, syncStatus); },
      joinWorkspace: join,
      claimDevicePairing: claim,
      completeDevicePairing: complete,
    }), () => undefined);
    await controller.load();
    const principals = controller.snapshot().principals;
    statuses.get(workspace.id)!(true);
    statuses.get(otherWorkspace.id)!(false);
    expect(controller.snapshot().workspaceUpgradeRequired).toEqual({ [workspace.id]: true });
    expect(controller.snapshot().principals).toBe(principals);
    expect(controller.snapshot().error).toBeNull();
    statuses.get(workspace.id)!(false);
    expect(controller.snapshot().workspaceUpgradeRequired).toEqual({ [workspace.id]: false });
    expect(join).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    controller.dispose();
    statuses.get(workspace.id)!(true);
    expect(controller.snapshot().workspaceUpgradeRequired?.[workspace.id]).toBe(false);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.ID-R06
  it("keeps a replicated device label across a roster refresh without naming the Person after it", async () => {
    let roster = membership;
    const original = membership.members[0]!;
    const laptop = { ...original, identity: "7".repeat(64), deviceLabel: "Travel <laptop>" };
    const controller = new ShellController(fakeBridge({ currentMembership: async () => roster }), () => undefined);
    const route = { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" } as const;
    await controller.load();
    expect(await rendered(controller.snapshot(), route)).not.toContain("Travel");
    roster = { ...membership, epoch: "3", members: [...membership.members, laptop] };
    await controller.refreshMembership(workspace.id);
    const first = await rendered(controller.snapshot(), route);
    expect(first).toContain("Travel &lt;laptop&gt;");
    expect(first.match(/<strong>Remote<\/strong>/g)).toHaveLength(1);
    expect(first).toContain("2 Members.");
    roster = { ...roster, epoch: "4", members: [...roster.members].reverse() };
    await controller.refreshMembership(workspace.id);
    const next = await rendered(controller.snapshot(), route);
    expect(next).toContain("Travel &lt;laptop&gt;");
    expect(next.match(/<strong>Remote<\/strong>/g)).toHaveLength(1);
    expect(controller.snapshot().principals[workspace.id]?.principals[0]?.name).toBe("Remote");
    controller.dispose();
  });
  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09
  it("keeps request, explicit approval and durable device import separate", async () => {
    const requested = { id: "8".repeat(64), deviceIdentity: "7".repeat(64) };
    const claim = vi.fn(async () => undefined);
    const approve = vi.fn(async () => { requests = []; });
    const complete = vi.fn(async () => ({ workspace, packageError: null }));
    let requests = [requested];
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [],
      claimDevicePairing: claim,
      completeDevicePairing: complete,
      pendingDevicePairings: async () => requests,
      approveDevicePairing: approve,
    }), () => undefined);
    await controller.load();
    await controller.claimDevicePairing("synthetic pairing invitation");
    expect(claim).toHaveBeenCalledExactlyOnceWith("synthetic pairing invitation");
    expect(complete).not.toHaveBeenCalled();
    expect(controller.snapshot().workspaces).toEqual([]);
    expect(JSON.stringify(controller.snapshot())).not.toContain("synthetic pairing invitation");
    const issuer = new ShellController(fakeBridge({ pendingDevicePairings: async () => requests, approveDevicePairing: approve }), () => undefined);
    await issuer.load();
    await issuer.decideDevicePairing(workspace.id, requested.id, "Laptop");
    expect(approve).not.toHaveBeenCalled();
    await issuer.refreshDevicePairings(workspace.id);
    const route = { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" } as const;
    expect(await rendered(issuer.snapshot(), route)).toContain(requested.deviceIdentity);
    await issuer.decideDevicePairing(workspace.id, requested.id, "Laptop");
    expect(approve).toHaveBeenCalledExactlyOnceWith(workspace.id, requested.id, "Laptop");
    expect(await rendered(issuer.snapshot(), route)).toContain("Finish pairing on the new device");
    expect(issuer.snapshot().pendingPairings[workspace.id]).toEqual([]);
    await controller.completeDevicePairing("synthetic pairing invitation");
    expect(complete).toHaveBeenCalledExactlyOnceWith("synthetic pairing invitation");
    expect(controller.snapshot().workspaces).toEqual([workspace]);
    expect(controller.snapshot().memberships[workspace.id]).toEqual(membership);
    controller.dispose();
    issuer.dispose();
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R09
  it("keeps a successfully imported Workspace when the first roster read fails", async () => {
    const complete = vi.fn(async () => ({ workspace, packageError: null }));
    const read = vi.fn(async () => { throw { code: "roster_read_failed", retryable: true }; });
    const controller = new ShellController(fakeBridge({ listWorkspaces: async () => [], completeDevicePairing: complete, currentMembership: read }), () => undefined);
    await controller.load();
    await controller.completeDevicePairing("synthetic pairing invitation");
    expect(controller.snapshot()).toMatchObject({ workspaces: [workspace], activeWorkspaceId: workspace.id, error: "paired_roster_read_failed" });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("restarts a terminated name stream from the last cursor and cancels retries on disposal", async () => {
    vi.useFakeTimers();
    try {
      const cursors: string[] = [];
      const terminals: (() => void)[] = [];
      let listener: ((snapshot: PrincipalsSnapshot) => void) | undefined;
      const controller = new ShellController(fakeBridge({
        subscribePrincipals: async (_id, cursor, next, terminated) => {
          cursors.push(cursor);
          listener = next;
          terminals.push(terminated);
        },
      }), () => undefined);
      await controller.load();
      expect(cursors).toEqual(["0"]);
      listener?.({ workspaceId: workspace.id, cursor: "1", principals: [] });
      terminals[0]?.();
      await vi.advanceTimersByTimeAsync(1000);
      expect(cursors).toEqual(["0", "1"]);
      listener?.({ workspaceId: workspace.id, cursor: "2", principals: [
        { principalId: "d".repeat(64), kind: "person", stewardPrincipalId: null, keys: [installation.identity], name: "Renamed", fingerprint: "aaaa" },
      ] });
      expect(controller.snapshot().principals[workspace.id]?.principals[0]?.name).toBe("Renamed");
      terminals[1]?.();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cursors).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
  it("uses Workspace-specific Unicode names and a distinct profile cursor for live rename", async () => {
    const createdNames: string[] = [];
    const workspaceB = { ...workspace, id: "f".repeat(32), name: "Second" };
    const controller = new ShellController(fakeBridge({
      createWorkspace: async (_workspaceName, personName) => {
        createdNames.push(personName);
        return { workspace: workspaceB, membership: { ...membership, workspaceId: workspaceB.id } };
      },
    }), () => undefined);
    await controller.load();
    await controller.createWorkspace("Second", "👩‍💻");
    expect(createdNames).toEqual(["👩‍💻"]);
    expect(controller.snapshot().principals[workspaceB.id]?.workspaceId).toBe(workspaceB.id);
    expect(controller.snapshot().principals[workspace.id]?.principals.find(({ keys }) => keys.includes(installation.identity))?.name).not.toBe("👩‍💻");
  });

  it("subscribes to changed names, scopes updates and escapes name text", async () => {
    let listener: ((snapshot: PrincipalsSnapshot) => void) | undefined;
    const controller = new ShellController(fakeBridge({
      principalsSnapshot: async (workspaceId) => ({ workspaceId, cursor: "0", principals: [] }),
      subscribePrincipals: async (_workspaceId, _cursor, next) => { listener = next; },
    }), () => undefined);
    await controller.load();
    listener?.({ workspaceId: workspace.id, cursor: "1", principals: [
      { principalId: "c".repeat(64), kind: "person", stewardPrincipalId: null, keys: [membership.members[0]!.identity], fingerprint: "deadbeef", name: "👩‍💻<script>" },
    ] });
    const html = await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(html).toContain("👩‍💻&lt;script&gt;");
    expect(html).not.toContain("<script>");
    const self = { principalId: "d".repeat(64), kind: "person" as const, stewardPrincipalId: null, keys: [installation.identity], fingerprint: "abcdef12", name: 'Alice "<script>' };
    listener?.({ workspaceId: workspace.id, cursor: "2", principals: [self] });
    const renamed = await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id });
    expect(renamed).toContain('value="Alice &quot;&lt;script&gt;"');
    expect(controller.snapshot().principals[workspace.id]?.cursor).toBe("2");
    listener?.({ workspaceId: workspace.id, cursor: "0", principals: [] });
    expect(controller.snapshot().principals[workspace.id]?.cursor).toBe("2");
  });

  it.each(["load", "refresh", "post-add"] as const)("keeps a newer Principal wake roster over a delayed %s result, then accepts a newer read", async (action) => {
    let listener: ((snapshot: PrincipalsSnapshot) => void) | undefined;
    let release: ((value: Membership) => void) | undefined;
    let pending: Promise<Membership> | undefined;
    let reads = 0;
    let current: Membership;
    const epoch2 = { ...membership, epoch: "2" };
    const epoch3 = { ...membership, epoch: "3" };
    const epoch4 = { ...membership, epoch: "4" };
    current = epoch2;
    const controller = new ShellController(fakeBridge({
      currentMembership: async () => {
        reads++;
        return pending ?? current;
      },
      subscribePrincipals: async (_id, _cursor, next) => { listener = next; },
    }), () => undefined);
    await controller.load();
    pending = new Promise<Membership>((resolve) => { release = resolve; });
    const inFlight = action === "load" ? controller.load() : action === "refresh"
      ? controller.refreshMembership(workspace.id) : controller.addAgent(workspace.id, "Helper");
    // Allow the delayed read to start before the wake triggers its own read.
    await vi.waitFor(() => expect(reads).toBe(2));
    pending = undefined;
    current = epoch3;
    listener?.({ workspaceId: workspace.id, cursor: "1", principals: [] });
    await vi.waitFor(() => expect(reads).toBe(3));
    expect(controller.snapshot().memberships[workspace.id]?.epoch).toBe("3");
    release?.(epoch2);
    await inFlight;
    expect(controller.snapshot().memberships[workspace.id]?.epoch).toBe("3");
    current = epoch4;
    await controller.refreshMembership(workspace.id);
    expect(controller.snapshot().memberships[workspace.id]?.epoch).toBe("4");
  });

  it("keeps a live rename when a delayed refresh or load returns an older snapshot", async () => {
    let listener: ((snapshot: PrincipalsSnapshot) => void) | undefined;
    let releaseSnapshot: ((snapshot: PrincipalsSnapshot) => void) | undefined;
    const pending = () => new Promise<PrincipalsSnapshot>((resolve) => { releaseSnapshot = resolve; });
    let nextSnapshot: Promise<PrincipalsSnapshot> | undefined;
    const controller = new ShellController(fakeBridge({
      principalsSnapshot: async (id) => nextSnapshot ?? { ...fixture.principals, workspaceId: id, cursor: "1" } as PrincipalsSnapshot,
      subscribePrincipals: async (_id, _cursor, next) => { listener = next; },
    }), () => undefined);
    await controller.load();
    const newer: PrincipalsSnapshot = { workspaceId: workspace.id, cursor: "2", principals: [
      { principalId: "d".repeat(64), kind: "person", stewardPrincipalId: null, keys: [installation.identity], fingerprint: "deadbeef", name: "Renamed 👩‍💻" },
    ] };
    for (const operation of [() => controller.refreshMembership(workspace.id), () => controller.load()]) {
      nextSnapshot = pending();
      const inFlight = operation();
      await Promise.resolve();
      listener?.(newer);
      releaseSnapshot?.({ workspaceId: workspace.id, cursor: "1", principals: [] });
      await inFlight;
      expect(controller.snapshot().principals[workspace.id]).toEqual(newer);
      expect(await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id }))
        .toContain("Renamed 👩‍💻");
    }
  });

  it.each(["create", "join"] as const)("keeps a successful %s visible when its presentation snapshot fails", async (action) => {
    const failure = fixture.errors.find(({ code }) => code === "timeout") as BridgeError;
    const calls: string[] = [];
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [],
      createWorkspace: async () => { calls.push("create"); return { workspace, membership }; },
      joinWorkspace: async () => { calls.push("join"); return { workspace, membership }; },
      principalsSnapshot: async () => { throw failure; },
    }), () => undefined);
    if (action === "create") await controller.createWorkspace(workspace.name, "Alice");
    else await controller.joinWorkspace(invitation.value, "Alice");
    expect(calls).toEqual([action]);
    expect(controller.snapshot()).toMatchObject({
      workspaces: [workspace], activeWorkspaceId: workspace.id, loading: false, error: null,
      notice: `${action === "create" ? "Created" : "Joined"} ${workspace.name}`,
    });
    expect(controller.snapshot().memberships[workspace.id]).toEqual(membership);
    expect(await rendered(controller.snapshot(), { kind: "workspace-chooser" })).not.toContain('id="retry"');
  });

  it("keeps a successful membership refresh when its optional name snapshot fails", async () => {
    const failure = fixture.errors.find(({ code }) => code === "timeout") as BridgeError;
    const refreshed: Membership = { ...membership, version: "c".repeat(64) };
    const controller = new ShellController(fakeBridge({
      currentMembership: async () => refreshed,
      principalsSnapshot: async () => { throw failure; },
    }), () => undefined);
    await controller.load();
    await controller.refreshMembership(workspace.id);
    expect(controller.snapshot()).toMatchObject({
      loading: false, error: null, notice: "Membership refreshed",
      memberships: { [workspace.id]: refreshed },
    });
    expect(controller.snapshot().principals[workspace.id]).toBeUndefined();
  });

  it("keeps a durable self rename successful when its optional presentation snapshot fails", async () => {
    const failure = fixture.errors.find(({ code }) => code === "timeout") as BridgeError;
    const calls: string[] = [];
    const controller = new ShellController(fakeBridge({
      renameWorkspacePrincipal: async (id, _principal, name) => { calls.push(`${id}:${name}`); },
      principalsSnapshot: async () => { throw failure; },
    }), () => undefined);
    await controller.load();
    await controller.rename(workspace.id, "Alice");
    expect(calls).toEqual([`${workspace.id}:Alice`]);
    expect(controller.snapshot()).toMatchObject({ loading: false, error: null, notice: "Name updated" });
    expect(controller.snapshot().workspaces).toEqual([workspace]);
  });

  it("loads authoritative Workspaces and memberships when one optional name snapshot fails", async () => {
    const workspaceB: Workspace = { ...workspace, id: "f".repeat(32), name: "Second" };
    const membershipB: Membership = { ...membership, workspaceId: workspaceB.id };
    const failure = fixture.errors.find(({ code }) => code === "timeout") as BridgeError;
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [workspace, workspaceB],
      currentMembership: async (id) => id === workspace.id ? membership : membershipB,
      principalsSnapshot: async (id) => {
        if (id === workspaceB.id) throw failure;
        return { ...fixture.principals, workspaceId: id, cursor: "1" } as PrincipalsSnapshot;
      },
    }), () => undefined);
    await controller.load();
    expect(controller.snapshot()).toMatchObject({
      workspaces: [workspace, workspaceB], activeWorkspaceId: workspace.id, loading: false, error: null,
      memberships: { [workspace.id]: membership, [workspaceB.id]: membershipB },
    });
    expect(controller.snapshot().principals[workspace.id]?.cursor).toBe("1");
    expect(controller.snapshot().principals[workspaceB.id]).toBeUndefined();
    // The chooser no longer lists Workspaces; the second Workspace still renders from the loaded model.
    const second = renderShell(await buildShellPresentation(controller.snapshot(), workspaceB.id), { kind: "workspace-settings", workspaceId: workspaceB.id });
    expect(second).toContain(workspaceB.name);
  });

  it("passes the chosen name on join and persists self rename only in the selected Workspace", async () => {
    const calls: string[] = [];
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [],
      joinWorkspace: async (_invitation, name) => { calls.push(`join:${name}`); return { workspace, membership }; },
      renameWorkspacePrincipal: async (id, _principal, name) => { calls.push(`rename:${id}:${name}`); },
    }), () => undefined);
    await controller.load();
    await controller.joinWorkspace(invitation.value, "Alice 👩‍💻");
    await controller.rename(workspace.id, "Alice & Bob");
    expect(calls).toEqual(["join:Alice 👩‍💻", `rename:${workspace.id}:Alice & Bob`]);
  });
  it("updates Workspace controls without replacing the persistent Package pane", async () => {
    const controls = { innerHTML: "" } as HTMLElement;
    const pane = { mountedUi: "mount-1" };
    const renderer = new ShellRenderer(controls, pane);
    await renderer.render(model(), { kind: "workspace-settings", workspaceId: workspace.id });
    await renderer.render(model({ workspaces: [], memberships: {}, activeWorkspaceId: null, notice: "Updated" }));
    expect(renderer.packagePane()).toBe(pane);
    expect(pane.mountedUi).toBe("mount-1");
    expect(controls.innerHTML).toContain("Updated");
    expect(controls.innerHTML).not.toContain("package-pane");
  });

  it("loads the Installation and renders ordered display-safe Member names", async () => {
    const controller = new ShellController(fakeBridge(), () => undefined);
    await controller.load();
    const route: ShellRoute = { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" };
    const html = await rendered(controller.snapshot(), route);
    expect(controller.snapshot().installation).toEqual(installation);
    expect(controller.snapshot().activeWorkspaceId).toBe(workspace.id);
    expect(html).toContain(workspace.name);
    const memberList = html.slice(html.indexOf('<ol class="members">'));
    expect(memberList.indexOf("Remote")).toBeLessThan(memberList.indexOf("Alice"));
  });

  it("renders chooser create, join, loading, and no-Workspace states without a Workspace list", async () => {
    const chooser: ShellRoute = { kind: "workspace-chooser" };
    const normal = await rendered(model(), chooser);
    expect(normal).toContain('id="create-workspace"');
    expect(normal).toContain('id="join-workspace"');
    expect(normal).toContain('<label for="invitation-value">Workspace Invitation</label>');
    expect(normal).toContain('<label for="pairing-invitation">Device pairing invitation</label>');

    const loading = await rendered(model({ workspaces: [], memberships: {}, activeWorkspaceId: null, loading: true }), chooser);
    expect(loading).not.toContain("Loading Workspaces…");
    expect(loading.match(/<button disabled>(Join|Create)<\/button>/g)).toEqual(["<button disabled>Join</button>", "<button disabled>Create</button>"]);

    expect(normal).toContain("Join or create a Workspace");
    expect(normal).not.toContain("Your Workspaces");
    expect(normal).not.toContain("data-choose-workspace");
    expect(normal).not.toMatch(/Choose a Workspace/);

    const empty = await rendered(model({ workspaces: [], memberships: {}, activeWorkspaceId: null }), chooser);
    expect(empty).toContain("Join or create a Workspace");
    expect(empty).not.toContain("Your Workspaces");
    expect(empty.match(/<button >(Join|Create)<\/button>/g)).toEqual(["<button >Join</button>", "<button >Create</button>"]);
  });

  it("renders supported Workspace Invitation and read-only settings screens only", async () => {
    const invitations = await rendered(model(), { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(invitations).toContain('id="copy-invitation"');
    expect(invitations).toContain("Workspace Invitations are sensitive bearer admission material");
    expect(invitations).toContain("Invite a Person");
    expect(invitations).toContain("Add a device");

    const settings = await rendered(model(), { kind: "workspace-settings", workspaceId: workspace.id });
    expect(settings).toMatch(/<h1 id="workspace-page-heading" class="package-page-title">[^<]+<\/h1><p class="package-page-subtitle">\d+ Members?\.<\/p>/);
    expect(settings).not.toContain("Workspace details");
    expect(settings).not.toContain("screen-section");
    expect(settings).toContain("Your name");
    expect(await rendered(model(), { kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" })).toContain("Package Instances");
    expect(settings).not.toMatch(/leave Workspace|revoke|manager administration/i);
  });

  it("creates a Workspace and exposes loading and success feedback", async () => {
    let release: ((value: WorkspaceState) => void) | undefined;
    const pending = new Promise<WorkspaceState>((resolve) => { release = resolve; });
    const updates: boolean[] = [];
    const controller = new ShellController(fakeBridge({ createWorkspace: async () => pending }),
      (nextModel) => updates.push(nextModel.loading));
    const operation = controller.createWorkspace(workspace.name, "Alice");
    expect(controller.snapshot().loading).toBe(true);
    release?.({ workspace, membership });
    await operation;
    expect(updates).toContain(true);
    expect(controller.snapshot().notice).toBe(`Created ${workspace.name}`);
  });

  it("copies an invitation without rendering its bearer value", async () => {
    const copied: string[] = [];
    const controller = new ShellController(fakeBridge(), () => undefined, async (value) => { copied.push(await value); });
    await controller.copyInvitation(workspace.id);
    expect(copied).toEqual([invitation.value]);
    expect(controller.snapshot().notice).toBe("Workspace Invitation copied. Keep it private.");
    expect(await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id }))
      .not.toContain(invitation.value);
  });

  // WebKit rejects a clipboard write that starts after the click's task has ended.
  it("starts the clipboard write during the click, before the invitation exists", async () => {
    let release: ((value: Invitation) => void) | undefined;
    const pending = new Promise<Invitation>((resolve) => { release = resolve; });
    const copied: Promise<string>[] = [];
    const controller = new ShellController(
      fakeBridge({ createWorkspaceInvitation: () => pending }),
      () => undefined,
      async (value) => { copied.push(value); await value; },
    );
    const operation = controller.copyInvitation(workspace.id);
    expect(copied).toHaveLength(1);
    release?.(invitation);
    await operation;
    await expect(copied[0]).resolves.toBe(invitation.value);
    expect(controller.snapshot().notice).toBe("Workspace Invitation copied. Keep it private.");
  });

  it("reports the bridge failure when an invitation cannot be created", async () => {
    const failure: BridgeError = { code: "readiness", retryable: true };
    const controller = new ShellController(
      fakeBridge({ createWorkspaceInvitation: async () => { throw failure; } }),
      () => undefined,
      async (value) => { await value; },
    );
    await controller.copyInvitation(workspace.id);
    expect(controller.snapshot().error).toBe("readiness");
    expect(controller.snapshot().notice).toBeNull();
  });

  it("names the clipboard when the invitation cannot be copied", async () => {
    const controller = new ShellController(fakeBridge(), () => undefined, async () => { throw new Error("denied"); });
    await controller.copyInvitation(workspace.id);
    expect(controller.snapshot().error).toBe("clipboard_write");
    expect(controller.snapshot().notice).toBeNull();
    expect(await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id }))
      .toContain("could not be copied to the clipboard");
  });

  it("hands the clipboard a pending plain-text item synchronously", async () => {
    const written: { "text/plain": Promise<Blob> }[] = [];
    const write = vi.fn(async (items: { "text/plain": Promise<Blob> }[]) => { written.push(...items); });
    vi.stubGlobal("navigator", { clipboard: { write } });
    vi.stubGlobal("ClipboardItem", class { public constructor(items: { "text/plain": Promise<Blob> }) { return items; } });
    try {
      let release: ((value: string) => void) | undefined;
      const operation = writeClipboardTextWhenReady(new Promise<string>((resolve) => { release = resolve; }));
      expect(write).toHaveBeenCalledTimes(1);
      release?.("value");
      await operation;
      const blob = await written[0]?.["text/plain"];
      expect(blob?.type).toBe("text/plain");
      expect(await blob?.text()).toBe("value");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pastes and joins a Workspace", async () => {
    let pasted = "";
    const controller = new ShellController(fakeBridge({
      joinWorkspace: async (value) => { pasted = value; return { workspace, membership }; },
      listWorkspaces: async () => [],
    }), () => undefined);
    await controller.joinWorkspace(invitation.value, "Alice");
    expect(pasted).toBe(invitation.value);
    expect(controller.snapshot().workspaces).toEqual([workspace]);
    expect(controller.snapshot().notice).toBe(`Joined ${workspace.name}`);
  });

  it("refreshes membership and renders success without membership versions", async () => {
    const creatorOnly: Membership = { ...membership, epoch: "1", members: [membership.members[1]!] };
    let currentMembership = creatorOnly;
    const controller = new ShellController(fakeBridge({ currentMembership: async () => currentMembership }), () => undefined);
    await controller.load();
    currentMembership = membership;
    await controller.refreshMembership(workspace.id);

    const html = await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(html).toContain('id="refresh-membership"');
    expect(html).toContain("Membership refreshed");
    expect(controller.snapshot().memberships[workspace.id]?.members).toEqual(membership.members);
    expect(html).not.toContain(membership.version);
    for (const member of membership.members) expect(html).toContain(member.identity.slice(0, 12));
    expect(html).not.toContain("View identity");
    // The result shows in the Members group that started it, not at the top of the page.
    expect(controller.snapshot().feedbackSection).toBe("members");
    const [beforeMembers, fromMembers] = html.split('id="members-heading"');
    expect(beforeMembers).not.toContain("Membership refreshed");
    expect(fromMembers!.split('id="invitations-heading"')[0]).toContain("Membership refreshed");
  });

  it("puts the + beside the Package Instances title, and hides it while the add flow is open", async () => {
    const presentation = await buildShellPresentation(model(), workspace.id);
    const route = { kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" } as const;
    const closed = renderShell(presentation, route, { packageSettings: "<p>packages</p>" });
    expect(closed).toContain('<div class="section-heading"><h2 id="package-instances-heading">Package Instances</h2><button type="button" class="package-add" data-package-install-action="open" aria-label="Add Personal Package" title="Add Personal Package">+</button></div>');
    const open = renderShell(presentation, route, { packageSettings: '<section class="package-install"></section><p>packages</p>', packageInstallOpen: true });
    expect(open).not.toContain('data-package-install-action="open"');
    expect(renderShell(presentation, route)).not.toContain('data-package-install-action="open"');
  });

  it("says hiding a Package keeps it out of the address bar list, which replaced the Package column", async () => {
    const presentation = await buildShellPresentation(model(), workspace.id);
    const html = renderShell(presentation, { kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" }, { packageSettings: "<p>packages</p>" });
    expect(html).toContain("Hide one from Home and the address bar list");
    expect(html).not.toContain("from navigation");
  });

  it("shows each action's result in its own group, and a load failure at the top", async () => {
    const controller = new ShellController(fakeBridge({
      renameWorkspace: async () => { throw { code: "invalid_input", retryable: false }; },
    }), () => undefined);
    await controller.load();
    await controller.renameWorkspace(workspace.id, "Bad");
    const html = await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id });
    const groups = html.split('<section class="package-page-group"');
    expect(groups[0]).not.toContain("status-message");
    expect(groups[1]).toContain('id="workspace-name-heading"');
    expect(groups[1]).toContain("The supplied value is invalid.");
    // Retry reloads the Workspaces, which does not answer a group's refused action.
    expect(html).not.toContain('id="retry"');
    expect(groups.slice(2).join("")).not.toContain("The supplied value is invalid.");

    const top = await rendered(model({ error: "timeout" }), { kind: "workspace-settings", workspaceId: workspace.id });
    expect(top.split('<section class="package-page-group"')[0]).toContain("Workspace onboarding timed out.");
    expect(top).toContain('id="retry"');
  });

  it("makes known peer version mismatches actionable without suggesting legacy pairing", async () => {
    const presentation = await buildShellPresentation(model({ error: "upgrade_required" }), workspace.id);
    expect(presentation.error?.message).toContain("Update all devices in this Workspace");
  });

  it("accepts Package settings content as an explicit renderer input", async () => {
    const presentation = await buildShellPresentation(model(), workspace.id);
    const html = renderShell(
      presentation,
      { kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" },
      { packageSettings: '<p class="package-test-state">Package state</p>' },
    );
    expect(html).toContain('<p class="package-test-state">Package state</p>');
    expect(html).not.toContain("No Package management actions are available on this screen yet.");
  });

  it("shows bridge failure and retry states", async () => {
    const failure = fixture.errors.find(({ code }) => code === "timeout") as BridgeError;
    const controller = new ShellController(fakeBridge({ listWorkspaces: async () => { throw failure; } }), () => undefined);
    await controller.load();
    expect(controller.snapshot()).toMatchObject({ loading: false, error: "timeout" });
    const html = await rendered(controller.snapshot(), { kind: "workspace-chooser" });
    expect(html).toContain('role="alert"');
    expect(html).toContain('id="retry"');
    expect(html).not.toContain("timeout");
  });

  // Verifies: TEAM.SYS.SHELL-R08
  it("hides a Workspace notice after five seconds but keeps an error until it is closed", async () => {
    const scheduled: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
    const timers = {
      setTimeout: (callback: () => void, ms: number) => { const entry = { callback, ms, cleared: false }; scheduled.push(entry); return entry; },
      clearTimeout: (handle: unknown) => { (handle as { cleared: boolean }).cleared = true; },
    };
    const failure = fixture.errors.find(({ code }) => code === "timeout") as BridgeError;
    let fail = false;
    const controller = new ShellController(fakeBridge({
      renameWorkspacePrincipal: async () => { if (fail) throw failure; },
    }), () => undefined, undefined, timers);
    await controller.load();
    await controller.rename(workspace.id, "Don");
    expect(controller.snapshot().notice).toBe("Name updated");
    const live = scheduled.filter(({ cleared }) => !cleared);
    expect(live.map(({ ms }) => ms)).toEqual([5_000]);
    live[0]?.callback();
    expect(controller.snapshot().notice).toBeNull();

    fail = true;
    await controller.rename(workspace.id, "Don");
    expect(controller.snapshot().error).toBe("timeout");
    expect(scheduled.filter(({ cleared }) => !cleared).every(({ callback }) => { callback(); return true; })).toBe(true);
    expect(controller.snapshot().error).toBe("timeout");
    const html = await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id });
    expect(html).toContain('role="alert"');
    expect(html).toContain("data-workspace-error-dismiss");
    expect(html.indexOf("data-workspace-error-dismiss")).toBeGreaterThan(html.indexOf('id="workspace-page-heading"'));
    controller.dismissError();
    expect(controller.snapshot().error).toBeNull();
  });

  it("closes the roster refresh warning without retrying it", async () => {
    let fail = false;
    const controller = new ShellController(fakeBridge({
      addWorkspaceAgent: async () => undefined,
      currentMembership: async () => { if (fail) throw { code: "timeout", retryable: true }; return fixture.membership as Membership; },
    }), () => undefined);
    await controller.load();
    fail = true;
    await controller.addAgent(workspace.id, "Helper");
    expect(await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" })).toContain("data-membership-refresh-dismiss");
    controller.dismissMembershipRefreshWarning();
    expect(controller.snapshot().membershipRefreshUnavailable).toBeNull();
  });

  // Verifies: TEAM.SYS.SHELL-R04
  it("renames the Workspace on this Installation and shows the new name", async () => {
    const calls: string[] = [];
    const controller = new ShellController(fakeBridge({
      renameWorkspace: async (workspaceId, name) => { calls.push(`${workspaceId}:${name}`); return { ...workspace, name }; },
    }), () => undefined);
    await controller.load();
    await controller.renameWorkspace(workspace.id, "Scratch <space>");
    expect(calls).toEqual([`${workspace.id}:Scratch <space>`]);
    expect(controller.snapshot()).toMatchObject({ notice: "Workspace renamed", error: null });
    const html = await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id });
    expect(html).toContain('<h1 id="workspace-page-heading" class="package-page-title">Scratch &lt;space&gt;</h1>');
    expect(html).toContain('id="rename-workspace-name" required maxlength="64" autocomplete="off" value="Scratch &lt;space&gt;"');
    expect(html).toContain("Other Members keep their own name for it.");
  });

  // Verifies: TEAM.SYS.SHELL-R04
  it("offers deletion only to the sole creator and removes the Workspace after it", async () => {
    const sole: Membership = { ...membership, members: membership.members.filter(({ identity }) => identity === fixture.installation.identity) };
    const route = { kind: "workspace-settings", workspaceId: workspace.id } as const;
    expect(await rendered(model(), route)).not.toContain('id="delete-workspace"');
    expect(await rendered(model({ memberships: { [workspace.id]: sole }, workspaces: [{ ...workspace, createdBy: "b".repeat(64) }] }), route)).not.toContain('id="delete-workspace"');
    const offered = await rendered(model({ memberships: { [workspace.id]: sole } }), route);
    expect(offered).toContain('<form id="delete-workspace" data-workspace-name="Design team">');
    expect(offered).toContain('<button type="submit" class="danger" disabled>Delete Workspace</button>');
    expect(offered).toContain("Files in folders mapped by Documents stay on disk.");

    const calls: string[] = [];
    const controller = new ShellController(fakeBridge({
      currentMembership: async () => sole,
      deleteWorkspace: async (id) => { calls.push(id); },
    }), () => undefined);
    await controller.load();
    await controller.deleteWorkspace(workspace.id);
    expect(calls).toEqual([workspace.id]);
    expect(controller.snapshot()).toMatchObject({ workspaces: [], activeWorkspaceId: null, notice: "Deleted Design team", error: null });
    expect(controller.snapshot().memberships).toEqual({});

    const refused = new ShellController(fakeBridge({
      deleteWorkspace: async () => { throw { code: "workspace_has_members", retryable: false }; },
    }), () => undefined);
    await refused.load();
    await refused.deleteWorkspace(workspace.id);
    expect(refused.snapshot()).toMatchObject({ error: "workspace_has_members", workspaces: [workspace] });
    expect(await rendered(refused.snapshot(), route)).toContain("This Workspace has other Members, so it cannot be deleted.");
  });

  it("keeps membership refresh failures observable", async () => {
    const failure = fixture.errors.find(({ code }) => code === "timeout") as BridgeError;
    let shouldFail = false;
    const controller = new ShellController(fakeBridge({
      currentMembership: async () => {
        if (shouldFail) throw failure;
        return membership;
      },
    }), () => undefined);
    await controller.load();
    shouldFail = true;
    await controller.refreshMembership(workspace.id);
    expect(controller.snapshot()).toMatchObject({ loading: false, error: "timeout" });
  });
});

describe("Workspace Person removal", () => {
  const route = { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" } as const;
  const target = membership.members[0]!;
  const rosterAfter = { ...membership, epoch: "3", members: membership.members.slice(1) };
  const destination = { ...workspace, id: "f".repeat(32), name: "Second" };
  const destinationRoster = { ...membership, workspaceId: destination.id };
  const destinationRoute = { ...route, workspaceId: destination.id };

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.SHELL-R08, TEAM.SYS.MEM-R06, TEAM.SYS.MEM-R08
  it.each([
    { result: "success", message: "Person removed" },
    { result: "denial", message: "Only the Workspace creator can remove a Person." },
  ])("shows deferred removal $result only in the originating Workspace", async ({ result, message }) => {
    const write = Promise.withResolvers<void>();
    let originRoster = membership;
    const remove = vi.fn(() => write.promise);
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [workspace, destination],
      currentMembership: async (id) => id === workspace.id ? originRoster : destinationRoster,
      removeWorkspacePerson: remove,
    }), () => undefined);
    await controller.load();
    const removal = controller.removePerson(workspace.id, target.principalId);
    expect(remove).toHaveBeenCalledExactlyOnceWith(workspace.id, target.principalId);
    controller.selectWorkspace(destination.id);
    if (result === "success") {
      originRoster = rosterAfter;
      write.resolve();
    } else {
      write.reject({ code: "member_removal_forbidden", retryable: false } satisfies BridgeError);
    }
    await removal;
    expect(controller.snapshot().activeWorkspaceId).toBe(destination.id);
    expect(controller.snapshot().memberships).toEqual({ [workspace.id]: originRoster, [destination.id]: destinationRoster });
    expect(await rendered(controller.snapshot(), destinationRoute)).not.toContain(message);
    const originPresentation = await buildShellPresentation(controller.snapshot(), workspace.id);
    // A redraw can reuse the previous presentation before the destination presentation is ready.
    expect(renderShell(originPresentation, destinationRoute)).not.toContain(message);
    controller.selectWorkspace(workspace.id);
    expect(await rendered(controller.snapshot(), route)).toContain(message);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.SHELL-R08, TEAM.SYS.MEM-R06
  it.each([
    { code: "uncertain_storage_outcome", roster: rosterAfter, message: "This Person is no longer a Workspace Member" },
    { code: "uncertain_storage_outcome", roster: membership, message: "This Person is still on the current roster." },
    { code: "member_not_removable", roster: rosterAfter, message: "This Person can no longer be removed from the Workspace." },
  ] as const)("scopes $code feedback across a switch during the roster read ($message)", async ({ code, roster, message }) => {
    const read = Promise.withResolvers<Membership>();
    const reading = Promise.withResolvers<void>();
    let removing = false;
    const remove = vi.fn(async () => {
      removing = true;
      throw { code, retryable: false } satisfies BridgeError;
    });
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [workspace, destination],
      currentMembership: async (id) => {
        if (id !== workspace.id) return destinationRoster;
        if (!removing) return membership;
        reading.resolve();
        return read.promise;
      },
      removeWorkspacePerson: remove,
    }), () => undefined);
    await controller.load();
    const removal = controller.removePerson(workspace.id, target.principalId);
    await reading.promise;
    controller.selectWorkspace(destination.id);
    read.resolve(roster);
    await removal;
    expect(controller.snapshot().memberships).toEqual({ [workspace.id]: roster, [destination.id]: destinationRoster });
    expect(await rendered(controller.snapshot(), destinationRoute)).not.toContain(message);
    controller.selectWorkspace(workspace.id);
    expect(await rendered(controller.snapshot(), route)).toContain(message);
    expect(remove).toHaveBeenCalledExactlyOnceWith(workspace.id, target.principalId);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.SHELL-R08, TEAM.SYS.MEM-R06
  it("scopes feedback from a deferred removal recovery read without changing ordinary Members feedback", async () => {
    const recovery = Promise.withResolvers<Membership>();
    const remove = vi.fn(async () => {
      throw { code: "uncertain_storage_outcome", retryable: false } satisfies BridgeError;
    });
    let reads = 0;
    const controller = new ShellController(fakeBridge({
      listWorkspaces: async () => [workspace, destination],
      currentMembership: async (id) => {
        if (id !== workspace.id) return destinationRoster;
        reads++;
        if (reads === 1) return membership;
        if (reads === 2) throw { code: "timeout", retryable: true } satisfies BridgeError;
        return recovery.promise;
      },
      removeWorkspacePerson: remove,
    }), () => undefined);
    await controller.load();
    await controller.removePerson(workspace.id, target.principalId);
    const originPresentation = await buildShellPresentation(controller.snapshot(), workspace.id);
    expect(renderShell(originPresentation, route)).toContain('id="retry-member-removal-refresh"');
    expect(renderShell(originPresentation, destinationRoute)).not.toContain('id="retry-member-removal-refresh"');
    const retry = controller.refreshMembership(workspace.id);
    expect(reads).toBe(3);
    controller.selectWorkspace(destination.id);
    recovery.reject({ code: "timeout", retryable: true } satisfies BridgeError);
    await retry;
    expect(await rendered(controller.snapshot(), destinationRoute)).not.toContain("role=\"alert\"");
    expect(await rendered(controller.snapshot(), destinationRoute)).not.toContain('id="retry-member-removal-refresh"');
    controller.selectWorkspace(workspace.id);
    expect(await rendered(controller.snapshot(), route)).toContain("role=\"alert\"");
    expect(remove).toHaveBeenCalledExactlyOnceWith(workspace.id, target.principalId);

    await controller.addAgent(destination.id, "Helper");
    expect(await rendered(controller.snapshot(), destinationRoute)).toContain("Agent added");
    expect(await rendered(controller.snapshot(), route)).toContain("Agent added");
    await controller.refreshMembership(destination.id);
    expect(await rendered(controller.snapshot(), route)).toContain("Membership refreshed");
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08
  it("shows the Person control only for other current non-manager Persons and only to the creator", async () => {
    const agent = { ...target, identity: "3".repeat(64), principalId: "e".repeat(64), kind: "agent" as const };
    const roster = { ...membership, members: [...membership.members, agent] };
    const html = (change: Partial<ShellModel> = {}, current: Membership = roster) =>
      rendered(model({ memberships: { [workspace.id]: current }, ...change }), route);
    const creator = await html();
    expect(creator.match(/data-remove-member=/g)).toHaveLength(1);
    expect(creator).toContain('data-remove-member="0"');
    expect(creator).toContain('data-remove-agent="2"');
    expect(creator).toContain("Original device");
    expect(await html({ installation: { ...installation, identity: target.identity } })).not.toContain("data-remove-member=");
    expect(await html({ workspaces: [{ ...workspace, createdBy: target.identity }] })).not.toContain("data-remove-member=");
    expect(await html({}, { ...roster, members: [target, agent] })).not.toContain("data-remove-member=");
    expect(await html({}, { ...roster, workspaceId: "f".repeat(32) })).not.toContain("data-remove-member=");
    for (const role of ["manager", "member"] as const) {
      const members = [{ ...target, role: "manager" as const }, { ...membership.members[1]!, role }, agent];
      expect(await html({}, { ...roster, members })).not.toContain("data-remove-member=");
    }
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R06
  it("acknowledges the commit, updates the roster, and does not repeat the removal", async () => {
    let roster = membership;
    const remove = vi.fn(async () => { roster = rosterAfter; });
    const controller = new ShellController(fakeBridge({
      currentMembership: async () => roster,
      removeWorkspacePerson: remove,
    }), () => undefined);
    await controller.load();
    await controller.removePerson(workspace.id, target.principalId);
    expect(controller.snapshot()).toMatchObject({ error: null, notice: "Person removed", feedbackSection: "members" });
    expect(controller.snapshot().memberships[workspace.id]).toEqual(rosterAfter);
    expect(await rendered(controller.snapshot(), route)).not.toContain("data-remove-member=");
    await controller.removePerson(workspace.id, target.principalId);
    expect(remove).toHaveBeenCalledExactlyOnceWith(workspace.id, target.principalId);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R06
  it.each(["committed", "uncertain"] as const)("reconciles the %s result before allowing another mutation", async (outcome) => {
    let roster = membership;
    let cannotRead = false;
    const other = { ...target, identity: "4".repeat(64), principalId: "f".repeat(64) };
    const remove = vi.fn(async () => {
      roster = { ...rosterAfter, members: [...rosterAfter.members, other] };
      if (outcome === "uncertain") throw { code: "uncertain_storage_outcome", retryable: false } satisfies BridgeError;
    });
    const controller = new ShellController(fakeBridge({
      currentMembership: async () => {
        if (cannotRead) throw { code: "timeout", retryable: true } satisfies BridgeError;
        return roster;
      },
      removeWorkspacePerson: remove,
    }), () => undefined);
    roster = { ...membership, members: [...membership.members, other] };
    await controller.load();
    cannotRead = true;
    await controller.removePerson(workspace.id, target.principalId);
    if (outcome === "committed") expect(controller.snapshot()).toMatchObject({ error: null, notice: "Person removed" });
    const beforeRefresh = await rendered(controller.snapshot(), route);
    expect(beforeRefresh).toContain(outcome === "committed" ? "Removal saved, but" : "Cloudless could not confirm the removal");
    expect(beforeRefresh).toContain('id="retry-member-removal-refresh"');
    expect(beforeRefresh).not.toContain("data-remove-member=");
    controller.dismissError();
    await controller.removePerson(workspace.id, other.principalId);
    expect(remove).toHaveBeenCalledExactlyOnceWith(workspace.id, target.principalId);

    cannotRead = false;
    await controller.refreshMembership(workspace.id);
    const afterRefresh = await rendered(controller.snapshot(), route);
    expect(afterRefresh).not.toContain('id="retry-member-removal-refresh"');
    expect(afterRefresh.match(/data-remove-member=/g)).toHaveLength(1);
    expect(controller.snapshot().memberships[workspace.id]?.members).not.toContainEqual(target);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R06
  it("does not offer to repeat a committed removal if a roster read still lists the Person", async () => {
    const remove = vi.fn(async () => undefined);
    const controller = new ShellController(fakeBridge({ removeWorkspacePerson: remove }), () => undefined);
    await controller.load();
    await controller.removePerson(workspace.id, target.principalId);
    const html = await rendered(controller.snapshot(), route);
    expect(html).toContain("Removal saved, but the roster could not confirm it");
    expect(html).not.toContain("data-remove-member=");
    await controller.refreshMembership(workspace.id);
    await controller.removePerson(workspace.id, target.principalId);
    expect(remove).toHaveBeenCalledExactlyOnceWith(workspace.id, target.principalId);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R06
  it("reports uncertainty without automatic retry when the fresh roster still lists the Person", async () => {
    const remove = vi.fn(async () => { throw { code: "uncertain_storage_outcome", retryable: false } satisfies BridgeError; });
    const controller = new ShellController(fakeBridge({ removeWorkspacePerson: remove }), () => undefined);
    await controller.load();
    await controller.removePerson(workspace.id, target.principalId);
    const html = await rendered(controller.snapshot(), route);
    expect(html).toContain("This Person is still on the current roster.");
    expect(html).toContain("data-remove-member=");
    expect(remove).toHaveBeenCalledExactlyOnceWith(workspace.id, target.principalId);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08
  it.each(["member_removal_forbidden", "member_not_removable"] as const)("shows the typed %s refusal without recording a success", async (code) => {
    const controller = new ShellController(fakeBridge({
      removeWorkspacePerson: async () => { throw { code, retryable: false }; },
    }), () => undefined);
    await controller.load();
    await controller.removePerson(workspace.id, target.principalId);
    expect(controller.snapshot()).toMatchObject({ error: code, notice: null, feedbackSection: "members" });
    const html = await rendered(controller.snapshot(), route);
    expect(html).toContain(code === "member_removal_forbidden" ? "Only the Workspace creator" : "This Person can no longer be removed");
    expect(html).not.toContain('id="retry"');
  });
});

describe("shared bridge fixture", () => {
  it("contains every stable public error and typed success shape", () => {
    expect(fixture.errors.map(({ code }) => code)).toEqual([
      "invalid_input", "authentication", "expired", "already_used", "readiness", "timeout",
      "overload", "invalid_bootstrap", "local_conflict", "admission_no_longer_current",
      "uncertain_storage_outcome", "shutdown", "not_steward", "principal_not_bound",
      "not_workspace_creator", "workspace_has_members", "workspace_deletion_failed",
      "member_removal_forbidden", "member_not_removable", "member_removal_failed",
      "upgrade_required", "pairing_pending", "pairing_declined", "device_removal_forbidden", "device_not_removable", "device_removal_failed", "roster_read_failed",
    ]);
    expect(fixture.workspace.id).toMatch(/^[0-9a-f]{32}$/);
    expect(fixture.membership.version).toMatch(/^[0-9a-f]{64}$/);
    expect(fixture.agentMutationResponses).toEqual({ addWorkspaceAgent: null, removeWorkspaceAgent: null });
    expect(fixture.memberMutationResponses).toEqual({ removeWorkspacePerson: null, removeWorkspaceDevice: null });
  });
});

describe("Workspace Agent settings", () => {
  const agentId = "e".repeat(64);
  const agentKey = "f".repeat(64);
  const agentMember = { identity: agentKey, role: "member" as const, principalId: agentId, kind: "agent" as const, stewardPrincipalId: "c".repeat(64) };
  const agentProfile = { principalId: agentId, kind: "agent" as const, stewardPrincipalId: "c".repeat(64), keys: [agentKey], name: "Helper <script>", fingerprint: agentKey.slice(0, 12) };

  it.each(["add", "remove"] as const)("reports committed %s success and a distinct refresh action when roster read fails", async (action) => {
    const calls: string[] = [];
    let fail = false;
    const controller = new ShellController(fakeBridge({
      addWorkspaceAgent: async () => { calls.push("add"); },
      removeWorkspaceAgent: async () => { calls.push("remove"); },
      currentMembership: async () => { calls.push("roster"); if (fail) throw { code: "timeout", retryable: true }; return membership; },
    }), () => undefined);
    await controller.load();
    fail = true;
    if (action === "add") await controller.addAgent(workspace.id, "Helper");
    else await controller.removeAgent(workspace.id, agentId);
    expect(controller.snapshot()).toMatchObject({ error: null, notice: action === "add" ? "Agent added" : "Agent removed", membershipRefreshUnavailable: workspace.id });
    expect(await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" })).toContain('id="retry-membership-refresh"');
    fail = false;
    await controller.refreshMembership(workspace.id);
    expect(controller.snapshot().membershipRefreshUnavailable).toBeNull();
    expect(calls.filter((call) => call === action)).toHaveLength(1);
  });

  it("adds by name and removes by opaque Agent ID, updating the roster even without optional profile reads", async () => {
    const calls: string[] = [];
    let roster: Membership = membership;
    const controller = new ShellController(fakeBridge({
      addWorkspaceAgent: async (id, name) => { calls.push(`add:${id}:${name}`); roster = { ...membership, members: [...membership.members, agentMember] }; },
      removeWorkspaceAgent: async (id, agent) => { calls.push(`remove:${id}:${agent}`); roster = membership; },
      currentMembership: async () => roster,
      principalsSnapshot: async () => { throw { code: "timeout", retryable: true }; },
    }), () => undefined);
    await controller.load();
    await controller.addAgent(workspace.id, "Helper");
    expect(controller.snapshot()).toMatchObject({ notice: "Agent added", error: null });
    expect(controller.snapshot().memberships[workspace.id]?.members).toContainEqual(agentMember);
    await controller.removeAgent(workspace.id, agentId);
    expect(controller.snapshot()).toMatchObject({ notice: "Agent removed", error: null });
    expect(controller.snapshot().memberships[workspace.id]?.members).toEqual(membership.members);
    expect(calls).toEqual([`add:${workspace.id}:Helper`, `remove:${workspace.id}:${agentId}`]);
  });

  it("renders Manager removal but not rename for a remote steward, and no identity", async () => {
    const source = model({
      memberships: { [workspace.id]: { ...membership, members: [...membership.members, agentMember] } },
      principals: { [workspace.id]: { ...fixture.principals, principals: [...fixture.principals.principals, agentProfile] } as PrincipalsSnapshot },
    });
    const html = await rendered(source, { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(html).toContain('id="add-agent"');
    expect(html).toContain('Agent · stewarded by Remote');
    expect(html).toContain('class="icon-button member-remove" data-remove-agent="2" aria-label="Remove agent Helper &lt;script&gt;"');
    expect(html).not.toContain('data-edit-agent="2"');
    expect(html).not.toContain('data-rename-agent="2"');
    expect(html).toContain('Helper &lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain(agentKey.slice(0, 12));
    expect(html).not.toContain("View identity");
    expect(html).not.toContain(">Remove agent<");
    expect(html).not.toMatch(/revoke|manager administration/i);
  });

  it("does not show Agent controls to an unrelated member", async () => {
    const source = model({
      installation: { identity: "9".repeat(64), displayName: "Other" },
      memberships: { [workspace.id]: { ...membership, members: [...membership.members, { ...membership.members[0]!, identity: "9".repeat(64), principalId: "8".repeat(64) }, agentMember] } },
      principals: { [workspace.id]: { ...fixture.principals, principals: [...fixture.principals.principals, agentProfile] } as PrincipalsSnapshot },
    });
    const html = await rendered(source, { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(html).not.toContain('data-remove-agent="2"');
    expect(html).not.toContain('data-rename-agent="2"');
  });
});

describe("remote Agent roster updates", () => {
  it("refreshes membership on a Principal wake and ignores an older in-flight roster", async () => {
    let listener: ((snapshot: PrincipalsSnapshot) => void) | undefined;
    let nextMembership = membership;
    const agent = { identity: "f".repeat(64), role: "member" as const, principalId: "e".repeat(64), kind: "agent" as const, stewardPrincipalId: "c".repeat(64) };
    const controller = new ShellController(fakeBridge({
      currentMembership: async () => nextMembership,
      subscribePrincipals: async (_id, _cursor, next) => { listener = next; },
    }), () => undefined);
    await controller.load();
    nextMembership = { ...membership, epoch: "3", members: [...membership.members, agent] };
    listener?.({ ...fixture.principals, cursor: "2" } as PrincipalsSnapshot);
    await vi.waitFor(() => expect(controller.snapshot().memberships[workspace.id]?.members).toContainEqual(agent));
    nextMembership = membership;
    listener?.({ ...fixture.principals, cursor: "3" } as PrincipalsSnapshot);
    await Promise.resolve();
    expect(controller.snapshot().memberships[workspace.id]?.epoch).toBe("3");
    controller.dispose();
  });
});

describe("Agent rename authorization feedback", () => {
  it("shows rename and removal to the Agent's steward, but reports a refused rename without leaking identifiers", async () => {
    const agentId = "e".repeat(64);
    const agentKey = "f".repeat(64);
    const agent = { identity: agentKey, role: "member" as const, principalId: agentId, kind: "agent" as const, stewardPrincipalId: "d".repeat(64), localAgentCustody: true };
    const agentProfile = { principalId: agentId, kind: "agent" as const, stewardPrincipalId: "d".repeat(64), keys: [agentKey], name: "Helper", fingerprint: agentKey.slice(0, 12) };
    const source = model({
      memberships: { [workspace.id]: { ...membership, members: [...membership.members, agent] } },
      principals: { [workspace.id]: { ...fixture.principals, principals: [...fixture.principals.principals, agentProfile] } as PrincipalsSnapshot },
    });
    const html = await rendered(source, { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    // The name itself is the rename control; there is no separate field or Save button until it is selected.
    expect(html).toContain('class="member-name-edit" data-edit-agent="2" aria-label="Rename agent Helper"');
    expect(html).not.toContain('data-rename-agent="2"');
    expect(html).not.toContain("Save agent name");
    expect(html).toContain('data-remove-agent="2"');
    const presentation = await buildShellPresentation(source, workspace.id);
    const editing = renderShell(presentation, { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" }, { editingAgentId: agentId });
    expect(editing).toContain('<form class="member-name-form" data-rename-agent="2"><input class="member-name-input" required maxlength="256" autocomplete="off" spellcheck="false" aria-label="Agent name" value="Helper"></form>');
    expect(editing).not.toContain('data-edit-agent="2"');

    const controller = new ShellController(fakeBridge({
      renameWorkspacePrincipal: async () => { throw { code: "not_steward", retryable: false }; },
    }), () => undefined);
    await controller.load();
    await controller.renameAgent(workspace.id, agentId, "New helper");
    const failure = await rendered(controller.snapshot(), { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(failure).toContain("Only the steward can rename this Agent");
    expect(failure).not.toContain(agentId);
  });
});

describe("Shell pages (ADR 0055)", () => {
  const settings = (tab?: "members" | "packages"): ShellRoute => tab
    ? { kind: "workspace-settings", workspaceId: workspace.id, tab }
    : { kind: "workspace-settings", workspaceId: workspace.id };
  const sole: Membership = { ...membership, members: membership.members.filter(({ identity }) => identity === installation.identity) };
  const groupIds = (html: string): string[] => [...html.matchAll(/<section class="package-page-group[^"]*" aria-labelledby="([^"]+)-heading"/g)].map((match) => match[1]!);

  it("renders Home with the Package launcher grid, Personal tagged, and Recent", async () => {
    const presentation = await buildShellPresentation(model(), workspace.id);
    const html = renderShell(presentation, { kind: "home", workspaceId: workspace.id }, {
      home: {
        packages: [
          { id: "1", name: "Zeta <Notes>", tier: "personal", availability: "Available" },
          { id: "0", name: "Backlog", tier: "team", availability: "Needs recovery" },
        ],
        recent: [
          { address: "cloudless://com.example.one.team/widgets/one", label: "Widget one", packageName: "One", tier: "team" },
          { address: "cloudless://shell/settings/members", label: "Members", packageName: null, tier: null },
        ],
      },
    });
    expect(html).toContain('<h1 id="home-heading" class="package-page-title">Home</h1>');
    expect(html).toContain(`<p class="package-page-kind">${workspace.name}</p>`);
    // One alphabetical grid; only Personal Packages carry a tag.
    const tiles = [...html.matchAll(/data-home-package="(\d+)"/g)].map((match) => match[1]);
    expect(tiles).toEqual(["0", "1"]);
    expect(html.match(/tier-tag--personal/g)).toHaveLength(1);
    expect(html).not.toContain("tier-tag--team");
    expect(html).toContain('aria-label="Open Zeta &lt;Notes&gt;, Personal Package"');
    expect(html).toContain("Needs recovery");
    expect(html).not.toContain("<Notes>");
    // Recent, newest first, labelled like the launcher and showing each address.
    expect(html).toContain('data-home-recent="0"');
    expect(html).toContain("One › Widget one");
    expect(html).toContain("cloudless://shell/settings/members");
    expect(html.indexOf('id="home-packages-heading"')).toBeLessThan(html.indexOf('id="home-recent-heading"'));
  });

  it("explains an empty or loading launcher and an empty Recent", async () => {
    const presentation = await buildShellPresentation(model(), workspace.id);
    const route = { kind: "home", workspaceId: workspace.id } as const;
    expect(renderShell(presentation, route)).toContain("Package information is loading.");
    const empty = renderShell(presentation, route, { home: { packages: [], recent: [] } });
    expect(empty).toContain('data-home-settings="packages"');
    expect(empty).toContain("Pages and resources you open in this Workspace appear here.");
    expect(empty).not.toContain("home-launcher");
  });

  it("keeps Home's Workspace error with Retry, and its notice, at the top", async () => {
    const failed = await rendered(model({ error: "timeout" }), { kind: "home", workspaceId: workspace.id });
    expect(failed.indexOf("Workspace onboarding timed out.")).toBeLessThan(failed.indexOf('id="home-heading"'));
    expect(failed).toContain('id="retry"');
    const notice = await rendered(model({ notice: "Joined Design team" }), { kind: "home", workspaceId: workspace.id });
    expect(notice.indexOf("Joined Design team")).toBeLessThan(notice.indexOf('id="home-heading"'));
  });

  it("splits Workspace settings into General, Members and Packages tabs, each group in its tab", async () => {
    const source = model({ memberships: { [workspace.id]: sole } });
    const presentation = await buildShellPresentation(source, workspace.id);
    const general = renderShell(presentation, settings(), { packageSettings: "<p>packages</p>" });
    const members = renderShell(presentation, settings("members"), { packageSettings: "<p>packages</p>" });
    const packageTab = renderShell(presentation, settings("packages"), { packageSettings: "<p>packages</p>" });
    expect(groupIds(general)).toEqual(["workspace-name", "your-name", "delete-workspace"]);
    expect(groupIds(members)).toEqual(["members", "invitations", "pairing"]);
    expect(groupIds(packageTab)).toEqual(["package-instances"]);
    expect(members).toContain('id="add-agent"');
    expect(general).not.toContain("<p>packages</p>");
    expect(packageTab).toContain("<p>packages</p>");
    for (const [html, selected] of [[general, "general"], [members, "members"], [packageTab, "packages"]] as const) {
      expect(html).toContain('role="tablist" aria-label="Workspace settings sections"');
      const tabs = [...html.matchAll(/role="tab" id="workspace-settings-tab-(\w+)" aria-controls="workspace-settings-panel" aria-selected="(true|false)" tabindex="(0|-1)"/g)];
      expect(tabs.map((tab) => tab[1])).toEqual(["general", "members", "packages"]);
      expect(tabs.filter((tab) => tab[2] === "true").map((tab) => tab[1])).toEqual([selected]);
      expect(tabs.filter((tab) => tab[3] === "0").map((tab) => tab[1])).toEqual([selected]);
      expect(html).toContain(`role="tabpanel" aria-labelledby="workspace-settings-tab-${selected}"`);
    }
  });

  // Verifies: TEAM.SYS.SHELL-R08
  it("keeps each result in its group: on another tab it waits there, and a load failure shows on every tab", async () => {
    const controller = new ShellController(fakeBridge({
      renameWorkspace: async () => { throw { code: "invalid_input", retryable: false }; },
    }), () => undefined);
    await controller.load();
    await controller.renameWorkspace(workspace.id, "Bad");
    const general = await rendered(controller.snapshot(), settings());
    expect(general.split('id="workspace-name-heading"')[1]!.split('id="your-name-heading"')[0]).toContain("The supplied value is invalid.");
    for (const tab of ["members", "packages"] as const) {
      expect(await rendered(controller.snapshot(), settings(tab))).not.toContain("The supplied value is invalid.");
    }

    await controller.refreshMembership(workspace.id);
    const members = await rendered(controller.snapshot(), settings("members"));
    expect(members.split('id="members-heading"')[1]!.split('id="invitations-heading"')[0]).toContain("Membership refreshed");
    expect(await rendered(controller.snapshot(), settings())).not.toContain("Membership refreshed");

    for (const tab of [undefined, "members", "packages"] as const) {
      const html = await rendered(model({ error: "timeout" }), settings(tab));
      const panel = html.split('role="tabpanel"')[1]!;
      expect(panel.split('<section class="package-page-group"')[0]).toContain("Workspace onboarding timed out.");
    }
  });

  it("shows the roster refresh warning in the Members group only", async () => {
    const source = model({ membershipRefreshUnavailable: workspace.id });
    expect(await rendered(source, settings("members"))).toContain('id="retry-membership-refresh"');
    expect(await rendered(source, settings())).not.toContain('id="retry-membership-refresh"');
    expect(await rendered(source, settings("packages"))).not.toContain('id="retry-membership-refresh"');
  });
});

// Verifies: TEAM.SYS.SHELL-R08
describe("Workspace chooser layout (Phase 14)", () => {
  const chooser: ShellRoute = { kind: "workspace-chooser" };
  const groupIds = (html: string): string[] => [...html.matchAll(/<section class="package-page-group[^"]*" aria-labelledby="([^"]+)-heading"/g)].map((match) => match[1]!);
  const group = (html: string, id: string): string => {
    const start = html.indexOf(`<section class="package-page-group" aria-labelledby="${id}-heading"`);
    expect(start).toBeGreaterThanOrEqual(0);
    return html.slice(start, html.indexOf("</section>", start));
  };

  it("uses the settings page header and two-column groups, with no boxed regions", async () => {
    const html = await rendered(model(), chooser);
    expect(html).toMatch(/^<section class="shell-screen workspace-page workspace-chooser" aria-labelledby="chooser-heading"><header class="package-page-header workspace-page-header"><p class="package-page-kind">Workspaces<\/p><h1 id="chooser-heading" class="package-page-title">Join or create a Workspace<\/h1><p class="package-page-subtitle">Join a Workspace with a Workspace Invitation, or create a new one\.<\/p><\/header>/);
    expect(html).toContain('<div class="workspace-settings-panel workspace-chooser-panel">');
    for (const old of ["screen-section", "screen-heading", "eyebrow", "workspace-list"]) expect(html).not.toContain(old);
    expect(groupIds(html)).toEqual(["join-workspace", "create-workspace", "pair-device"]);
    expect(html).toContain('<div class="package-page-group-intro"><h2 id="join-workspace-heading">Join a Workspace</h2></div><div class="package-page-group-body">');
    expect(html).toContain('<div class="package-page-group-intro"><h2 id="create-workspace-heading">Create a Workspace</h2></div><div class="package-page-group-body">');
  });

  it("puts Join before Create, each with its unchanged fields and action", async () => {
    const html = await rendered(model(), chooser);
    expect(html.indexOf('id="join-workspace"')).toBeLessThan(html.indexOf('id="create-workspace"'));
    const join = group(html, "join-workspace");
    expect(join).toContain('<form id="join-workspace"><label for="invitation-value">Workspace Invitation</label>');
    expect(join).toContain('<textarea id="invitation-value" data-sensitive required maxlength="8192" autocapitalize="off" autocorrect="off" spellcheck="false" writingsuggestions="false"></textarea><label for="join-person-name">Your name in this Workspace</label><input id="join-person-name" required maxlength="256" autocomplete="name"><button >Join</button></form>');
    const create = group(html, "create-workspace");
    expect(create).toContain('<form id="create-workspace"><label for="workspace-name">Workspace name</label>');
    expect(create).toContain('<input id="workspace-name" required maxlength="64" autocapitalize="off" autocorrect="off" spellcheck="false" writingsuggestions="false"><label for="create-person-name">Your name in this Workspace</label><input id="create-person-name" required maxlength="256" autocomplete="name"><button >Create</button></form>');
  });

  it("keeps each result in its own group, and other results at the top of the panel", async () => {
    const joinFailed = await rendered(model({ error: "invalid_input", feedbackSection: "join" }), chooser);
    expect(group(joinFailed, "join-workspace")).toContain("The supplied value is invalid.");
    expect(group(joinFailed, "create-workspace")).not.toContain("The supplied value is invalid.");
    const createFailed = await rendered(model({ error: "invalid_input", feedbackSection: "create" }), chooser);
    expect(group(createFailed, "create-workspace")).toContain("The supplied value is invalid.");
    expect(group(createFailed, "join-workspace")).not.toContain("The supplied value is invalid.");
    const loadFailed = await rendered(model({ error: "timeout" }), chooser);
    const panel = loadFailed.split('<div class="workspace-settings-panel workspace-chooser-panel">')[1]!;
    expect(panel.split('<section class="package-page-group"')[0]).toContain("Workspace onboarding timed out.");
    expect(panel.split('<section class="package-page-group"')[0]).toContain('id="retry"');
  });
});
