// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../contracts/fixtures/bridge-contract.json";
import { ADDRESS_ICONS } from "./address-bar";
import { ApplicationUpdateController, BrowserApplicationUpdateView } from "./application-update";
import type { ApplicationUpdateBridge, ApplicationUpdateSnapshot } from "./application-update-contracts";
import { bridge, type CloudlessBridge } from "./bridge";
import type { Installation, Invitation, Membership, PrincipalsSnapshot, Workspace, WorkspaceState } from "./contracts";
import type { PackageHostSnapshot, PackageInstanceKey, PackageManagementBridge } from "./package-contracts";
import type { PackageLifecycleResult } from "./package-shell";
import { createInstallationPackageVisibility, type InstallationPackageVisibility } from "./package-visibility";
import { Shell, type ShellFrame, type ShellRoute } from "./shell";
import { STATUS_MESSAGE_HIDE_MS, type StatusMessageTimers } from "./status-message";
import type { ThemePreference } from "./theme";
import { ShellController, type ShellModel } from "./view";

const installation = fixture.installation as Installation;
const workspace = fixture.workspace as Workspace;
const membership = fixture.membership as Membership;
const otherWorkspace: Workspace = { ...workspace, id: "ffeeddccbbaa99887766554433221100", name: "Other" };
const packageKey: PackageInstanceKey = { packageIdentity: "com.example.one", workspaceId: workspace.id };
const privatePackageKey: PackageInstanceKey = { packageIdentity: "com.example.private", workspaceId: workspace.id };
const packages: PackageHostSnapshot = {
  revision: 739217,
  state: "running",
  packages: [
    {
      identity: packageKey.packageIdentity,
      version: "1.0.0-secret-version",
      displayName: "One",
      source: "bundled",
      trust: "application_bundled",
      uiContractDigest: "secret-contract-digest",
    },
    {
      identity: privatePackageKey.packageIdentity,
      version: "2.0.0-secret-version",
      displayName: "Private One",
      source: "local",
      trust: "trusted_native_code_v1",
      uiContractDigest: "private-secret-contract-digest",
    },
  ],
  instances: [
    { key: packageKey, lifecycle: "active", processGeneration: 414, mountState: "mounted" },
    { key: privatePackageKey, lifecycle: "failed", processGeneration: 415, mountState: "failed" },
    { key: { ...packageKey, workspaceId: otherWorkspace.id }, lifecycle: "suspended", processGeneration: 3, mountState: null },
  ],
  diagnostics: [{
    version: 1,
    namespace: "cloudless.package-host",
    code: "secret-diagnostic-code",
    stage: "secret-diagnostic-stage",
    affectedPackage: packageKey.packageIdentity,
    affectedInstance: packageKey,
    retryable: true,
    recovery: "secret-diagnostic-recovery",
    diagnosticId: "secret-diagnostic-id",
    packageError: null,
  }],
  registrations: [],
};

class Region {
  public innerHTML = "";
  public hidden = false;
  public readonly attributes = new Map<string, string>();

  public setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  public removeAttribute(name: string): void { this.attributes.delete(name); }
}

class TestControl {
  public readonly dataset: Record<string, string> = {};
  private listener: EventListener | null = null;

  public addEventListener(_type: string, listener: EventListener): void {
    this.listener = listener;
  }

  public click(): void {
    this.listener?.({ preventDefault: () => undefined } as unknown as Event);
  }

  /** Delivers a key press to a keydown listener. */
  public press(key: string): void {
    this.listener?.({ key, preventDefault: () => undefined } as unknown as Event);
  }
}

/** A field with a listener per event type, for controls that handle several events. */
class TestField {
  public readonly dataset: Record<string, string> = {};
  private readonly listeners = new Map<string, EventListener>();
  public constructor(public value = "") {}

  public addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener);
  }

  public fire(type: string, event: Partial<KeyboardEvent> = {}): void {
    this.listeners.get(type)?.({ preventDefault: () => undefined, ...event } as unknown as Event);
  }
}

/** A clock the test advances by hand, so message timing needs no waiting. */
function manualTimers(): StatusMessageTimers & { advance(ms: number): void } {
  let now = 0;
  let nextHandle = 1;
  const scheduled = new Map<number, Readonly<{ at: number; callback: () => void }>>();
  return {
    setTimeout: (callback, ms) => {
      const handle = nextHandle++;
      scheduled.set(handle, { at: now + ms, callback });
      return handle;
    },
    clearTimeout: (handle) => { scheduled.delete(handle as number); },
    advance: (ms) => {
      now += ms;
      for (const [handle, timer] of [...scheduled]) {
        if (timer.at > now) continue;
        scheduled.delete(handle);
        timer.callback();
      }
    },
  };
}

class SettingsRegion extends Region {
  public readonly recover = new TestControl();
  public readonly dispose = new TestControl();
  public readonly invalidRecover = new TestControl();
  public readonly invalidDispose = new TestControl();
  public readonly suspend = new TestControl();
  public readonly retryLifecycle = new TestControl();
  public readonly retrySnapshot = new TestControl();
  public readonly addAgent = new TestControl();
  public readonly removeAgent = new TestControl();
  public readonly editAgent = new TestControl();
  public readonly renameAgent = new TestControl();
  public readonly agentName = { value: "Helper" };
  public readonly renamedAgentName = new TestField("Helper renamed");

  public querySelector(selector: string): TestControl | null {
    if (selector === "#add-agent") return this.addAgent;
    if (selector === "#agent-name") return this.agentName as unknown as TestControl;
    if (selector === "[data-package-snapshot-retry]" && this.innerHTML.includes("data-package-snapshot-retry")) {
      return this.retrySnapshot;
    }
    return null;
  }

  public querySelectorAll(selector: string): readonly TestControl[] {
    if (selector === "[data-remove-agent]") {
      this.removeAgent.dataset.removeAgent = "2";
      return this.innerHTML.includes('data-remove-agent="2"') ? [this.removeAgent] : [];
    }
    if (selector === "[data-edit-agent]") {
      this.editAgent.dataset.editAgent = "2";
      return this.innerHTML.includes('data-edit-agent="2"') ? [this.editAgent] : [];
    }
    if (selector === "[data-rename-agent]") {
      this.renameAgent.dataset.renameAgent = "2";
      (this.renameAgent as TestControl & { querySelector: () => unknown }).querySelector = () => this.renamedAgentName;
      return this.innerHTML.includes('data-rename-agent="2"') ? [this.renameAgent] : [];
    }
    if (selector === "[data-package-failure-action]") {
      this.retryLifecycle.dataset.packageFailureAction = "recover";
      this.retryLifecycle.dataset.packageActionIndex = "1";
      return this.innerHTML.includes("data-package-failure-action") ? [this.retryLifecycle] : [];
    }
    if (selector !== "[data-package-action]") return [];
    this.recover.dataset.packageAction = "recover";
    this.recover.dataset.packageActionIndex = "1";
    this.dispose.dataset.packageAction = "dispose";
    this.dispose.dataset.packageActionIndex = "1";
    this.invalidRecover.dataset.packageAction = "recover";
    this.invalidRecover.dataset.packageActionIndex = "0";
    this.invalidDispose.dataset.packageAction = "dispose";
    this.invalidDispose.dataset.packageActionIndex = "0";
    this.suspend.dataset.packageAction = "suspend";
    this.suspend.dataset.packageActionIndex = "0";
    return [this.recover, this.dispose, this.invalidRecover, this.invalidDispose, this.suspend];
  }
}

/** A Workspace settings screen whose delete form records its confirm state and submissions. */
class DeleteRegion extends Region {
  public readonly confirmation = new (class extends TestControl { public value = ""; type(value: string): void { this.value = value; this.click(); } })();
  public readonly confirm = { disabled: true };
  public readonly form = Object.assign(new TestControl(), {
    dataset: { workspaceName: "Design team" } as Record<string, string>,
    querySelector: (selector: string): unknown => selector === "#delete-workspace-confirm" ? this.confirmation : selector === "button" ? this.confirm : null,
  });

  public querySelector(selector: string): unknown {
    return selector === "#delete-workspace" && this.innerHTML.includes('id="delete-workspace"') ? this.form : null;
  }

  public querySelectorAll(): readonly TestControl[] {
    return [];
  }
}

class RetryRegion extends Region {
  public readonly retry = new TestControl();
  public readonly refresh = new TestControl();
  public readonly dismissError = new TestControl();
  public readonly dismissRefresh = new TestControl();

  public querySelector(selector: string): TestControl | null {
    if (selector === "#retry-membership-refresh" && this.innerHTML.includes('id="retry-membership-refresh"')) return this.refresh;
    if (selector === "[data-workspace-error-dismiss]" && this.innerHTML.includes("data-workspace-error-dismiss")) return this.dismissError;
    if (selector === "[data-membership-refresh-dismiss]" && this.innerHTML.includes("data-membership-refresh-dismiss")) return this.dismissRefresh;
    return selector === "#retry" && this.innerHTML.includes('id="retry"') ? this.retry : null;
  }

  public querySelectorAll(): readonly TestControl[] {
    return [];
  }
}

function model(activeWorkspaceId: string | null = workspace.id): ShellModel {
  return {
    installation,
    workspaces: [workspace, otherWorkspace],
    memberships: { [workspace.id]: membership },
    principals: {},
    activeWorkspaceId,
    loading: false,
    error: null,
    notice: null,
    membershipRefreshUnavailable: null,
    memberRemovals: {},
    feedbackSection: null,
  };
}

function unusedPackageManagement(calls: string[] = []): PackageManagementBridge {
  const change = { revision: 1, restartRequired: false };
  return {
    chooseDirectory: async () => { calls.push("choose"); return "/Users/person/Packages/agent"; },
    inspectDirectory: async (directory) => {
      calls.push(`inspect:${directory}`);
      return {
        directory, identity: "com.example.agent", version: "1.0.0", displayName: "Agent",
        capabilities: [], provided: [], consumed: [], kind: "new",
      };
    },
    install: async () => { calls.push("install"); return change; },
    reload: async (identity) => { calls.push(`reload:${identity}`); return change; },
    remove: async (identity) => { calls.push(`remove:${identity}`); return change; },
    writeOverride: async () => { calls.push("override"); return { revision: null, restartRequired: true }; },
    restart: async () => { calls.push("restart"); },
    restartPackage: async (instance) => { calls.push(`restart-package:${instance.packageIdentity}`); },
    authoringCatalog: async () => { calls.push("authoring-catalog"); return []; },
  };
}

function harness(
  shellScreen: HTMLElement = new Region() as unknown as HTMLElement,
  packageBehavior: Readonly<{
    refresh?: () => Promise<PackageHostSnapshot>;
    hide?: () => Promise<void>;
    copy?: (text: string) => Promise<void>;
    linkDevice?: (invitation: string, label: string) => Promise<boolean>;
    lifecycle?: (action: "suspend" | "recover" | "dispose", instance: PackageInstanceKey) => Promise<PackageLifecycleResult>;
  }> = {},
  toolbar: HTMLElement = document.createElement("header"),
  agentActions: Readonly<{ addAgent?: (id: string, name: string) => Promise<void>; removeAgent?: (id: string, agentId: string) => Promise<void>; renameAgent?: (id: string, agentId: string, name: string) => Promise<void> }> = {},
  packageVisibility: InstallationPackageVisibility = createInstallationPackageVisibility({ storage: null }),
  packageManagement: PackageManagementBridge = unusedPackageManagement(),
  mountApplicationUpdates?: (root: HTMLElement) => void,
  packageMount: HTMLElement = new Region() as unknown as HTMLElement,
): {
  shell: Shell;
  frame: ShellFrame;
  calls: string[];
  routes: ShellRoute[];
  timers: ReturnType<typeof manualTimers>;
} {
  const calls: string[] = [];
  const routes: ShellRoute[] = [];
  const timers = manualTimers();
  let theme: ThemePreference = "system";
  // The toolbar is real DOM in the document, so focus and keyboard events reach it.
  if (!toolbar.isConnected) document.body.append(toolbar);
  const frame: ShellFrame = {
    toolbar,
    shellScreen,
    packageMount,
    notifications: new Region() as unknown as HTMLElement,
  };
  const shell = new Shell(frame, {
    copy: packageBehavior.copy ?? (async (text) => { calls.push(`copy:${text}`); }),
    packageShell: {
      cancelResource: () => undefined,
      resumeResourceReports: () => undefined,
      reloadUi: async () => undefined,
      openResource: async (instance, generation, destination) => { calls.push(`resource:${instance.packageIdentity}:${generation}:${destination.target.segments.join("/")}`); },
      setBlocked: (blocked) => { calls.push(`blocked:${blocked}`); },
      refresh: packageBehavior.refresh ?? (async () => packages),
      select: async (instance, view = "main", expectedTier) => {
        if (expectedTier) calls.push(`expected-tier:${expectedTier}`);
        calls.push(view === "main" ? `mount:${instance.packageIdentity}` : `mount:${instance.packageIdentity}:${view}`);
      },
      hide: () => {
        calls.push("unmount");
        return packageBehavior.hide?.() ?? Promise.resolve();
      },
      suspendBackend: async (instance) => {
        calls.push(`suspend:${instance.packageIdentity}`);
        return packageBehavior.lifecycle?.("suspend", instance) ?? { snapshot: packages, failure: null };
      },
      recoverBackend: async (instance) => {
        calls.push(`recover:${instance.packageIdentity}`);
        return packageBehavior.lifecycle?.("recover", instance) ?? { snapshot: packages, failure: null };
      },
      disposeBackend: async (instance) => {
        calls.push(`dispose:${instance.packageIdentity}`);
        return packageBehavior.lifecycle?.("dispose", instance) ?? { snapshot: packages, failure: null };
      },
    },
    theme: {
      getPreference: () => theme,
      selectPreference: (preference) => { theme = preference; calls.push(`theme:${preference}`); },
      subscribe: () => () => undefined,
    },
    packageVisibility,
    packageManagement,
    workspaceActions: {
      selectWorkspace: (workspaceId) => { calls.push(`workspace:${workspaceId}`); },
      createWorkspace: async (name, person) => { calls.push(`create:${name}:${person}`); },
      joinWorkspace: async (invitation, person) => { calls.push(`join:${invitation}:${person}`); },
      rename: async () => undefined,
      renameWorkspace: async (id, name) => { calls.push(`rename-workspace:${id}:${name}`); },
      deleteWorkspace: async (id) => { calls.push(`delete-workspace:${id}`); },
      addAgent: agentActions.addAgent ?? (async () => undefined),
      removeAgent: agentActions.removeAgent ?? (async () => undefined),
      renameAgent: agentActions.renameAgent ?? (async () => undefined),
      removePerson: async (id, personId) => { calls.push(`remove-person:${id}:${personId}`); },
      removeDevice: async (id, device) => { calls.push(`remove-device:${id}:${device}`); },
      copyDevicePairingInvitation: async (id) => { calls.push(`copy-pairing:${id}`); return true; },
      linkDevice: packageBehavior.linkDevice ?? (async () => false),
      copyInvitation: async () => undefined,
      refreshMembership: async (id) => { calls.push(`refresh:${id}`); },
      retry: async () => { calls.push("retry"); },
      dismissError: () => { calls.push("dismiss-error"); },
      dismissMembershipRefreshWarning: () => { calls.push("dismiss-refresh-warning"); },
    },
    onRouteChange: (route) => { routes.push(route); },
    mountApplicationUpdates,
    timers,
  });
  shells.push(shell);
  return { shell, frame, calls, routes, timers };
}

/** Shells share one document's keyboard listener; each test's Shell stops listening when it ends. */
const shells: Shell[] = [];
afterEach(() => {
  for (const shell of shells.splice(0)) shell.dispose();
  document.body.innerHTML = "";
});

function control(frame: ShellFrame, selector: string): HTMLElement {
  const element = frame.toolbar.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`No toolbar control ${selector}`);
  return element;
}

/** Opens the Workspace menu and returns its item for `selector`. */
function workspaceMenuItem(frame: ShellFrame, selector: string): HTMLElement {
  if (control(frame, "[data-toolbar-menu]").hidden) control(frame, "[data-workspace-menu-button]").click();
  return control(frame, `[data-toolbar-menu] ${selector}`);
}

/** The address bar's text at rest: icon, title, detail, tier and URL. */
function addressText(frame: ShellFrame): string {
  return control(frame, "[data-address-display]").textContent ?? "";
}

function addressUrl(frame: ShellFrame): string | null {
  return frame.toolbar.querySelector("[data-address-display] .address-bar__url")?.textContent ?? null;
}

/** The launcher's row labels, read by focusing the address bar and leaving it again. */
function launcherLabels(frame: ShellFrame): string[] {
  const input = control(frame, '[role="combobox"]') as HTMLInputElement;
  input.focus();
  const labels = [...frame.toolbar.querySelectorAll(".address-bar__option-text > span")].map((label) => label.textContent ?? "");
  input.blur();
  return labels;
}

describe("persistent Shell frame", () => {
  it("keeps frame and Package mount identities across feedback, routes, and Package refreshes", async () => {
    const test = harness();
    const frame = test.shell.frame();
    const mount = frame.packageMount;

    await test.shell.updateWorkspace(model());
    await test.shell.updateWorkspace({ ...model(), notice: "Updated" });
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    test.shell.updatePackages({ ...packages, revision: 2 });

    expect(test.shell.frame()).toBe(frame);
    expect(test.shell.frame().packageMount).toBe(mount);
    expect(test.frame.shellScreen.innerHTML).toContain("Invite a Person");
  });

  it("selects Home at startup and whenever the active Workspace switches to one with no history", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id });

    await test.shell.updateWorkspace(model(otherWorkspace.id));
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: otherWorkspace.id });
    expect(test.routes).toEqual([
      { kind: "home", workspaceId: workspace.id },
      { kind: "home", workspaceId: otherWorkspace.id },
    ]);
  });

  it("uses the chooser on first run and exposes discriminated Shell routes", async () => {
    const test = harness();
    await test.shell.updateWorkspace({ ...model(null), workspaces: [], memberships: {} });
    expect(test.shell.route()).toEqual({ kind: "workspace-chooser" });

    const routes: ShellRoute[] = [
      { kind: "workspace-chooser" },
      { kind: "workspace-settings", workspaceId: workspace.id },
      { kind: "package-instance", instance: packageKey },
    ];
    for (const route of routes) await test.shell.navigate(route);
    expect(test.shell.route()).toEqual(routes.at(-1));
  });

  it("unmounts Package UI for Shell routes without Backend lifecycle calls", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });

    expect(test.calls).toEqual(["mount:com.example.one", "unmount"]);
    expect(test.frame.packageMount.hidden).toBe(true);
    expect(test.frame.shellScreen.hidden).toBe(false);
  });

  it("has one toolbar row and no Workspace rail or Package list; the launcher lists the active Workspace's Packages, and settings keep source markers", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    expect(Object.keys(test.frame)).toEqual(["toolbar", "shellScreen", "packageMount", "notifications"]);
    expect(test.frame.toolbar.querySelectorAll("[data-toolbar-row]")).toHaveLength(1);
    for (const removed of ["workspace-rail", "contextual-navigation", "data-package-index", "Team Packages", "Personal Packages", installation.displayName, "<select"]) {
      expect(test.frame.toolbar.innerHTML).not.toContain(removed);
    }
    expect(control(test.frame, "[data-workspace-settings]").getAttribute("aria-current")).toBe("page");
    // Team Packages, then Personal ones on their own line marked by a person icon. Other Workspaces' Packages stay out.
    expect(launcherLabels(test.frame).slice(0, 2)).toEqual(["One", "Private One"]);
    control(test.frame, '[role="combobox"]').focus();
    expect([...test.frame.toolbar.querySelectorAll(".address-bar__group--open .address-bar__icon--personal")]).toHaveLength(1);
    // Workspace settings rows keep their source and Installation markers.
    expect(test.frame.shellScreen.innerHTML).toContain("Package source: Team");
    expect(test.frame.shellScreen.innerHTML).toContain("Package source: Personal");
    expect(test.frame.shellScreen.innerHTML).toContain("Runs only on this Installation");
  });

  it("renders empty Package groups and an intentional empty settings state", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages({ ...packages, packages: [], instances: [] });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    // No Packages: only the Workspace pages, then Recent (newest first).
    expect(launcherLabels(test.frame)).toEqual(["Home", "Workspace settings", "Members", "Packages", "Packages", "Home"]);
    expect(test.frame.shellScreen.innerHTML).toContain("No Packages are available for this Workspace.");
  });

  it("routes full Package keys through private settings mappings and gates lifecycle actions", async () => {
    const screen = new SettingsRegion();
    const test = harness(screen as unknown as HTMLElement);
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    expect(screen.innerHTML).toContain("Package Instances");
    expect(screen.innerHTML).toContain("One");
    expect(screen.innerHTML).toContain("Private One");
    expect(screen.innerHTML).not.toContain("Suspend");
    expect(screen.innerHTML).not.toContain("disabled");
    expect(screen.innerHTML.match(/Recover Backend Private One/g)).toHaveLength(1);
    expect(screen.innerHTML.match(/Dispose Private One/g)).toHaveLength(1);
    expect(screen.innerHTML).not.toContain("Recover Backend One");
    expect(screen.innerHTML).not.toContain("Dispose One");
    expect(screen.innerHTML).not.toContain(packageKey.packageIdentity);
    expect(screen.innerHTML).not.toContain(privatePackageKey.packageIdentity);

    screen.invalidRecover.click();
    screen.invalidDispose.click();
    screen.suspend.click();
    screen.recover.click();
    screen.dispose.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(test.calls).toEqual([
      "unmount",
      `recover:${privatePackageKey.packageIdentity}`,
      `dispose:${privatePackageKey.packageIdentity}`,
    ]);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.TRANS-R06, TEAM.SYS.MEM-R10
  it("shows background upgrade guidance only in the affected open Workspace and clears it with the status", async () => {
    const test = harness();
    const message = "Update all devices in this Workspace before retrying.";
    await test.shell.updateWorkspace(model());
    expect(test.frame.notifications?.innerHTML).not.toContain(message);
    const pending = { ...model(), workspaceUpgradeRequired: { [workspace.id]: true } };
    await test.shell.updateWorkspace(pending);
    expect(test.frame.notifications?.innerHTML).toContain(message);
    expect(test.frame.notifications?.hidden).toBe(false);
    await test.shell.navigate({ kind: "home", workspaceId: otherWorkspace.id });
    expect(test.frame.notifications?.innerHTML).not.toContain(message);
    await test.shell.navigate({ kind: "home", workspaceId: workspace.id });
    expect(test.frame.notifications?.innerHTML).toContain(message);
    const cleared = { ...model(), workspaceUpgradeRequired: { [workspace.id]: false } };
    await test.shell.updateWorkspace(cleared);
    expect(test.frame.notifications?.innerHTML).not.toContain(message);
  });

  it("keeps a failed Package snapshot visible and retries it from the owning screens", async () => {
    const screen = new SettingsRegion();
    let refreshes = 0;
    const test = harness(screen as unknown as HTMLElement, {
      refresh: async () => { refreshes += 1; return packages; },
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackageSnapshotFailure();
    // Home has no place of its own for it, so the notification row under the toolbar shows it.
    expect(test.frame.notifications?.innerHTML).toContain("Package information is unavailable");
    expect(test.frame.notifications?.hidden).toBe(false);

    test.shell.updatePackages(packages);
    test.shell.updatePackageSnapshotFailure();
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    expect(test.frame.notifications?.innerHTML).not.toContain("out of date");
    expect(screen.innerHTML).toContain("Showing the latest available Package information");
    expect(screen.innerHTML).toContain("Retry Package information");

    screen.retrySnapshot.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshes).toBe(1);
    expect(test.frame.notifications?.innerHTML).not.toContain("out of date");
    expect(screen.innerHTML).not.toContain("latest available Package information");
  });

  it("keeps lifecycle operation failure in settings and retries the Package that was acted on", async () => {
    const screen = new SettingsRegion();
    const test = harness(screen as unknown as HTMLElement, {
      lifecycle: async () => ({ snapshot: packages, failure: "operation" }),
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.recover.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The result shows in the section's message area, not in the Package's row.
    expect(screen.innerHTML).toContain('<div class="status-message status-message--error" role="alert" aria-live="assertive"><p>Private One: Could not recover.</p><button type="button" data-package-failure-action="recover">Retry Recover Backend</button>');
    expect(screen.innerHTML).not.toContain("package-lifecycle-feedback");
    expect(screen.innerHTML).not.toContain("out of date");

    screen.retryLifecycle.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(test.calls.filter((call) => call.startsWith("recover:"))).toEqual([
      `recover:${privatePackageKey.packageIdentity}`,
      `recover:${privatePackageKey.packageIdentity}`,
    ]);
    expect(test.calls).not.toContain(`recover:${packageKey.packageIdentity}`);
  });

  it("shows Recover and Dispose results in the message area, and the next action clears the last one", async () => {
    const screen = new SettingsRegion();
    const test = harness(screen as unknown as HTMLElement, {
      lifecycle: async (action) => ({ snapshot: packages, failure: action === "dispose" ? "operation" : null }),
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.dispose.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.innerHTML).toContain("<p>Private One: Could not dispose.</p>");
    expect(screen.innerHTML).toContain(">Retry Dispose</button>");

    // An error stays until the next action, which replaces it with its own result.
    screen.recover.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.innerHTML).not.toContain("Could not dispose");
    expect(screen.innerHTML).not.toContain("data-package-failure-action");
    expect(screen.innerHTML).toContain('<div class="status-message status-message--success" role="status" aria-live="polite"><p>Private One: Recovered.</p></div>');

    test.timers.advance(STATUS_MESSAGE_HIDE_MS);
    expect(screen.innerHTML).not.toContain("Private One: Recovered.");
  });

  it("keeps a Workspace page Dispose failure off that Package's page, which cannot dismiss it", async () => {
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement, {
      lifecycle: async () => ({ snapshot: packages, failure: "operation" }),
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.control("data-package-action", "dispose").dataset.packageActionIndex = "1";
    screen.control("data-package-action", "dispose").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("<p>Private One: Could not dispose.</p>"));

    await test.shell.navigate({ kind: "package-page", workspaceId: workspace.id, packageIdentity: privatePackageKey.packageIdentity });
    await vi.waitFor(() => expect(screen.innerHTML).toContain("data-package-page-focus>Private One</h1>"));
    expect(screen.innerHTML).not.toContain("Could not dispose");
    expect(screen.innerHTML).not.toContain("Retry Dispose");

    // Opening and leaving the Package page does not clear the Workspace page's result.
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });
    expect(screen.innerHTML).toContain("<p>Private One: Could not dispose.</p>");
    expect(screen.innerHTML).toContain(">Retry Dispose</button>");
  });

  it("replaces a refresh failure message with the result once Package information refreshes", async () => {
    const screen = new SettingsRegion();
    const test = harness(screen as unknown as HTMLElement, {
      lifecycle: async () => ({ snapshot: null, failure: "operation-and-refresh" }),
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.recover.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.innerHTML).toContain("Private One: Could not recover, and Package information could not be refreshed.");

    test.shell.updatePackages({ ...packages, revision: 2 });
    expect(screen.innerHTML).toContain("<p>Private One: Could not recover.</p>");
    expect(screen.innerHTML).toContain(">Retry Recover Backend</button>");
  });

  it.each([
    ["refresh", "Private One: Recovered, but Package information could not be refreshed."],
    ["operation-and-refresh", "Private One: Could not recover, and Package information could not be refreshed."],
  ] as const)("preserves and marks the latest snapshot when lifecycle result is %s", async (failure, wording) => {
    const screen = new SettingsRegion();
    const test = harness(screen as unknown as HTMLElement, {
      lifecycle: async () => ({ snapshot: null, failure }),
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.recover.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.innerHTML).toContain(wording);
    expect(screen.innerHTML).toContain("Showing the latest available Package information");
    expect(screen.innerHTML).toContain("One");
    expect(screen.innerHTML).toContain("Private One");
  });

  it("offers Light, Dark and Auto in the Workspace menu, reflecting and changing the Installation theme", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());

    const group = workspaceMenuItem(test.frame, '[role="group"][aria-labelledby]');
    expect(group.querySelectorAll("[data-theme-preference]")).toHaveLength(3);
    expect([...group.querySelectorAll("[data-theme-preference]")].map((item) => [item.textContent, item.getAttribute("aria-checked")]))
      .toEqual([["Light", "false"], ["Dark", "false"], ["Auto", "true"]]);

    const dark = workspaceMenuItem(test.frame, '[data-theme-preference="dark"]');
    dark.focus();
    dark.click();
    expect(test.calls).toContain("theme:dark");
    expect(workspaceMenuItem(test.frame, '[data-theme-preference="dark"]').getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(workspaceMenuItem(test.frame, '[data-theme-preference="dark"]'));
  });

  it("opens the single Workspace settings screen from the toolbar gear", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    expect(control(test.frame, "[data-workspace-settings]").hasAttribute("aria-current")).toBe(false);

    control(test.frame, "[data-workspace-settings]").click();
    await vi.waitFor(() => expect(control(test.frame, "[data-workspace-settings]").getAttribute("aria-current")).toBe("page"), { timeout: 5_000 });
    await vi.waitFor(() => expect(test.frame.shellScreen.innerHTML).toContain('id="workspace-page-heading"'));
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id });
    expect(test.frame.shellScreen.innerHTML).toContain('id="workspace-page-heading"');
    // The gear opens the General tab; Members and Packages are tabs beside it.
    expect(test.frame.shellScreen.innerHTML).toContain('id="workspace-settings-tab-general" aria-controls="workspace-settings-panel" aria-selected="true"');
    expect(test.frame.shellScreen.innerHTML).toContain('data-settings-tab="members"');
    expect(test.frame.shellScreen.innerHTML).toContain('data-settings-tab="packages"');
    expect(test.frame.shellScreen.innerHTML).toContain('id="rename-workspace"');
  });

  it("marks Join or create current only on the chooser, where the address bar has no URL", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    expect(workspaceMenuItem(test.frame, "[data-workspace-add]").hasAttribute("aria-current")).toBe(false);

    workspaceMenuItem(test.frame, "[data-workspace-add]").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-chooser" }));
    expect(workspaceMenuItem(test.frame, "[data-workspace-add]").getAttribute("aria-current")).toBe("page");
    expect(addressText(test.frame)).toContain("Join or create a Workspace");
    expect(addressUrl(test.frame)).toBeNull();
  });

  it("shows the chooser's title and no Workspace name or settings when no Workspace exists", async () => {
    const test = harness();
    await test.shell.updateWorkspace({ ...model(null), workspaces: [], memberships: {} });
    expect(addressText(test.frame)).toContain("Join or create a Workspace");
    expect(control(test.frame, "[data-workspace-menu-button]").textContent).toContain("Workspaces");
    expect(control(test.frame, "[data-workspace-settings]").getAttribute("aria-disabled")).toBe("true");
    expect(control(test.frame, "[data-copy-link]").getAttribute("aria-disabled")).toBe("true");
  });

  it.each([
    ["bundled", packageKey, "One"],
    ["local", privatePackageKey, "Private One"],
  ] as const)("uses the same generic navigation path for %s Packages", async (_source, key, name) => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: key });
    expect(addressText(test.frame)).toContain(name);
    expect(test.calls).toEqual([`mount:${key.packageIdentity}`]);
  });

  it("binds the post-mutation warning to membership refresh, not the add action", async () => {
    const screen = new RetryRegion();
    const test = harness(screen as unknown as HTMLElement, {}, undefined, {
      addAgent: async () => { test.calls.push("add"); },
    });
    await test.shell.updateWorkspace({ ...model(), membershipRefreshUnavailable: workspace.id, notice: "Agent added" });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(screen.innerHTML).toContain('id="retry-membership-refresh"');
    screen.refresh.click();
    await Promise.resolve();
    expect(test.calls).toContain(`refresh:${workspace.id}`);
    expect(test.calls).not.toContain("add");
  });

  it("binds bridge-error retry feedback to the supported reload action", async () => {
    const screen = new RetryRegion();
    const test = harness(screen as unknown as HTMLElement);
    await test.shell.updateWorkspace({ ...model(), error: "timeout" });
    expect(screen.innerHTML).toContain('id="retry"');
    screen.retry.click();
    await Promise.resolve();
    expect(test.calls).toContain("retry");
  });

  // Verifies: TEAM.SYS.SHELL-R04
  it("deletes a Workspace only after its exact name is typed", async () => {
    const screen = new DeleteRegion();
    const test = harness(screen as unknown as HTMLElement);
    const sole = { ...membership, members: membership.members.filter(({ identity }) => identity === installation.identity) };
    await test.shell.updateWorkspace({ ...model(), memberships: { [workspace.id]: sole } });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    expect(screen.innerHTML).toContain('id="delete-workspace"');
    screen.form.click();
    expect(test.calls).not.toContain(`delete-workspace:${workspace.id}`);
    screen.confirmation.type("Design tea");
    expect(screen.confirm.disabled).toBe(true);
    screen.confirmation.type("Design team");
    expect(screen.confirm.disabled).toBe(false);
    screen.form.click();
    expect(test.calls).toContain(`delete-workspace:${workspace.id}`);
  });

  // Verifies: TEAM.SYS.SHELL-R08
  it("binds each Workspace notification's close control to its own dismissal", async () => {
    const screen = new RetryRegion();
    const test = harness(screen as unknown as HTMLElement);
    await test.shell.updateWorkspace({ ...model(), error: "timeout", membershipRefreshUnavailable: workspace.id });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    screen.dismissError.click();
    screen.dismissRefresh.click();
    expect(test.calls).toEqual(expect.arrayContaining(["dismiss-error", "dismiss-refresh-warning"]));
    expect(test.calls).not.toContain("retry");
  });

  it("keeps internal protocol state off Workspace screens and does not render Installation identities", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    const routes: ShellRoute[] = [
      { kind: "workspace-chooser" },
      { kind: "home", workspaceId: workspace.id },
      { kind: "workspace-settings", workspaceId: workspace.id },
      { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" },
      { kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" },
    ];
    for (const route of routes) {
      await test.shell.navigate(route);
      const html = `${test.frame.toolbar.innerHTML}${test.frame.notifications?.innerHTML ?? ""}${test.frame.shellScreen.innerHTML}`;
      for (const forbidden of [
        workspace.id,
        membership.workspaceId,
        membership.version,
        String(workspace.createdAtUnixMs),
        packageKey.packageIdentity,
        "1.0.0-secret-version",
        "2.0.0-secret-version",
        "bundled",
        "local",
        "application_bundled",
        "trusted_native_code_v1",
        "running",
        "active",
        "failed",
        "mounted",
        "414",
        "415",
        "739217",
        "secret-contract-digest",
        "cloudless.package-host",
        "secret-diagnostic-code",
        "secret-diagnostic-stage",
        "secret-diagnostic-recovery",
        "secret-diagnostic-id",
      ]) expect(html).not.toContain(forbidden);
      for (const { identity } of membership.members) expect(html).not.toContain(identity.slice(0, 12));
    }
  });
});


describe("Workspace Agent Shell controls", () => {
  const agentId = "e".repeat(64);
  const agentIdentity = "f".repeat(64);
  const agent = { identity: agentIdentity, role: "member" as const, principalId: agentId, kind: "agent" as const, stewardPrincipalId: "d".repeat(64), localAgentCustody: true };
  const principal = { principalId: agentId, kind: "agent" as const, stewardPrincipalId: "d".repeat(64), keys: [agentIdentity], name: "Helper", fingerprint: agentIdentity.slice(0, 12) };

  it("routes name-only add, ID-only removal and steward rename through settings", async () => {
    const screen = new SettingsRegion();
    const calls: string[] = [];
    const test = harness(screen as unknown as HTMLElement, {}, undefined, {
      addAgent: async (id, name) => { calls.push(`add:${id}:${name}`); },
      removeAgent: async (id, agentId) => { calls.push(`remove:${id}:${agentId}`); },
      renameAgent: async (id, agentId, name) => { calls.push(`rename:${id}:${agentId}:${name}`); },
    });
    await test.shell.updateWorkspace({ ...model(), memberships: { [workspace.id]: { ...membership, members: [...membership.members, agent] } }, principals: { [workspace.id]: { ...fixture.principals, principals: [...fixture.principals.principals, principal] } as PrincipalsSnapshot } });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    screen.addAgent.click();
    // The field keeps the name until the Agent is added, then clears.
    await vi.waitFor(() => expect(screen.agentName.value).toBe(""));
    screen.removeAgent.click();
    // The name is edited in place: selecting it shows the field, and Enter saves.
    expect(screen.innerHTML).not.toContain('data-rename-agent="2"');
    screen.editAgent.click();
    expect(screen.innerHTML).toContain('data-rename-agent="2"');
    screen.renameAgent.click();
    expect(screen.innerHTML).not.toContain('data-rename-agent="2"');
    expect(calls).toEqual([
      `add:${workspace.id}:Helper`,
      `remove:${workspace.id}:${agentId}`,
      `rename:${workspace.id}:${agentId}:Helper renamed`,
    ]);

    // Escape leaves the name as it was; leaving the field with a changed name saves it.
    calls.length = 0;
    screen.editAgent.click();
    screen.renamedAgentName.fire("keydown", { key: "Escape" });
    expect(screen.innerHTML).not.toContain('data-rename-agent="2"');
    screen.editAgent.click();
    screen.renamedAgentName.value = "Helper";
    screen.renamedAgentName.fire("blur");
    expect(calls).toEqual([]);
    screen.editAgent.click();
    screen.renamedAgentName.value = "Helper again";
    screen.renamedAgentName.fire("blur");
    expect(calls).toEqual([`rename:${workspace.id}:${agentId}:Helper again`]);
  });
});

class VisibilityRegion extends Region {
  public readonly toggle = new TestControl();
  public focusedSelector: string | null = null;

  public querySelector(selector: string): (TestControl & { focus(): void }) | null {
    if (!selector.startsWith("[data-package-visibility-index=")) return null;
    return Object.assign(new TestControl(), { focus: () => { this.focusedSelector = selector; } });
  }

  public querySelectorAll(selector: string): readonly TestControl[] {
    if (selector !== "[data-package-visibility-index]") return [];
    this.toggle.dataset.packageVisibilityIndex = "0";
    return [this.toggle];
  }
}

describe("Installation Package visibility", () => {
  it("omits hidden Package Instances from navigation but keeps them in settings", async () => {
    const visibility = createInstallationPackageVisibility({ storage: null });
    visibility.setHidden(packageKey, true);
    const test = harness(undefined, {}, undefined, {}, visibility);
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    expect(launcherLabels(test.frame)).not.toContain("One");
    expect(launcherLabels(test.frame)).toContain("Private One");
    expect(test.frame.shellScreen.innerHTML).toContain('aria-label="Show One in navigation"');
    expect(test.frame.shellScreen.innerHTML).toContain('aria-label="Hide Private One in navigation"');
  });

  it("toggles a Package Instance from settings and keeps focus on the toggle", async () => {
    const screen = new VisibilityRegion();
    const test = harness(screen as unknown as HTMLElement);
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });
    expect(launcherLabels(test.frame)).toContain("One");

    screen.toggle.click();
    expect(launcherLabels(test.frame)).not.toContain("One");
    expect(screen.innerHTML).toContain('aria-label="Show One in navigation"');
    expect(screen.focusedSelector).toBe('[data-package-visibility-index="0"]');

    screen.toggle.click();
    expect(launcherLabels(test.frame)).toContain("One");
  });
});

// Verifies: TEAM.SYS.SHELL-R07
it("mounts the application update control right of the gear, keeps it across renders, and remounts it after Updating", async () => {
  const mount = vi.fn();
  const test = harness(undefined, {}, undefined, {}, undefined, undefined, mount);
  await test.shell.updateWorkspace(model());
  const slot = control(test.frame, "[data-application-update-footer]");
  expect(mount).toHaveBeenLastCalledWith(slot);
  const gear = control(test.frame, "[data-workspace-settings]");
  expect(gear.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect([...test.frame.toolbar.querySelectorAll("[data-workspace-settings], [data-application-update-footer]")].at(-1)).toBe(slot);
  workspaceMenuItem(test.frame, '[data-theme-preference="dark"]').click();
  expect(mount.mock.calls.every(([root]) => root === slot)).toBe(true);
  test.shell.setApplicationUpdating(true);
  const count = mount.mock.calls.length;
  await test.shell.updateWorkspace(model());
  expect(mount).toHaveBeenCalledTimes(count);
  expect(test.frame.toolbar.hidden).toBe(true);
  test.shell.setApplicationUpdating(false);
  await vi.waitFor(() => expect(mount.mock.calls.length).toBeGreaterThan(count));
  expect(mount).toHaveBeenLastCalledWith(control(test.frame, "[data-application-update-footer]"));
  expect(control(test.frame, "[data-application-update-footer]")).not.toBe(slot);
});

// Verifies: TEAM.SYS.SHELL-R07
it("restores Workspace controls and the selected Package after rejected Restart", async () => {
  const { shell, frame, calls } = harness();
  await shell.updateWorkspace(model());
  shell.updatePackages(packages);
  const route: ShellRoute = { kind: "package-instance", instance: packageKey };
  await shell.navigate(route);
  frame.packageMount.innerHTML = "<iframe></iframe>";

  const ready: ApplicationUpdateSnapshot = {
    revision: 1,
    update: { revision: 1, state: "ready", installedVersion: "0.1.0", candidateVersion: "1.2.3", downloadedBytes: 20, archiveLimit: 100, error: null, pendingGeneration: "opaque-1", notes: null },
    lifecycle: { revision: 1, shutdown: { host: false, core: false, uncertain: false }, phase: "running", failure: null, previousApp: null, guidance: null },
  };
  const running: ApplicationUpdateSnapshot = {
    ...ready,
    revision: 2,
    update: { ...ready.update, revision: 2 },
  };
  const bridge: ApplicationUpdateBridge = {
    subscribe: vi.fn(async () => () => undefined),
    status: vi.fn().mockResolvedValueOnce(ready).mockResolvedValue(running),
    check: vi.fn(async () => running),
    restart: vi.fn().mockRejectedValue({ code: "stale_candidate" }),
    quit: vi.fn(async () => undefined),
  };
  const notice = Object.assign(new Region(), { querySelectorAll: () => [] });
  const terminal = Object.assign(new Region(), { querySelectorAll: () => [], focus: vi.fn() });
  const view = new BrowserApplicationUpdateView(
    notice as unknown as HTMLElement,
    terminal as unknown as HTMLElement,
    (blocked) => { shell.setApplicationUpdating(blocked); },
  );
  const updates = new ApplicationUpdateController(bridge, (state) => { view.render(state, updates); });
  await updates.attach();

  const restarting = updates.restart();
  for (const region of Object.values(frame)) {
    expect(region.innerHTML).toBe("");
    expect(region.hidden).toBe(true);
  }
  expect(terminal.hidden).toBe(false);
  shell.updatePackages({ ...packages, revision: packages.revision + 1 });
  await shell.navigate({ kind: "package-instance", instance: privatePackageKey });
  expect(frame.toolbar.innerHTML).toBe("");
  expect(frame.packageMount.hidden).toBe(true);
  expect(calls).not.toContain(`mount:${privatePackageKey.packageIdentity}`);

  await restarting;
  await vi.waitFor(() => { expect(calls.filter((call) => call === `mount:${packageKey.packageIdentity}`)).toHaveLength(2); });
  expect(bridge.restart).toHaveBeenCalledExactlyOnceWith("opaque-1");
  expect(bridge.status).toHaveBeenCalledTimes(2);
  // No Workspace-model update follows the initial setup: recovery must restore the cleared toolbar itself.
  expect(control(frame, "[data-workspace-menu-button]").textContent).toContain(workspace.name);
  expect(workspaceMenuItem(frame, '[data-workspace-index="1"]').textContent).toContain("Other");
  expect(workspaceMenuItem(frame, "[data-workspace-add]").textContent).toContain("Join or create a Workspace");
  expect(workspaceMenuItem(frame, "[data-theme-preference]")).not.toBeNull();
  expect(addressText(frame)).toContain("One");
  expect(addressUrl(frame)).toBe("cloudless://com.example.one.team/");
  expect(shell.route()).toEqual(route);
  expect(frame.toolbar.hidden).toBe(false);
  expect(frame.packageMount.hidden).toBe(false);
  expect(frame.shellScreen.hidden).toBe(true);
  expect(terminal.hidden).toBe(true);
  expect(calls).toEqual([`mount:${packageKey.packageIdentity}`, "blocked:true", "blocked:false", `mount:${packageKey.packageIdentity}`]);
  updates.detach();
});

// Verifies: TEAM.SYS.SHELL-R02, TEAM.SYS.SHELL-R07
it.each(["publication", "navigation", "active-workspace", "terminal"] as const)(
  "retains recovery ownership through a newer presentation without overriding %s",
  async (next) => {
    const { shell, frame, calls } = harness();
    await shell.updateWorkspace(model());
    shell.updatePackages(packages);
    await shell.navigate({ kind: "package-instance", instance: packageKey });
    shell.setApplicationUpdating(true);
    shell.setApplicationUpdating(false);
    // This real publication supersedes recovery's in-progress presentation.
    const publication = shell.updateWorkspace({ ...model(), notice: "Current model" });
    if (next === "navigation") await shell.navigate({ kind: "package-instance", instance: privatePackageKey });
    if (next === "active-workspace") await shell.updateWorkspace(model(otherWorkspace.id));
    if (next === "terminal") shell.setApplicationUpdating(true);
    await publication;

    if (next === "publication") {
      await vi.waitFor(() => { expect(calls.filter((call) => call === `mount:${packageKey.packageIdentity}`)).toHaveLength(2); });
      expect(shell.route()).toEqual({ kind: "package-instance", instance: packageKey });
      expect(frame.packageMount.hidden).toBe(false);
      expect(control(frame, "[data-workspace-menu-button]").textContent).toContain(workspace.name);
    } else {
      expect(calls.filter((call) => call === `mount:${packageKey.packageIdentity}`)).toHaveLength(1);
      if (next === "navigation") {
        expect(calls.filter((call) => call === `mount:${privatePackageKey.packageIdentity}`)).toHaveLength(1);
        expect(shell.route()).toEqual({ kind: "package-instance", instance: privatePackageKey });
        expect(frame.packageMount.hidden).toBe(false);
      } else if (next === "active-workspace") {
        expect(shell.route()).toEqual({ kind: "home", workspaceId: otherWorkspace.id });
        expect(control(frame, "[data-workspace-menu-button]").textContent).toContain("Other");
        expect(frame.packageMount.hidden).toBe(true);
      } else {
        for (const region of Object.values(frame)) {
          expect(region.hidden).toBe(true);
          expect(region.innerHTML).toBe("");
        }
      }
    }
  },
);

// Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.SHELL-R07
it.each(["create", "join"] as const)("reconciles a completed %s while rejected Restart awaits Running status", async (operation) => {
  let completeWorkspace!: (state: WorkspaceState) => void;
  const pendingWorkspace = new Promise<WorkspaceState>((resolve) => { completeWorkspace = resolve; });
  const native: CloudlessBridge = {
    installationDetails: async () => installation,
    listWorkspaces: async () => [workspace],
    currentMembership: async () => membership,
    createWorkspace: async () => pendingWorkspace,
    joinWorkspace: async () => pendingWorkspace,
    renameWorkspace: async (id, name) => ({ ...workspace, id, name }),
    deleteWorkspace: async () => undefined,
    createWorkspaceInvitation: async () => fixture.invitation as Invitation,
    principalsSnapshot: async (workspaceId) => ({ workspaceId, cursor: "0", principals: [] }),
    subscribePrincipals: async () => undefined,
    renameWorkspacePrincipal: async () => undefined,
    addWorkspaceAgent: async () => undefined,
    removeWorkspaceAgent: async () => undefined,
    createDevicePairingInvitation: async () => fixture.invitation as Invitation,
    linkDevice: async () => ({ workspace, packageError: null }),
    removeWorkspaceDevice: async () => undefined,
    removeWorkspacePerson: async () => undefined,
  };
  const screen = new SettingsRegion();
  const frame: ShellFrame = {
    toolbar: document.body.appendChild(document.createElement("header")),
    shellScreen: screen as unknown as HTMLElement,
    packageMount: new Region() as unknown as HTMLElement,
    notifications: new Region() as unknown as HTMLElement,
  };
  const calls: string[] = [];
  const publications: Promise<void>[] = [];
  const controller = new ShellController(native, (model) => { publications.push(shell.updateWorkspace(model)); });
  const shell = new Shell(frame, {
    packageShell: {
      openResource: async () => undefined,
      cancelResource: () => undefined,
      resumeResourceReports: () => undefined,
      reloadUi: async () => undefined,
      setBlocked: (blocked) => { calls.push(`blocked:${blocked}`); },
      select: async () => { calls.push("mount"); },
      hide: async () => { calls.push("hide"); },
      refresh: async () => packages,
      suspendBackend: async () => ({ snapshot: packages, failure: null }),
      recoverBackend: async () => ({ snapshot: packages, failure: null }),
      disposeBackend: async () => ({ snapshot: packages, failure: null }),
    },
    packageManagement: unusedPackageManagement(),
    packageVisibility: createInstallationPackageVisibility({ storage: null }),
    theme: { getPreference: () => "system", selectPreference: (value) => { calls.push(`theme:${value}`); }, subscribe: () => () => undefined },
    workspaceActions: {
      selectWorkspace: (id) => { controller.selectWorkspace(id); },
      createWorkspace: (name, person) => controller.createWorkspace(name, person),
      joinWorkspace: (invitation, person) => controller.joinWorkspace(invitation, person),
      rename: (id, name) => controller.rename(id, name),
      renameWorkspace: (id, name) => controller.renameWorkspace(id, name),
      deleteWorkspace: (id) => controller.deleteWorkspace(id),
      addAgent: (id, name) => controller.addAgent(id, name),
      removeAgent: (id, agent) => controller.removeAgent(id, agent),
      removePerson: (id, person) => controller.removePerson(id, person),
      removeDevice: (id, device) => controller.removeDevice(id, device),
      copyDevicePairingInvitation: (id) => controller.copyDevicePairingInvitation(id),
      linkDevice: (invitation, label) => controller.linkDevice(invitation, label),
      renameAgent: (id, agent, name) => controller.renameAgent(id, agent, name),
      copyInvitation: (id) => controller.copyInvitation(id),
      refreshMembership: (id) => controller.refreshMembership(id),
      retry: () => controller.load(),
      dismissError: () => { controller.dismissError(); },
      dismissMembershipRefreshWarning: () => { controller.dismissMembershipRefreshWarning(); },
    },
  });
  shells.push(shell);
  const ready: ApplicationUpdateSnapshot = {
    revision: 1,
    update: { revision: 1, state: "ready", installedVersion: "0.1.0", candidateVersion: "1.2.3", downloadedBytes: 20, archiveLimit: 100, error: null, pendingGeneration: "opaque-1", notes: null },
    lifecycle: { revision: 1, shutdown: { host: false, core: false, uncertain: false }, phase: "running", failure: null, previousApp: null, guidance: null },
  };
  let rejectRestart!: (error: Error) => void;
  const pendingRestart = new Promise<ApplicationUpdateSnapshot>((_resolve, reject) => { rejectRestart = reject; });
  let returnStatus!: (snapshot: ApplicationUpdateSnapshot) => void;
  const pendingStatus = new Promise<ApplicationUpdateSnapshot>((resolve) => { returnStatus = resolve; });
  let statusEntered!: () => void;
  const readingStatus = new Promise<void>((resolve) => { statusEntered = resolve; });
  const updateBridge: ApplicationUpdateBridge = {
    subscribe: async () => () => undefined,
    status: vi.fn().mockResolvedValueOnce(ready).mockImplementation(() => { statusEntered(); return pendingStatus; }),
    restart: async () => pendingRestart,
    check: async () => ready,
    quit: async () => undefined,
  };
  const notice = Object.assign(new Region(), { querySelectorAll: () => [] });
  const terminal = Object.assign(new Region(), { querySelectorAll: () => [], focus: () => undefined });
  const view = new BrowserApplicationUpdateView(notice as unknown as HTMLElement, terminal as unknown as HTMLElement, (blocked) => { shell.setApplicationUpdating(blocked); });
  const updates = new ApplicationUpdateController(updateBridge, (state) => { view.render(state, updates); });
  try {
    await controller.load();
    await Promise.all(publications);
    shell.updatePackages(packages);
    await shell.navigate({ kind: "workspace-chooser" });
    const completing = operation === "create"
      ? controller.createWorkspace("Other", "Person")
      : controller.joinWorkspace("fixture invitation", "Person");
    expect(controller.snapshot().loading).toBe(true);
    // Package navigation remains available while this already-started operation is pending.
    await shell.navigate({ kind: "package-instance", instance: packageKey });
    await updates.attach();
    const restarting = updates.restart();
    expect(frame.toolbar.innerHTML).toBe("");
    expect(frame.packageMount.hidden).toBe(true);
    rejectRestart(new Error("admission rejected"));
    await readingStatus;
    completeWorkspace({ workspace: otherWorkspace, membership: { ...membership, workspaceId: otherWorkspace.id } });
    await completing;
    await Promise.all(publications);
    expect(controller.snapshot().activeWorkspaceId).toBe(otherWorkspace.id);
    expect(controller.snapshot().loading).toBe(false);
    expect(frame.toolbar.innerHTML).toBe("");
    const completedPublications = publications.length;
    // Ready can remain Ready: only rejected admission plus authoritative Running restores use.
    returnStatus({ ...ready, revision: 2 });
    await restarting;
    await vi.waitFor(() => { expect(frame.toolbar.querySelector("[data-workspace-menu-button]")?.textContent).toContain("Other"); });
    await vi.waitFor(() => { expect(screen.innerHTML).toContain(operation === "create" ? "Created Other" : "Joined Other"); });
    expect(publications).toHaveLength(completedPublications);
    expect(workspaceMenuItem(frame, '[data-workspace-index="1"]').getAttribute("aria-checked")).toBe("true");
    expect(shell.route()).toEqual({ kind: "home", workspaceId: otherWorkspace.id });
    expect(screen.innerHTML).toContain(operation === "create" ? "Created Other" : "Joined Other");
    expect(frame.packageMount.hidden).toBe(true);
    expect(frame.shellScreen.hidden).toBe(false);
    expect(calls.filter((call) => call === "mount")).toHaveLength(1);

    // Restored controls address the current model, not the pre-block presentation.
    workspaceMenuItem(frame, '[data-theme-preference="dark"]').click();
    expect(calls).toContain("theme:dark");
    workspaceMenuItem(frame, '[data-workspace-index="0"]').click();
    await Promise.all(publications);
    expect(controller.snapshot().activeWorkspaceId).toBe(workspace.id);
    // That Workspace's current history entry is the Package it showed before Restart.
    await vi.waitFor(() => { expect(shell.route()).toEqual({ kind: "package-instance", instance: packageKey }); });
    workspaceMenuItem(frame, '[data-workspace-index="1"]').click();
    await Promise.all(publications);
    await vi.waitFor(() => { expect(control(frame, "[data-workspace-menu-button]").textContent).toContain("Other"); });
    control(frame, "[data-workspace-settings]").click();
    await vi.waitFor(() => { expect(shell.route()).toEqual({ kind: "workspace-settings", workspaceId: otherWorkspace.id }); });
    workspaceMenuItem(frame, "[data-workspace-add]").click();
    await vi.waitFor(() => { expect(screen.innerHTML).toContain('id="create-workspace"'); });
    expect(shell.route()).toEqual({ kind: "workspace-chooser" });
  } finally {
    controller.dispose();
    updates.detach();
  }
});

// Verifies: TEAM.SYS.SHELL-R02, TEAM.SYS.SHELL-R05
it("application Updating synchronously removes frames and fences late ordinary snapshots and navigation", async () => {
  const { shell, frame, calls } = harness();
  await shell.updateWorkspace(model());
  await shell.navigate({ kind: "package-instance", instance: packageKey });
  frame.packageMount.innerHTML = "<iframe></iframe>";
  const pending = shell.updateWorkspace(model());
  shell.setApplicationUpdating(true);
  expect(frame.packageMount.innerHTML).toBe("");
  await pending;
  shell.updatePackages(packages);
  await shell.updateWorkspace(model());
  await shell.navigate({ kind: "package-instance", instance: privatePackageKey });
  expect(frame.toolbar.innerHTML).toBe("");
  expect(frame.toolbar.hidden).toBe(true);
  expect(frame.packageMount.hidden).toBe(true);
  expect(calls).toContain("blocked:true");
  expect(calls).not.toContain(`mount:${privatePackageKey.packageIdentity}`);
  shell.setApplicationUpdating(false);
  expect(calls).toContain("blocked:false");
});

class ManagementRegion extends Region {
  public focusedSelector: string | null = null;
  private readonly controls = new Map<string, TestControl>();

  public control(key: string): TestControl {
    let control = this.controls.get(key);
    if (!control) {
      control = new TestControl();
      this.controls.set(key, control);
    }
    return control;
  }

  public querySelector(selector: string): (TestControl & { focus(): void }) | null {
    if (selector === "[data-package-install-focus]" || selector === '[data-package-install-action="open"]') {
      return Object.assign(new TestControl(), { focus: () => { this.focusedSelector = selector; } });
    }
    return null;
  }

  public querySelectorAll(selector: string): readonly TestControl[] {
    if (selector === "[data-package-install-action]") {
      return [...this.innerHTML.matchAll(/data-package-install-action="([a-z-]+)"/g)].map(([, action]) => {
        const control = this.control(`install:${action}`);
        control.dataset.packageInstallAction = action!;
        return control;
      });
    }
    if (selector === "[data-package-registration-action]") {
      return [...this.innerHTML.matchAll(/data-package-registration-action="([a-z-]+)" data-package-registration-index="(\d+)"/g)].map(([, action, index]) => {
        const control = this.control(`registration:${action}:${index}`);
        control.dataset.packageRegistrationAction = action!;
        control.dataset.packageRegistrationIndex = index!;
        return control;
      });
    }
    return [];
  }
}

describe("Add and manage Personal Packages from the Workspace page", () => {
  const refusedRegistration = {
    directory: "/Users/person/Packages/broken",
    expectedIdentity: "com.example.broken",
    override: false,
    tier: "personal" as const,
    status: { kind: "refused" as const, code: "artifact_changed" },
  };

  it("puts the + beside the Package Instances title, and the flow above the Packages with a close icon in place of Cancel", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });
    const html = test.frame.shellScreen.innerHTML;
    expect(html).toContain('<h2 id="package-instances-heading">Package Instances</h2><button type="button" class="package-add" data-package-install-action="open"');
    expect(html).not.toContain(">Add Personal Package</button>");
  });

  it("opens the add flow from +, previews, and installs only after Trust and install", async () => {
    const screen = new ManagementRegion();
    const calls: string[] = [];
    const test = harness(screen as unknown as HTMLElement, {}, undefined, {}, undefined, unusedPackageManagement(calls));
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.control("install:open").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Choose folder"));
    expect(screen.focusedSelector).toBe("[data-package-install-focus]");
    screen.control("install:choose").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Preview: Agent"));
    screen.control("install:continue").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Trust and install"));
    expect(calls).toEqual(["choose", "inspect:/Users/person/Packages/agent"]);

    screen.control("install:trust").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Installed on this device. It appears in all your Workspaces."));
    expect(calls.at(-1)).toBe("install");
  });

  it("lists refused Personal registrations with Reload and Remove, and Remove keeps data", async () => {
    const screen = new ManagementRegion();
    const calls: string[] = [];
    const withRefused = { ...packages, registrations: [refusedRegistration] };
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => withRefused }, undefined, {}, undefined, unusedPackageManagement(calls));
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(withRefused);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    expect(screen.innerHTML).toContain("com.example.broken");
    expect(screen.innerHTML).toContain("A file changed after the manifest was written.");
    expect(screen.innerHTML).toContain('aria-label="Reload com.example.broken"');
    expect(screen.innerHTML).toContain('aria-label="Remove com.example.broken"');

    screen.control("registration:reload:0").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Reloaded."));
    expect(calls).toEqual(["reload:com.example.broken"]);

    screen.control("registration:remove:0").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Its data stays on this device"));
    screen.control("registration:confirm-remove:0").click();
    await vi.waitFor(() => expect(calls.at(-1)).toBe("remove:com.example.broken"));
  });
});

/** A region whose controls are found by their data attributes in the rendered HTML. */
class AttributeRegion extends Region {
  public focusedSelector: string | null = null;
  private readonly controls = new Map<string, TestControl>();

  public control(attribute: string, value: string): TestControl {
    const key = `${attribute}=${value}`;
    let control = this.controls.get(key);
    if (!control) {
      control = new TestControl();
      control.dataset[camel(attribute)] = value;
      this.controls.set(key, control);
    }
    return control;
  }

  public querySelector(selector: string): (TestControl & { focus(): void }) | null {
    const valued = /^\[(data-[a-z-]+)="([^"]*)"\]$/.exec(selector);
    const found = valued
      ? this.querySelectorAll(`[${valued[1]}]`).find((control) => control.dataset[camel(valued[1]!)] === valued[2])
      : this.querySelectorAll(selector)[0];
    if (!found) return null;
    return Object.assign(found, { focus: () => { this.focusedSelector = selector; } });
  }

  public querySelectorAll(selector: string): readonly TestControl[] {
    const attribute = /^\[(data-[a-z-]+)\]$/.exec(selector)?.[1];
    if (!attribute) return [];
    return [...this.innerHTML.matchAll(new RegExp(`${attribute}(?:="([^"]*)")?[ >]`, "g"))]
      .map(([, value]) => this.control(attribute, value ?? ""));
  }
}

function camel(attribute: string): string {
  return attribute.replace(/^data-/, "").replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

describe("Package page route", () => {
  const personal = {
    ...packages,
    instances: [packages.instances[0]!, { ...packages.instances[1]!, lifecycle: "active" as const }],
    registrations: [{
      directory: "/Users/person/Packages/private",
      expectedIdentity: privatePackageKey.packageIdentity,
      override: false,
      tier: "personal" as const,
      status: { kind: "admitted" as const },
    }],
  };

  it("opens from a Package row on the Workspace page, with no back control", async () => {
    const screen = new AttributeRegion();
    const calls: string[] = [];
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => personal }, undefined, {}, undefined, unusedPackageManagement(calls));
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(personal);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });
    expect(screen.innerHTML).toContain('data-package-page-index="1" aria-label="About Private One">Private One</button></h3>');

    screen.control("data-package-page-index", "1").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({
      kind: "package-page", workspaceId: workspace.id, packageIdentity: privatePackageKey.packageIdentity,
    }));
    await vi.waitFor(() => expect(screen.innerHTML).toContain("<dt>Package folder</dt><dd>/Users/person/Packages/private</dd>"));
    expect(screen.focusedSelector).toBe("[data-package-page-focus]");
    expect(calls).toContain("authoring-catalog");
    expect(screen.innerHTML).toContain('data-package-page-action="restart"');

    screen.control("data-package-page-action", "restart").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Restarted Private One in this Workspace."));
    expect(calls).toContain(`restart-package:${privatePackageKey.packageIdentity}`);
    screen.control("data-package-page-action", "pause").click();
    await vi.waitFor(() => expect(test.calls).toContain(`suspend:${privatePackageKey.packageIdentity}`));

    expect(screen.innerHTML).not.toContain("data-package-page-back");
    expect(screen.innerHTML).not.toContain("Back to");
  });

  it("opens the Package UI from the launcher, which has no About rows", async () => {
    const test = harness(new AttributeRegion() as unknown as HTMLElement);
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    expect(launcherLabels(test.frame).some((label) => label.includes("About"))).toBe(false);

    const input = control(test.frame, '[role="combobox"]') as HTMLInputElement;
    input.focus();
    test.frame.toolbar.querySelector<HTMLElement>('[role="option"]')!.click();
    await vi.waitFor(() => expect(test.calls).toContain("mount:com.example.one"));
    expect(test.shell.route()).toEqual({ kind: "package-instance", instance: packageKey });
    expect(test.frame.shellScreen.hidden).toBe(true);
    expect(test.frame.packageMount.hidden).toBe(false);
  });

  it("returns to the Workspace page after Remove, which says the data is kept", async () => {
    const screen = new AttributeRegion();
    const calls: string[] = [];
    let current: PackageHostSnapshot = personal;
    const management = unusedPackageManagement(calls);
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => current }, undefined, {}, undefined, {
      ...management,
      remove: async (identity) => {
        calls.push(`remove:${identity}`);
        current = { ...packages, instances: [packages.instances[0]!], registrations: [] };
        return { revision: 2, restartRequired: false };
      },
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(personal);
    await test.shell.navigate({ kind: "package-page", workspaceId: workspace.id, packageIdentity: privatePackageKey.packageIdentity });

    screen.control("data-package-page-action", "remove").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Its data stays on this device"));
    screen.control("data-package-page-action", "confirm-remove").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" }));
    expect(calls).toContain(`remove:${privatePackageKey.packageIdentity}`);
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Removed. Its data stays on this device"));
  });

  it("opens a refused registration's page from its row", async () => {
    const screen = new AttributeRegion();
    const refused = {
      ...packages,
      registrations: [{
        directory: "/Users/person/Packages/broken",
        expectedIdentity: "com.example.broken",
        override: false,
        tier: "personal" as const,
        status: { kind: "refused" as const, code: "artifact_changed" },
      }],
    };
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => refused });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(refused);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.control("data-package-registration-page", "0").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("It could not start: A file changed after the manifest was written."));
    expect(test.shell.route()).toEqual({ kind: "package-page", workspaceId: workspace.id, packageIdentity: "com.example.broken" });
  });
});

describe("Package page Configuration tab", () => {
  const declaring: PackageHostSnapshot = {
    ...packages,
    packages: packages.packages.map((entry) => entry.identity === packageKey.packageIdentity ? { ...entry, views: ["settings"] } : entry),
  };
  const page: ShellRoute = { kind: "package-page", workspaceId: workspace.id, packageIdentity: packageKey.packageIdentity };
  const configuration: ShellRoute = { ...page, tab: "configuration" };
  const mountAttributes = (test: ReturnType<typeof harness>): Map<string, string> =>
    (test.frame.packageMount as unknown as Region).attributes;

  it("fences Configuration and late navigation during Updating, then restores the settings view", async () => {
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    const pending = test.shell.navigate(configuration);
    test.shell.setApplicationUpdating(true);
    await pending;
    test.shell.updatePackages({ ...declaring, revision: declaring.revision + 1 });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    for (const region of Object.values(test.frame)) {
      expect(region.innerHTML).toBe("");
      expect(region.hidden).toBe(true);
    }
    expect(test.shell.route()).toEqual(configuration);
    test.shell.setApplicationUpdating(false);
    await vi.waitFor(() => expect(test.frame.shellScreen.innerHTML).toContain("data-package-page-tab=\"configuration\""));
    expect(test.frame.toolbar.hidden).toBe(false);
    expect(control(test.frame, "[data-workspace-menu-button]").textContent).toContain(workspace.name);
    expect(test.frame.packageMount.hidden).toBe(false);
    expect(mountAttributes(test).get("data-placement")).toBe("package-page");
    expect(test.calls.at(-1)).toBe("mount:com.example.one:settings");
  });

  it("mounts the settings view below the page header and tabs, and unmounts it for About", async () => {
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate(page);
    await vi.waitFor(() => expect(screen.innerHTML).toContain(">Details</h2>"));
    expect(screen.innerHTML).toContain('data-package-page-tab="configuration">Configuration</button>');
    expect(test.frame.packageMount.hidden).toBe(true);

    screen.control("data-package-page-tab", "configuration").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual(configuration));
    await vi.waitFor(() => expect(test.calls).toContain("mount:com.example.one:settings"));
    await vi.waitFor(() => expect(screen.focusedSelector).toBe('[data-package-page-tab="configuration"]'));
    // The page header and tabs stay; the settings view is the tab panel below them.
    expect(test.frame.shellScreen.hidden).toBe(false);
    expect(test.frame.packageMount.hidden).toBe(false);
    expect(screen.innerHTML).toContain('aria-selected="true" tabindex="0" data-package-page-tab="configuration"');
    expect(screen.innerHTML).toContain('data-package-page-focus>One</h1>');
    expect(screen.innerHTML).not.toContain(">Details</h2>");
    expect(screen.innerHTML).not.toContain("Back to");
    expect(mountAttributes(test).get("data-placement")).toBe("package-page");
    expect(mountAttributes(test).get("role")).toBe("tabpanel");
    expect(mountAttributes(test).get("aria-labelledby")).toBe("package-page-tab-configuration");
    expect(screen.focusedSelector).toBe('[data-package-page-tab="configuration"]');

    screen.control("data-package-page-tab", "about").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain(">Details</h2>"));
    expect(test.shell.route()).toEqual(page);
    expect(test.calls.at(-1)).toBe("unmount");
    expect(test.frame.packageMount.hidden).toBe(true);
    expect(mountAttributes(test).get("data-placement")).toBeUndefined();
    expect(mountAttributes(test).get("aria-label")).toBe("Package interface");
    expect(screen.innerHTML).toContain(">Details</h2>");

    // Switching back mounts the settings view again.
    screen.control("data-package-page-tab", "configuration").click();
    await vi.waitFor(() => expect(test.calls.filter((call) => call === "mount:com.example.one:settings")).toHaveLength(2));
  });

  it("keeps the settings view when About is selected and Configuration again before the unmount finishes", async () => {
    let finishUnmount: () => void = () => undefined;
    let deferring = false;
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement, {
      refresh: async () => declaring,
      hide: () => deferring ? new Promise<void>((resolve) => { finishUnmount = resolve; }) : Promise.resolve(),
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate(configuration);
    expect(test.frame.packageMount.hidden).toBe(false);

    deferring = true;
    const about = test.shell.navigate(page);
    deferring = false;
    await test.shell.navigate(configuration);
    finishUnmount();
    await about;

    expect(test.shell.route()).toEqual(configuration);
    expect(test.frame.packageMount.hidden).toBe(false);
    expect(test.frame.shellScreen.hidden).toBe(false);
    expect(mountAttributes(test).get("data-placement")).toBe("package-page");
  });

  it("leaves Configuration for About when the unmount fails", async () => {
    let failing = false;
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement, {
      refresh: async () => declaring,
      hide: async () => { if (failing) throw new Error("unmount was not acknowledged"); },
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate(configuration);

    failing = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(test.shell.navigate(page)).resolves.toBeUndefined();
      // The failure is not swallowed silently: its reason is logged, without a payload.
      expect(warn).toHaveBeenCalledWith("Package UI unmount cleanup failed", { reason: "unmount was not acknowledged" });
    } finally {
      warn.mockRestore();
    }
    expect(test.shell.route()).toEqual(page);
    expect(test.frame.packageMount.hidden).toBe(true);
    expect(test.frame.shellScreen.hidden).toBe(false);
    expect(mountAttributes(test).get("data-placement")).toBeUndefined();
    await vi.waitFor(() => expect(screen.innerHTML).toContain(">Details</h2>"));
  });

  it("moves between tabs with the arrow keys", async () => {
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate(page);

    screen.control("data-package-page-tabs", "").press("ArrowRight");
    await vi.waitFor(() => expect(test.shell.route()).toEqual(configuration));
    screen.control("data-package-page-tabs", "").press("Home");
    await vi.waitFor(() => expect(test.shell.route()).toEqual(page));
    await vi.waitFor(() => expect(screen.focusedSelector).toBe('[data-package-page-tab="about"]'));
  });

  it("unmounts the settings view when the person leaves the page", async () => {
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate(configuration);
    expect(test.calls).toEqual(["mount:com.example.one:settings"]);

    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    expect(test.calls.at(-1)).toBe("unmount");
    expect(test.frame.packageMount.hidden).toBe(true);

    // The sidebar still opens the main view, in the whole pane.
    await test.shell.navigate(configuration);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    expect(test.calls.at(-1)).toBe("mount:com.example.one");
    expect(mountAttributes(test).get("data-placement")).toBeUndefined();
    expect(test.frame.shellScreen.hidden).toBe(true);
  });

  it("unmounts the settings view when the active Workspace switches", async () => {
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate(configuration);
    await test.shell.updateWorkspace(model(otherWorkspace.id));
    expect(test.calls.at(-1)).toBe("unmount");
    expect(test.frame.packageMount.hidden).toBe(true);
  });

  it("explains unavailable Configuration and mounts nothing for a Package that declares no settings view", async () => {
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement);
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(packages);
    await test.shell.navigate(configuration);
    expect(test.shell.route()).toEqual(configuration);
    await vi.waitFor(() => expect(screen.innerHTML).toContain("Configuration is unavailable"));
    expect(screen.innerHTML).not.toContain("Capabilities and Ports");
    expect(test.calls).not.toContain("mount:com.example.one:settings");
    expect(test.frame.packageMount.hidden).toBe(true);
  });

  it("closes Configuration when the Instance leaves this Workspace", async () => {
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate(configuration);
    test.shell.updatePackages({
      ...declaring,
      revision: declaring.revision + 1,
      instances: declaring.instances.filter(({ key }) => key.packageIdentity !== packageKey.packageIdentity || key.workspaceId !== workspace.id),
    });
    await vi.waitFor(() => expect(test.frame.shellScreen.innerHTML).toContain("Configuration is unavailable"));
    expect(test.shell.route()).toEqual(configuration);
    expect(test.calls.at(-1)).toBe("unmount");
    await vi.waitFor(() => expect(test.frame.packageMount.hidden).toBe(true));
  });
});

describe("Packages section messages on the Workspace page", () => {
  const refused = {
    ...packages,
    registrations: [{
      directory: "/Users/person/Packages/broken",
      expectedIdentity: "com.example.broken",
      override: false,
      tier: "personal" as const,
      status: { kind: "refused" as const, code: "artifact_changed" },
    }],
  };

  it("shows a result at the top of the Packages group, and hides a success after five seconds", async () => {
    const screen = new ManagementRegion();
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => refused });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(refused);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });
    expect(screen.innerHTML).not.toContain("status-message");

    screen.control("registration:reload:0").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain("<p>com.example.broken: Reloaded.</p>"));
    const packagesGroup = screen.innerHTML.slice(screen.innerHTML.indexOf('id="package-instances-heading"'));
    expect(packagesGroup.indexOf("Reloaded.")).toBeGreaterThan(-1);
    expect(packagesGroup.indexOf("Reloaded.")).toBeLessThan(packagesGroup.indexOf("package-instance-list"));
    // The + beside the group title opens the flow, which then shows above the Packages and hides the +.
    const plus = 'class="package-add" data-package-install-action="open" aria-label="Add Personal Package"';
    const group = screen.innerHTML.slice(screen.innerHTML.lastIndexOf("<section", screen.innerHTML.indexOf('id="package-instances-heading"')));
    expect(group.indexOf(plus)).toBeGreaterThan(-1);
    expect(group.indexOf(plus)).toBeLessThan(group.indexOf("package-instance-list"));
    expect(screen.innerHTML).not.toContain(">Add Personal Package</button>");
    test.timers.advance(STATUS_MESSAGE_HIDE_MS);
    expect(screen.innerHTML).not.toContain("Reloaded.");
    expect(screen.innerHTML).not.toContain("status-message");
  });

  it("keeps an error until the person dismisses it", async () => {
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => refused }, undefined, {}, undefined, {
      ...unusedPackageManagement(),
      reload: async () => { throw { code: "artifact_missing" }; },
    });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(refused);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });

    screen.control("data-package-registration-action", "reload").dataset.packageRegistrationIndex = "0";
    screen.control("data-package-registration-action", "reload").click();
    await vi.waitFor(() => expect(screen.innerHTML).toContain('role="alert" aria-live="assertive"><p>com.example.broken: A file the manifest lists is missing.'));
    test.timers.advance(STATUS_MESSAGE_HIDE_MS * 10);
    expect(screen.innerHTML).toContain("A file the manifest lists is missing.");

    screen.control("data-package-message-dismiss", "").click();
    expect(screen.innerHTML).not.toContain("A file the manifest lists is missing.");
  });
});

describe("mount-bound own-Package settings navigation", () => {
  const declaring: PackageHostSnapshot = {
    ...packages,
    packages: packages.packages.map((entry) => entry.identity === packageKey.packageIdentity ? { ...entry, views: ["settings"] } : entry),
  };
  const origin = () => ({ instance: packageKey, processGeneration: 414, isCurrent: () => true });
  const destination: ShellRoute = { kind: "package-page", workspaceId: workspace.id, packageIdentity: packageKey.packageIdentity, tab: "configuration" };

  it("routes only the current own mount through one real Configuration mount and Shell header/focus", async () => {
    const screen = new AttributeRegion();
    const test = harness(screen as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    expect(test.shell.canOpenPackageSettings(origin())).toBe(true);
    await test.shell.openPackageSettings(origin());
    expect(test.shell.route()).toEqual(destination);
    expect(test.calls.filter((call) => call === "mount:com.example.one:settings")).toEqual(["mount:com.example.one:settings"]);
    expect(screen.innerHTML).toContain('data-package-page-tab="configuration"');
    expect(screen.focusedSelector).toBe("[data-package-page-focus]");
    expect(test.shell.canOpenPackageSettings(origin())).toBe(false);
  });

  it("refuses stale generation, retired mounts, foreign Workspace and update-gated origins", async () => {
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: async () => declaring });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    for (const invalid of [
      { ...origin(), processGeneration: 413 },
      { ...origin(), isCurrent: () => false },
      { ...origin(), instance: { ...packageKey, workspaceId: otherWorkspace.id } },
    ]) {
      expect(test.shell.canOpenPackageSettings(invalid)).toBe(false);
      await test.shell.openPackageSettings(invalid);
    }
    test.shell.setApplicationUpdating(true);
    await test.shell.openPackageSettings(origin());
    expect(test.calls).not.toContain("mount:com.example.one:settings");
  });

  it("rechecks after refresh and cannot route a later Workspace or replaced generation", async () => {
    let finish: ((snapshot: PackageHostSnapshot) => void) | undefined;
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: () => new Promise((resolve) => { finish = resolve; }) });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    const pending = test.shell.openPackageSettings(origin());
    await test.shell.updateWorkspace(model(otherWorkspace.id));
    finish?.(declaring);
    await pending;
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: otherWorkspace.id });
    await test.shell.updateWorkspace(model());
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    const replaced = test.shell.openPackageSettings(origin());
    finish?.({ ...declaring, revision: declaring.revision + 1, instances: declaring.instances.map((entry) => ({ ...entry, processGeneration: 999 })) });
    await replaced;
    expect(test.calls).not.toContain("mount:com.example.one:settings");
  });

  it.each(["retired", "updating"])("revokes a pending refresh when %s", async (reason) => {
    let current = true;
    let finish: ((snapshot: PackageHostSnapshot) => void) | undefined;
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: () => new Promise((resolve) => { finish = resolve; }) });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    const pending = test.shell.openPackageSettings({ ...origin(), isCurrent: () => current });
    if (reason === "retired") current = false;
    else test.shell.setApplicationUpdating(true);
    finish?.(declaring);
    await pending;
    expect(test.calls).not.toContain("mount:com.example.one:settings");
  });

  it("explains a destination that disappeared after it was offered but before dispatch", async () => {
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: async () => packages });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    expect(test.shell.canOpenPackageSettings(origin())).toBe(true);
    test.shell.updatePackages({ ...packages, revision: packages.revision + 1 });
    await test.shell.openPackageSettings(origin());
    expect(test.shell.route()).toEqual(destination);
    expect(test.frame.shellScreen.innerHTML).toContain("Configuration is unavailable");
    expect(test.calls).not.toContain("mount:com.example.one:settings");
  });

  it.each(["settings", "instance", "suspended", "snapshot"])("explains unavailable %s without silent About fallback", async (missing) => {
    const unavailable: PackageHostSnapshot = {
      ...declaring, revision: declaring.revision + 1,
      ...(missing === "settings" ? { packages: packages.packages } : {}),
      ...(missing === "instance" ? { instances: [] } : {}),
      ...(missing === "suspended" ? { instances: declaring.instances.map((entry) => ({ ...entry, lifecycle: "suspended" as const })) } : {}),
    };
    const test = harness(new AttributeRegion() as unknown as HTMLElement, { refresh: async () => {
      if (missing === "snapshot") throw new Error("unavailable");
      return unavailable;
    } });
    await test.shell.updateWorkspace(model());
    test.shell.updatePackages(declaring);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    await test.shell.openPackageSettings(origin());
    expect(test.shell.route()).toEqual(destination);
    expect(test.frame.shellScreen.innerHTML).toContain("Configuration is unavailable");
    expect(test.frame.shellScreen.innerHTML).not.toContain("Capabilities and Ports");
    expect(test.calls).not.toContain("mount:com.example.one:settings");
    expect(test.frame.packageMount.hidden).toBe(true);
  });
});

describe("Package Internal Links", () => {
  const origin = (current = true) => ({ instance: packageKey, processGeneration: 414, tier: "team" as const, view: "main" as const, isCurrent: () => current });
  const resource = { target: { segments: ["widgets", "one"] }, label: "Widget [one]" };
  it("copies from the selected live mount with loader authority, then clears on replacement and departure", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource(origin(), resource);
    expect(control(test.frame, "[data-copy-link]").getAttribute("aria-label")).toBe("Copy link");
    expect(await test.shell.copyCurrentLink()).toEqual({ ok: true });
    expect(test.calls).toContain("copy:[Widget \\[one\\]](cloudless://com.example.one.team/widgets/one)");
    expect(test.frame.notifications?.innerHTML).not.toContain("Link copied.");
    expect(test.frame.notifications?.innerHTML).not.toContain('role="alert"');
    await test.shell.followPackageLink(origin(), "cloudless://com.example.one.team/widgets/two");
    expect(test.calls).toContain("resource:com.example.one:414:widgets/two");
    // Until the Package reports the followed resource, nothing names it: Copy link copies the root.
    expect(await test.shell.copyCurrentLink()).toEqual({ ok: true });
    expect(test.calls.at(-1)).toBe("copy:[One](cloudless://com.example.one.team/)");
    test.shell.reportCurrentResource(origin(false), resource);
    expect(await test.shell.copyCurrentLink()).toEqual({ ok: true });
    expect(test.calls.at(-1)).toBe("copy:[One](cloudless://com.example.one.team/)");
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    test.shell.reportCurrentResource(origin(), resource);
    // A Package report cannot reach a Shell page, whose own address is what Copy link copies.
    expect(await test.shell.copyCurrentLink()).toEqual({ ok: true });
    expect(test.calls.at(-1)).toBe("copy:[Workspace settings](cloudless://shell/settings)");
  });
  it("uses loader tier for copying even when an earlier snapshot says Team", async () => {
    const test = harness(); await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource({ ...origin(), tier: "personal" }, resource);
    await test.shell.copyCurrentLink();
    expect(test.calls).toContain("copy:[Widget \\[one\\]](cloudless://com.example.one.personal/widgets/one)");
  });
  it("opens Configuration management without settings, has no link to copy while it is unavailable, and keeps About available", async () => {
    const test = harness(); await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    await test.shell.followPackageLink(origin(), "cloudless://com.example.one.team/_/configuration");
    expect(test.shell.route()).toEqual({ kind: "package-page", ...packageKey, tab: "configuration" });
    expect(test.frame.shellScreen.innerHTML).toContain('id="package-page-panel-configuration"');
    expect(test.frame.shellScreen.innerHTML).toContain("This Workspace");
    expect(test.calls).not.toContain("mount:com.example.one:settings");
    expect(test.frame.shellScreen.innerHTML).toContain("Configuration is unavailable");
    expect(await test.shell.copyCurrentLink()).toEqual({ ok: false, error: "No resource selected" });
    expect(test.calls.some((call) => call.startsWith("copy:"))).toBe(false);
    await test.shell.navigate({ kind: "package-page", ...packageKey });
    await test.shell.copyCurrentLink();
    expect(test.calls).toContain("copy:[One — About](cloudless://com.example.one.team/_/about)");
  });
  it("reports clipboard refusal accessibly and suppresses late success after a Workspace switch", async () => {
    let finish!: () => void;
    let rejectCopy = true;
    const test = harness(undefined, { copy: async () => {
      if (rejectCopy) throw new Error("permission denied");
      await new Promise<void>((resolve) => { finish = resolve; });
    } });
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource(origin(), resource);
    expect((await test.shell.copyCurrentLink()).ok).toBe(false);
    expect(test.frame.notifications?.innerHTML).toContain('role="alert"');
    rejectCopy = false;
    const copying = test.shell.copyCurrentLink();
    await test.shell.updateWorkspace(model(otherWorkspace.id));
    finish(); expect((await copying).ok).toBe(false);
    expect(test.frame.notifications?.innerHTML).not.toContain("Link copied.");
  });
  it("rejects old generation and update-gated reports and follows", async () => {
    const test = harness(); await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource(origin(), resource);
    test.shell.updatePackages({ ...packages, instances: [{ ...packages.instances[0]!, processGeneration: 415 }] });
    // The replaced mount's resource is gone; what is left to copy is the Package root.
    expect((await test.shell.copyCurrentLink()).ok).toBe(true);
    expect(test.calls.at(-1)).toBe("copy:[One](cloudless://com.example.one.team/)");
    await test.shell.followPackageLink(origin(), "cloudless://com.example.one.team/widgets/two");
    expect(test.calls.some((call) => call.startsWith("resource:"))).toBe(false);
    test.shell.setApplicationUpdating(true);
    test.shell.reportCurrentResource({ ...origin(), processGeneration: 415 }, resource);
    expect((await test.shell.copyCurrentLink()).ok).toBe(false);
  });
});
it("checks a Configuration link's expected tier at mount and copies live settings with loader tier", async () => {
  const declared = { ...packages, packages: packages.packages.map((entry) => ({ ...entry, views: ["settings" as const] })) };
  const test = harness(undefined, { refresh: async () => declared });
  await test.shell.updateWorkspace(model()); test.shell.updatePackages(declared);
  await test.shell.navigate({ kind: "package-instance", instance: packageKey });
  const origin = { instance: packageKey, processGeneration: 414, tier: "team" as const, view: "main" as const, isCurrent: () => true };
  await test.shell.followPackageLink(origin, "cloudless://com.example.one.team/_/configuration");
  expect(test.calls).toContain("expected-tier:team");
  // An ordinary Configuration selection can obtain a newer actual tier from the Host.
  await test.shell.navigate({ kind: "package-page", ...packageKey, tab: "configuration" });
  test.shell.packageLinkOpened({ ...origin, tier: "personal", view: "settings" });
  await test.shell.copyCurrentLink();
  expect(test.calls).toContain("copy:[One — Configuration](cloudless://com.example.one.personal/_/configuration)");
});

describe("Shell addresses and per-Workspace history (ADR 0055)", () => {
  const origin = (current = true) => ({ instance: packageKey, processGeneration: 414, tier: "team" as const, view: "main" as const, isCurrent: () => current });
  const resource = { target: { segments: ["widgets", "one"] }, label: "Widget one" };
  const addresses = (shell: Shell): readonly string[] => shell.history().entries.map(({ address }) => address);
  const ROOT = "cloudless://com.example.one.team/";
  const WIDGET = "cloudless://com.example.one.team/widgets/one";

  it("opens Home at start and on a switch to a Workspace with no history", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id });
    expect(test.frame.shellScreen.innerHTML).toContain('aria-labelledby="home-heading"');
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home"]);
    await test.shell.updateWorkspace(model(otherWorkspace.id));
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: otherWorkspace.id });
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home"]);
  });

  it("records Shell navigation and a launched Package as one entry once it reports its restored selection", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings", ROOT]);
    expect(test.shell.history().entries.at(-1)).toEqual({ address: ROOT, label: "One", packageName: "One", tier: "team" });
    test.shell.reportCurrentResource(origin(), resource);
    test.shell.reportCurrentResource(origin(), resource);
    test.shell.reportCurrentResource(origin(), null);
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings", WIDGET]);
    test.shell.reportCurrentResource(origin(), { target: { segments: ["widgets", "two"] }, label: "Widget two" });
    expect(addresses(test.shell).at(-1)).toBe("cloudless://com.example.one.team/widgets/two");
    expect(test.shell.history().index).toBe(3);
    // Reports from a stale mount never reach history.
    test.shell.reportCurrentResource(origin(false), { target: { segments: ["widgets", "three"] }, label: "Widget three" });
    expect(addresses(test.shell)).toHaveLength(4);
  });

  it("restores a Workspace's current entry through the follow path on a switch, without recording it", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource(origin(), resource);
    await test.shell.updateWorkspace(model(otherWorkspace.id));
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: otherWorkspace.id });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: otherWorkspace.id });
    test.calls.length = 0;
    await test.shell.updateWorkspace(model());
    await vi.waitFor(() => expect(test.calls).toContain("resource:com.example.one:414:widgets/one"));
    expect(test.shell.route()).toEqual({ kind: "package-instance", instance: packageKey });
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", WIDGET]);
    await test.shell.updateWorkspace(model(otherWorkspace.id));
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: otherWorkspace.id });
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings"]);
  });

  it("goes Back and Forward by replaying entries, without recording them", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource(origin(), resource);
    await test.shell.back();
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id });
    expect(test.shell.history().index).toBe(1);
    await test.shell.back();
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id });
    expect(await test.shell.back()).toBe(false);
    test.calls.length = 0;
    await test.shell.goToHistory(2);
    await vi.waitFor(() => expect(test.calls).toContain("resource:com.example.one:414:widgets/one"));
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings", WIDGET]);
    expect(test.shell.history().index).toBe(2);
    expect(test.shell.recentHistory().map(({ address }) => address)).toEqual([WIDGET, "cloudless://shell/home", "cloudless://shell/settings"]);
  });

  it("keeps the index when a replayed Package is no longer available", async () => {
    let snapshot = packages;
    const test = harness(undefined, { refresh: async () => snapshot });
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource(origin(), resource);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    snapshot = { ...packages, instances: packages.instances.filter(({ key }) => key !== packageKey) };
    await test.shell.back();
    await vi.waitFor(() => expect(test.frame.notifications?.innerHTML).toContain("This Package is unavailable."));
    expect(test.shell.history().index).toBe(1);
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", WIDGET, "cloudless://shell/settings"]);
    await test.shell.forward();
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id });
  });

  it("opens a Package root as a plain select with no target, and fails a wrong-tier root explicitly", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.openAddress(`[One](${ROOT})`);
    expect(test.shell.route()).toEqual({ kind: "package-instance", instance: packageKey });
    expect(test.calls).toContain("expected-tier:team");
    expect(test.calls).toContain("mount:com.example.one");
    expect(test.calls.some((call) => call.startsWith("resource:"))).toBe(false);
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", ROOT]);
    await test.shell.openAddress("cloudless://com.example.one.personal/");
    expect(test.frame.notifications?.innerHTML).toContain("This link addresses a different Package admission tier.");
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", ROOT]);
  });

  it("opens Shell addresses from the address input and from Package links, and fails unknown ones explicitly", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.openAddress("<cloudless://shell/settings/members>");
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(addresses(test.shell).at(-1)).toBe("cloudless://shell/settings/members");
    await test.shell.openAddress("cloudless://shell/settings/unknown");
    expect(test.frame.notifications?.innerHTML).toContain("Unsupported Shell page link.");
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    await test.shell.openAddress("not a link");
    expect(test.frame.notifications?.innerHTML).toContain("Invalid Internal Link.");
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    await test.shell.followPackageLink(origin(), "cloudless://shell/home");
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id });
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings/members", ROOT, "cloudless://shell/home"]);
  });

  it("does not record the replay after an application update or a Configuration loss", async () => {
    const declared = { ...packages, packages: packages.packages.map((entry) => ({ ...entry, views: ["settings" as const] })) };
    const test = harness(undefined, { refresh: async () => declared });
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(declared);
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    test.shell.reportCurrentResource(origin(), resource);
    test.shell.setApplicationUpdating(true);
    test.shell.setApplicationUpdating(false);
    await vi.waitFor(() => expect(test.calls.filter((call) => call === "mount:com.example.one")).toHaveLength(2));
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", WIDGET]);
    await test.shell.navigate({ kind: "package-page", ...packageKey, tab: "configuration" });
    expect(addresses(test.shell).at(-1)).toBe("cloudless://com.example.one.team/_/configuration");
    const before = test.shell.history();
    test.shell.updatePackages(packages);
    await vi.waitFor(() => expect(test.frame.shellScreen.innerHTML).toContain("Configuration is unavailable"));
    expect(test.shell.history()).toEqual(before);
  });
});

describe("Toolbar chrome (ADR 0055)", () => {
  const origin = { instance: packageKey, processGeneration: 414, tier: "team" as const, view: "main" as const, isCurrent: () => true };
  const resource = { target: { segments: ["widgets", "one"] }, label: "Widget one" };

  /** Copies through the toolbar button and returns what reached the clipboard, or null when it is disabled. */
  async function copyFromToolbar(test: ReturnType<typeof harness>): Promise<string | null> {
    const button = control(test.frame, "[data-copy-link]");
    if (button.getAttribute("aria-disabled") === "true") return null;
    const before = test.calls.length;
    button.click();
    await vi.waitFor(() => expect(test.calls.length).toBeGreaterThan(before));
    return test.calls.at(-1)!.replace(/^copy:/u, "");
  }

  it("copies what the address bar shows: resource, Package root, Shell page and Package page; disabled on the chooser, unavailable Configuration and an unknown Package", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    const cases: readonly [() => Promise<void>, string | null, string | null][] = [
      [async () => undefined, "[Home](cloudless://shell/home)", "cloudless://shell/home"],
      [() => test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" }), "[Workspace settings — Members](cloudless://shell/settings/members)", "cloudless://shell/settings/members"],
      [() => test.shell.navigate({ kind: "package-instance", instance: packageKey }), "[One](cloudless://com.example.one.team/)", "cloudless://com.example.one.team/"],
      [async () => { test.shell.reportCurrentResource(origin, resource); }, "[Widget one](cloudless://com.example.one.team/widgets/one)", "cloudless://com.example.one.team/widgets/one"],
      [() => test.shell.navigate({ kind: "package-page", ...packageKey }), "[One — About](cloudless://com.example.one.team/_/about)", "cloudless://com.example.one.team/_/about"],
      // One declares no settings view, so its Configuration page says it is unavailable and has nothing to copy.
      [() => test.shell.navigate({ kind: "package-page", ...packageKey, tab: "configuration" }), null, null],
      [() => test.shell.navigate({ kind: "workspace-chooser" }), null, null],
      [() => test.shell.navigate({ kind: "package-page", workspaceId: workspace.id, packageIdentity: "com.example.missing" }), null, null],
    ];
    for (const [go, copied, url] of cases) {
      await go();
      expect(addressUrl(test.frame)).toBe(url);
      expect(await copyFromToolbar(test)).toBe(copied);
      if (copied && url) expect(copied.endsWith(`(${url})`)).toBe(true);
      if (!copied) expect(control(test.frame, "[data-copy-link]").getAttribute("aria-label")).toBe("No link to copy");
    }
  });

  it("confirms a toolbar copy on the button and announces it politely", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    await copyFromToolbar(test);
    await vi.waitFor(() => expect(control(test.frame, "[data-link-announcement]").textContent).toBe("Link copied"));
    expect(control(test.frame, "[data-copy-link] [data-cloudless-copy-icon]").getAttribute("data-cloudless-copy-icon")).toBe("copied");
  });

  it("shows a link failure in the notification row under the toolbar, with Retry link", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.openAddress("cloudless://shell/nowhere");
    expect(test.frame.notifications?.hidden).toBe(false);
    expect(test.frame.notifications?.innerHTML).toContain("Unsupported Shell page link.");
    expect(test.frame.notifications?.innerHTML).toContain("data-link-retry");
    expect(test.frame.toolbar.innerHTML).not.toContain("Unsupported Shell page link.");
  });

  it("opens a link typed into the address bar on Enter, and a launcher row by click", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    const input = control(test.frame, '[role="combobox"]') as HTMLInputElement;
    input.focus();
    input.value = "[Members](cloudless://shell/settings/members)";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" }));
    expect(addressUrl(test.frame)).toBe("cloudless://shell/settings/members");
    input.focus();
    [...test.frame.toolbar.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.startsWith("Home"))!.click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id }));
  });

  it("goes Back from the toolbar and lists this Workspace's history on right-click", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    await test.shell.navigate({ kind: "package-instance", instance: packageKey });
    expect(control(test.frame, "[data-history-forward]").getAttribute("aria-disabled")).toBe("true");
    control(test.frame, "[data-history-back]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const items = [...test.frame.toolbar.querySelectorAll<HTMLElement>("[data-history-index]")];
    expect(items.map((item) => item.querySelector(".toolbar-menu__label")!.textContent)).toEqual(["One", "Workspace settings", "Home"]);
    expect(items[0]!.getAttribute("aria-current")).toBe("true");
    items[2]!.click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id }));
    expect(control(test.frame, "[data-history-back]").getAttribute("aria-disabled")).toBe("true");
    control(test.frame, "[data-history-forward]").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id }));
  });

  it("switches Workspaces from the menu, and the chooser returns to the active Workspace", async () => {
    const test = harness();
    await test.shell.updateWorkspace(model());
    workspaceMenuItem(test.frame, '[data-workspace-index="1"]').click();
    expect(test.calls).toContain(`workspace:${otherWorkspace.id}`);
    await test.shell.navigate({ kind: "workspace-chooser" });
    expect(test.frame.shellScreen.innerHTML).toContain('id="create-workspace"');
    workspaceMenuItem(test.frame, '[data-workspace-index="0"]').click();
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id });
    await vi.waitFor(() => expect(test.frame.shellScreen.innerHTML).toContain('id="home-heading"'));
    expect(addressUrl(test.frame)).toBe("cloudless://shell/home");
  });

  it("handles Shell shortcuts from the Shell document and ignores them while focus is inside a Package frame", async () => {
    const mount = document.body.appendChild(document.createElement("div"));
    const frame = mount.appendChild(document.createElement("iframe"));
    const test = harness(undefined, {}, undefined, {}, undefined, undefined, undefined, mount);
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    const press = (init: KeyboardEventInit): void => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    };

    frame.focus();
    expect(document.activeElement).toBe(frame);
    press({ key: "ArrowLeft", altKey: true });
    press({ key: "2", code: "Digit2", ctrlKey: true });
    press({ key: "l", metaKey: true });
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id });
    expect(test.calls).not.toContain(`workspace:${otherWorkspace.id}`);
    expect(document.activeElement).toBe(frame);

    frame.blur();
    control(test.frame, "[data-workspace-settings]").focus();
    press({ key: "ArrowLeft", altKey: true });
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id }));
    press({ key: "2", code: "Digit2", ctrlKey: true });
    expect(test.calls).toContain(`workspace:${otherWorkspace.id}`);
    press({ key: "l", ctrlKey: true });
    expect(document.activeElement).toBe(control(test.frame, '[role="combobox"]'));
    expect(control(test.frame, '[role="combobox"]').getAttribute("aria-expanded")).toBe("true");
    press({ key: "Escape" });
    expect(control(test.frame, '[role="combobox"]').getAttribute("aria-expanded")).toBe("false");
  });

  it.each(["home", "workspace-settings"] as const)("focuses the address bar from the native Go menu while focus is in the Shell on %s", async (kind) => {
    const screen = document.body.appendChild(document.createElement("main"));
    const test = harness(screen);
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind, workspaceId: workspace.id });
    const input = control(test.frame, '[role="combobox"]') as HTMLInputElement;
    // A mouse pick from the macOS menu bar leaves the window focused, with focus on a Shell
    // control or on the body.
    const focusings = [() => { control(test.frame, "[data-workspace-settings]").focus(); }, () => { input.blur(); }];
    for (const focusing of focusings) {
      focusing();
      expect(document.hasFocus()).toBe(true);
      expect(document.activeElement).not.toBe(input);
      test.shell.focusAddressFromMenu();
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute("aria-expanded")).toBe("true");
      expect(input.value).not.toBe("");
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    }
  });

  it("focuses the address bar from the native Go menu inside a Package frame, re-selects while editing, and is fenced while updating", async () => {
    const mount = document.body.appendChild(document.createElement("div"));
    const frame = mount.appendChild(document.createElement("iframe"));
    const test = harness(undefined, {}, undefined, {}, undefined, undefined, undefined, mount);
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    const input = control(test.frame, '[role="combobox"]') as HTMLInputElement;

    frame.focus();
    test.shell.focusAddressFromMenu();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);

    // A menu event while already editing selects the URL again, as the key itself would.
    input.setSelectionRange(3, 3);
    test.shell.focusAddressFromMenu();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);

    // Application updating fences the Shell: the menu opens nothing.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    input.blur();
    test.shell.setApplicationUpdating(true);
    test.shell.focusAddressFromMenu();
    expect(document.activeElement?.getAttribute("role")).not.toBe("combobox");
  });
});

describe("Members tab Person removal", () => {
  const route = { kind: "workspace-settings", workspaceId: workspace.id, tab: "members" } as const;
  const target = membership.members[0]!;
  const sameName = { ...target, identity: "2".repeat(64), principalId: "e".repeat(64) };
  const roster = { ...membership, members: [...membership.members, sameName] };
  const profiles = {
    ...fixture.principals,
    principals: [...fixture.principals.principals, { ...fixture.principals.principals[0]!, principalId: sameName.principalId, keys: [sameName.identity] }],
  } as PrincipalsSnapshot;
  const source = model();
  const withRoster = (next: Membership): ShellModel => ({ ...source, memberships: { [workspace.id]: next }, principals: { [workspace.id]: profiles } });

  async function membersPage() {
    const screen = document.body.appendChild(document.createElement("main"));
    const test = harness(screen);
    await test.shell.updateWorkspace(withRoster(roster));
    await test.shell.navigate(route);
    return { ...test, screen, writes: () => test.calls.filter((call) => call.startsWith("remove-person:")) };
  }

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R06
  it("warns in the chosen row, cancels without a write, and confirms the same Person after a reorder", async () => {
    const { screen, shell, writes } = await membersPage();
    const remove = () => screen.querySelector<HTMLButtonElement>('[data-remove-member="0"]')!;
    expect(screen.querySelectorAll("[data-remove-member]")).toHaveLength(2);
    remove().click();
    let prompt = screen.querySelector("[data-member-removal-confirmation]")!;
    expect(prompt.closest(".member-row")).toBe(screen.querySelectorAll(".member-row")[0]);
    expect(prompt.textContent).toContain("Remove Remote and all their devices?");
    expect(prompt.textContent).toContain("Removing this member does not erase data they already received.");
    expect(writes()).toEqual([]);
    prompt.querySelector<HTMLButtonElement>("[data-cancel-member-removal]")!.click();
    expect(screen.querySelector("[data-member-removal-confirmation]")).toBeNull();
    expect(writes()).toEqual([]);

    remove().click();
    await shell.updateWorkspace(withRoster({ ...roster, members: [...roster.members].reverse() }));
    prompt = screen.querySelector("[data-member-removal-confirmation]")!;
    expect(prompt.closest(".member-row")).toBe(screen.querySelectorAll(".member-row")[2]);
    const confirm = prompt.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")!;
    confirm.click();
    confirm.click();
    expect(writes()).toEqual([`remove-person:${workspace.id}:${target.principalId}`]);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08
  it("removes the selected device, not its Person, after a refresh reorders the roster", async () => {
    const { screen, shell, calls } = await membersPage();
    const laptop = { ...target, identity: "7".repeat(64), deviceLabel: "Laptop" };
    const pairedRoster = { ...roster, members: [...roster.members, laptop] };
    await shell.updateWorkspace(withRoster(pairedRoster));
    expect(screen.innerHTML).not.toContain(laptop.identity.slice(0, 12));
    screen.querySelector<HTMLButtonElement>('[aria-label="Remove device Laptop"]')!.click();
    expect(screen.querySelector("[data-member-removal-confirmation]")?.textContent).toContain("Remove Laptop");
    expect(screen.innerHTML).not.toContain(laptop.identity.slice(0, 12));
    await shell.updateWorkspace(withRoster({ ...pairedRoster, members: [...pairedRoster.members].reverse() }));
    screen.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")!.click();
    expect(calls.filter((call) => call.startsWith("remove-"))).toEqual([`remove-device:${workspace.id}:${laptop.identity}`]);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08
  it("distinguishes duplicate devices and updates the same removal confirmation as the roster changes", async () => {
    const { screen, shell, calls } = await membersPage();
    const first = { ...target, identity: "7".repeat(64), deviceLabel: "Laptop" };
    const second = { ...target, identity: "8".repeat(64), deviceLabel: "Laptop" };
    const earlier = { ...target, identity: "6".repeat(64), deviceLabel: "Laptop" };
    const show = (devices: Membership["members"]) => shell.updateWorkspace(withRoster({ ...roster, members: devices }));
    const question = () => screen.querySelector("#member-removal-question")?.textContent;
    const members = [...roster.members, second, first];
    await show(members);
    for (const suffix of ["1", "2"]) {
      const label = `Laptop (device ${suffix})`;
      const remove = screen.querySelector<HTMLButtonElement>(`[aria-label="Remove device ${label}"]`)!;
      expect(remove?.closest(".member-device")?.querySelector("span")?.textContent?.trim()).toBe(label);
    }
    for (const device of [first, second]) expect(screen.innerHTML).not.toContain(device.identity.slice(0, 12));
    screen.querySelector<HTMLButtonElement>('[aria-label="Remove device Laptop (device 2)"]')!.click();
    expect(question()).toBe("Remove Laptop (device 2) from Remote?");
    await show([...members].reverse());
    expect(question()).toBe("Remove Laptop (device 2) from Remote?");
    await show([earlier, ...members]);
    expect(question()).toBe("Remove Laptop (device 3) from Remote?");
    await show([...roster.members, second]);
    expect(question()).toBe("Remove Laptop from Remote?");
    screen.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")!.click();
    expect(calls.filter((call) => call.startsWith("remove-"))).toEqual([`remove-device:${workspace.id}:${second.identity}`]);
  });

  // Verifies: TEAM.SYS.SHELL-R04
  it("links in one submission with a friendly label and no visible Installation identity", async () => {
    const screen = document.body.appendChild(document.createElement("main"));
    const choice = { ...model(null), workspaces: [], memberships: {} };
    const link = vi.fn(async () => {
      await test.shell.updateWorkspace({ ...choice, loading: true, feedbackSection: "pair-device" });
      return pending;
    });
    let complete!: (retain: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { complete = resolve; });
    const test = harness(screen, { linkDevice: link });
    await test.shell.updateWorkspace(choice);
    const form = screen.querySelector<HTMLFormElement>("#pair-device")!;
    expect(screen.textContent).not.toContain(installation.identity);
    expect(form.querySelectorAll('button[type="submit"]').length).toBe(1);
    const input = form.querySelector<HTMLTextAreaElement>("#pairing-invitation")!;
    input.value = "synthetic pairing invitation";
    form.querySelector<HTMLInputElement>("#pairing-device-label")!.value = "Travel laptop";
    form.requestSubmit();
    form.requestSubmit();
    expect(link).toHaveBeenCalledExactlyOnceWith("synthetic pairing invitation", "Travel laptop");
    await vi.waitFor(() => { expect(screen.textContent).toContain("Linking…"); });
    expect(screen.querySelector("#pairing-invitation")).toBe(input);
    complete(false);
    await test.shell.updateWorkspace(model());
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id });
    expect(screen.querySelector("#pairing-invitation")).toBeNull();
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R09, TEAM.SYS.TRANS-R05
  it("offers a deliberate retry with the same pairing form after the connection is interrupted", async () => {
    const screen = document.body.appendChild(document.createElement("main"));
    const link = vi.fn<CloudlessBridge["linkDevice"]>()
      .mockRejectedValueOnce({ code: "connection_interrupted", retryable: true })
      .mockResolvedValueOnce({ workspace, packageError: null });
    const test = harness(screen, { linkDevice: (invitation, label) => controller.linkDevice(invitation, label) });
    let rendered = Promise.resolve();
    const controller = new ShellController({
      ...bridge,
      installationDetails: async () => installation,
      listWorkspaces: async () => [],
      linkDevice: link,
      currentMembership: async () => membership,
      principalsSnapshot: async () => fixture.principals as PrincipalsSnapshot,
      subscribePrincipals: async () => undefined,
    }, (next) => {
      rendered = test.shell.updateWorkspace(next);
      void rendered.catch(() => undefined);
    }, undefined, test.timers);
    try {
      await controller.load();
      await rendered;
      const form = () => screen.querySelector<HTMLFormElement>("#pair-device")!;
      const invitationField = () => form().querySelector<HTMLTextAreaElement>("#pairing-invitation")!;
      const labelField = () => form().querySelector<HTMLInputElement>("#pairing-device-label")!;
      const invitation = "synthetic pairing retry input";
      const label = "Travel laptop";
      invitationField().value = invitation;
      labelField().value = label;
      form().requestSubmit();
      await vi.waitFor(() => expect(controller.snapshot()).toMatchObject({ error: "connection_interrupted", loading: false }));
      await rendered;
      expect(screen.querySelector('[role="alert"]')?.textContent).toContain("retry here with the same invitation");
      expect(screen.querySelector('[role="alert"]')?.textContent).not.toContain("Restart");
      expect(invitationField().value).toBe(invitation);
      expect(labelField().value).toBe(label);
      expect(screen.innerHTML).not.toContain(invitation);
      expect(JSON.stringify(controller.snapshot())).not.toContain(invitation);
      expect(link).toHaveBeenCalledExactlyOnceWith(invitation, label);
      form().requestSubmit();
      await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id }));
      expect(link.mock.calls).toEqual([[invitation, label], [invitation, label]]);
      expect(screen.querySelector("#pairing-invitation")).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  // Verifies: TEAM.SYS.SHELL-R04
  it.each(["cancel", "confirm"])("restores %s focus after a reorder and lets Escape cancel without a write", async (button) => {
    const { screen, shell, writes } = await membersPage();
    screen.querySelector<HTMLButtonElement>('[data-remove-member="0"]')!.click();
    const selector = `[data-${button}-member-removal]`;
    screen.querySelector<HTMLButtonElement>(selector)!.focus();
    expect(document.activeElement).toBe(screen.querySelector(selector));

    await shell.updateWorkspace(withRoster({ ...roster, members: [...roster.members].reverse() }));
    expect(document.activeElement).toBe(screen.querySelector(selector));
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(screen.querySelector("[data-member-removal-confirmation]")).toBeNull();
    expect(document.activeElement).toBe(screen.querySelector('[data-remove-member="2"]'));
    expect(writes()).toEqual([]);
  });

  // Verifies: TEAM.SYS.SHELL-R04
  it("restores focus to Cancel when confirmation becomes unavailable on redraw", async () => {
    const { screen, shell, writes } = await membersPage();
    screen.querySelector<HTMLButtonElement>('[data-remove-member="0"]')!.click();
    screen.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")!.focus();

    await shell.updateWorkspace({ ...withRoster(roster), loading: true });
    expect(screen.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")?.disabled).toBe(true);
    expect(document.activeElement).toBe(screen.querySelector("[data-cancel-member-removal]"));
    expect(writes()).toEqual([]);
  });

  // Verifies: TEAM.SYS.SHELL-R04
  it("leaves focus outside the prompt alone and opens a different target on Cancel", async () => {
    const { screen, shell, writes } = await membersPage();
    screen.querySelector<HTMLButtonElement>('[data-remove-member="0"]')!.click();
    screen.querySelector<HTMLInputElement>("#agent-name")!.focus();
    await shell.updateWorkspace(withRoster(roster));
    expect(document.activeElement).toBe(screen.querySelector("#agent-name"));

    screen.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")!.focus();
    screen.querySelector<HTMLButtonElement>('[data-remove-member="2"]')!.click();
    expect(document.activeElement).toBe(screen.querySelector("[data-cancel-member-removal]"));
    expect(document.activeElement?.closest(".member-row")).toBe(screen.querySelectorAll(".member-row")[2]);
    expect(writes()).toEqual([]);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08
  it.each(["the tab is left", "the target leaves", "the creator loses eligibility", "the target becomes an Agent"])("discards the pending choice when %s", async (change) => {
    const { screen, shell, writes } = await membersPage();
    const remove = screen.querySelector<HTMLButtonElement>('[data-remove-member="0"]');
    expect(remove).not.toBeNull();
    remove!.click();
    const confirm = screen.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")!;
    expect(confirm).not.toBeNull();
    if (change === "the tab is left") {
      await shell.navigate({ ...route, tab: "packages" });
      await shell.navigate(route);
    } else {
      const members = change === "the target leaves" ? roster.members.filter((row) => row !== target)
        : roster.members.map((row) => change === "the creator loses eligibility" && row.identity === installation.identity
          ? { ...row, role: "member" as const }
          : change === "the target becomes an Agent" && row === target ? { ...row, kind: "agent" as const } : row);
      const updating = shell.updateWorkspace(withRoster({ ...roster, members }));
      confirm.click(); // An obsolete rendered control must not act, even before the render catches up.
      await updating;
    }
    expect(screen.querySelector("[data-member-removal-confirmation]")).toBeNull();
    confirm.click();
    expect(writes()).toEqual([]);
  });
});

describe("Shell pages (ADR 0055)", () => {
  const addresses = (shell: Shell): readonly string[] => shell.history().entries.map(({ address }) => address);
  function pageHarness(visibility?: InstallationPackageVisibility): ReturnType<typeof harness> & { screen: HTMLElement } {
    const screen = document.body.appendChild(document.createElement("main"));
    return { ...harness(screen, {}, undefined, {}, visibility), screen };
  }
  const tab = (screen: HTMLElement, id: string): HTMLElement => screen.querySelector<HTMLElement>(`[data-settings-tab="${id}"]`)!;

  it("opens a settings tab from its address, and fails an unknown tab explicitly", async () => {
    const test = pageHarness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    await test.shell.openAddress("cloudless://shell/settings/members");
    await vi.waitFor(() => expect(test.screen.querySelector("#copy-invitation")).not.toBeNull());
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(tab(test.screen, "members").getAttribute("aria-selected")).toBe("true");
    expect(test.screen.querySelector("#rename-workspace")).toBeNull();
    expect(test.screen.querySelector("#add-agent")).not.toBeNull();

    await test.shell.openAddress("cloudless://shell/settings/packages");
    await vi.waitFor(() => expect(test.screen.querySelector("#package-instances-heading")).not.toBeNull());
    expect(test.screen.querySelector("#copy-invitation")).toBeNull();
    // The Packages tab shows the launcher row's Package icon at rest, not the settings gear.
    const packageIcon = document.createElement("span");
    packageIcon.innerHTML = ADDRESS_ICONS.package;
    expect(control(test.frame, "[data-address-display] .address-bar__icon").innerHTML).toBe(packageIcon.innerHTML);

    const before = test.shell.history();
    await test.shell.openAddress("cloudless://shell/settings/bogus");
    expect(test.frame.notifications?.innerHTML).toContain("Unsupported Shell page link.");
    expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });
    expect(test.shell.history()).toEqual(before);
  });

  it("selects a tab as a replace navigation with its own address, by click and by arrow keys", async () => {
    const test = pageHarness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    control(test.frame, "[data-workspace-settings]").click();
    await vi.waitFor(() => expect(test.screen.querySelector("#rename-workspace")).not.toBeNull());
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings"]);

    tab(test.screen, "members").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" }));
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings/members"]);
    expect(addressUrl(test.frame)).toBe("cloudless://shell/settings/members");
    await vi.waitFor(() => expect(document.activeElement).toBe(tab(test.screen, "members")));

    tab(test.screen, "members").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(addressUrl(test.frame)).toBe("cloudless://shell/settings/packages"));
    await vi.waitFor(() => expect(document.activeElement).toBe(tab(test.screen, "packages")));
    expect(addresses(test.shell)).toEqual(["cloudless://shell/home", "cloudless://shell/settings/packages"]);

    tab(test.screen, "packages").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id }));
    // Back leaves settings in one step, because tabs replace rather than push.
    await test.shell.back();
    expect(test.shell.route()).toEqual({ kind: "home", workspaceId: workspace.id });
  });

  it("keeps half-typed form drafts across settings tab switches within a Workspace", async () => {
    const test = pageHarness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    control(test.frame, "[data-workspace-settings]").click();
    await vi.waitFor(() => expect(test.screen.querySelector("#rename-person-name")).not.toBeNull());
    const type = (selector: string, value: string): void => {
      const field = test.screen.querySelector<HTMLInputElement>(selector)!;
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const value = (selector: string): string | undefined => test.screen.querySelector<HTMLInputElement>(selector)?.value;
    type("#rename-person-name", "Half a na");

    tab(test.screen, "members").click();
    await vi.waitFor(() => expect(test.screen.querySelector("#agent-name")).not.toBeNull());
    type("#agent-name", "Rese");
    tab(test.screen, "general").click();
    await vi.waitFor(() => expect(test.screen.querySelector("#rename-person-name")).not.toBeNull());
    expect(value("#rename-person-name")).toBe("Half a na");

    tab(test.screen, "members").click();
    await vi.waitFor(() => expect(test.screen.querySelector("#agent-name")).not.toBeNull());
    expect(value("#agent-name")).toBe("Rese");

    // Leaving settings for another screen still drops them.
    await test.shell.navigate({ kind: "home", workspaceId: workspace.id });
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    expect(value("#agent-name")).toBe("");
  });

  it("shows Home's launcher of visible Packages, Personal tagged, and opens a tile and a Recent entry", async () => {
    const visibility = createInstallationPackageVisibility({ storage: null });
    const test = pageHarness(visibility);
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    const tiles = (): string[] => [...test.screen.querySelectorAll(".home-tile__name")].map((name) => name.textContent ?? "");
    await vi.waitFor(() => expect(tiles()).toEqual(["One", "Private One"]));
    expect([...test.screen.querySelectorAll(".home-tile .tier-tag")].map((tag) => tag.textContent)).toEqual(["Personal"]);
    expect(test.screen.textContent).toContain("Pages and resources you open in this Workspace appear here.");

    // Hiding a Package keeps it off Home, as it does the address bar list.
    visibility.setHidden(packageKey, true);
    test.shell.updatePackages({ ...packages, revision: 2 });
    expect(tiles()).toEqual(["Private One"]);
    visibility.setHidden(packageKey, false);
    test.shell.updatePackages({ ...packages, revision: 3 });

    test.screen.querySelector<HTMLElement>('[data-home-package="0"]')!.click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "package-instance", instance: packageKey }));
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" });
    await test.shell.navigate({ kind: "home", workspaceId: workspace.id });
    await vi.waitFor(() => expect(test.screen.querySelectorAll("[data-home-recent]").length).toBe(2));
    const recent = [...test.screen.querySelectorAll(".home-recent__url")].map((url) => url.textContent);
    expect(recent).toEqual(["cloudless://shell/settings/members", "cloudless://com.example.one.team/"]);
    test.screen.querySelector<HTMLElement>('[data-home-recent="0"]')!.click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id, tab: "members" }));
  });

  it("shows a Package information failure on the Packages tab, and in the notification row elsewhere", async () => {
    const test = pageHarness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    test.shell.updatePackageSnapshotFailure();
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id });
    expect(test.frame.notifications?.innerHTML).toContain("out of date");
    expect(test.screen.innerHTML).not.toContain("out of date");
    await test.shell.navigate({ kind: "workspace-settings", workspaceId: workspace.id, tab: "packages" });
    expect(test.frame.notifications?.innerHTML).not.toContain("out of date");
    expect(test.screen.innerHTML).toContain("out of date");
  });

  it("shows Join then Create on first run, with no Workspace list, and both forms submit", async () => {
    const test = pageHarness();
    await test.shell.updateWorkspace({ ...model(null), workspaces: [], memberships: {} });
    expect(test.shell.route()).toEqual({ kind: "workspace-chooser" });
    await vi.waitFor(() => expect(test.screen.querySelector("#join-workspace")).not.toBeNull());
    expect(test.screen.textContent).not.toContain("Your Workspaces");
    expect(test.screen.querySelector("[data-choose-workspace], .workspace-list, .screen-section")).toBeNull();
    const groups = [...test.screen.querySelectorAll(".workspace-chooser-panel > .package-page-group")];
    expect(groups.map((group) => group.querySelector("h2")?.textContent)).toEqual(["Join a Workspace", "Create a Workspace", "Link this device"]);
    expect(groups[0]!.querySelector("form")?.id).toBe("join-workspace");
    expect(groups[1]!.querySelector("form")?.id).toBe("create-workspace");

    test.screen.querySelector<HTMLTextAreaElement>("#invitation-value")!.value = "fixture invitation";
    test.screen.querySelector<HTMLInputElement>("#join-person-name")!.value = "Alice";
    test.screen.querySelector<HTMLFormElement>("#join-workspace")!.requestSubmit();
    test.screen.querySelector<HTMLInputElement>("#workspace-name")!.value = "Design";
    test.screen.querySelector<HTMLInputElement>("#create-person-name")!.value = "Bob";
    test.screen.querySelector<HTMLFormElement>("#create-workspace")!.requestSubmit();
    expect(test.calls).toContain("join:fixture invitation:Alice");
    expect(test.calls).toContain("create:Design:Bob");
  });

  it("leaves the chooser by Back or by the Workspace menu, with no Workspace list on it", async () => {
    const test = pageHarness();
    await test.shell.updateWorkspace(model()); test.shell.updatePackages(packages);
    control(test.frame, "[data-workspace-settings]").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-settings", workspaceId: workspace.id }));
    workspaceMenuItem(test.frame, "[data-workspace-add]").click();
    await vi.waitFor(() => expect(test.screen.querySelector("#join-workspace")).not.toBeNull());
    expect(test.screen.querySelector("[data-choose-workspace]")).toBeNull();
    expect(test.screen.textContent).not.toContain(workspace.name);
    control(test.frame, "[data-history-back]").click();
    await vi.waitFor(() => expect(test.screen.querySelector("#join-workspace")).toBeNull());
    expect(test.shell.route()).not.toEqual({ kind: "workspace-chooser" });

    workspaceMenuItem(test.frame, "[data-workspace-add]").click();
    await vi.waitFor(() => expect(test.shell.route()).toEqual({ kind: "workspace-chooser" }));
    workspaceMenuItem(test.frame, '[data-workspace-index="0"]').click();
    await vi.waitFor(() => expect(test.screen.querySelector("#join-workspace")).toBeNull());
    expect(test.shell.route()).not.toEqual({ kind: "workspace-chooser" });
  });

  it("keeps no address for the Workspace chooser", async () => {
    const test = pageHarness();
    await test.shell.updateWorkspace(model());
    const before = test.shell.history();
    await test.shell.navigate({ kind: "workspace-chooser" });
    expect(addressUrl(test.frame)).toBeNull();
    expect(test.shell.history()).toEqual(before);
  });
});
