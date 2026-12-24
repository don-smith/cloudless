import { createCopySuccessIndicator, formatInternalLink, formatInternalLinkMarkdown, type CurrentResource, type CopyLinkResult, type InternalLink, type PackageTier } from "@cloudless/package-ui-sdk";
import { PackageLinksRouter, packageAdmissionTier, type PackageLinkRoute } from "./package-links";
import type { Membership } from "./contracts";
import { FRAME_CONNECT_TIMEOUT_MS } from "./package-frame/deadline";
import { parseCurrentResource, type NavigationOutcome } from "./package-frame/protocol";
import type { PackageHostSnapshot, PackageInstanceKey, PackageManagementBridge, PackageUiView } from "./package-contracts";
import { PackageManagementController, type RegistrationFeedback } from "./package-install";
import { buildPackagePagePresentation, PackagePageController, type PackagePageTab } from "./package-page";
import type { PackageSettingsOrigin, PackageLinkOrigin, PackageLinkDestination } from "./package-mount";
import type { PackageLifecycleFailure, PackageLifecycleResult } from "./package-shell";
import type { InstallationPackageVisibility } from "./package-visibility";
import {
  buildPackageNavigationPresentation,
  buildShellPresentation,
  WORKSPACE_UPGRADE_GUIDANCE,
  type PackageInstancePresentation,
  type PackageNavigationPresentation,
  type ShellPresentation,
} from "./presentation";
import { renderStatusMessage, renderStatusMessageSlot, StatusMessageSlot, type StatusMessageTimers } from "./status-message";
import { captureDrafts, restoreDrafts, type Draft } from "./form-drafts";
import type { InstallationThemeController } from "./theme";
import { canRemoveMember, renderShell, SETTINGS_TABS, type HomeInput, type MemberRemovalTarget, type ShellModel } from "./view";
import { formatShellAddress, formatShellLinkMarkdown, packageRootAddress, parseShellAddress, shellAddressLabel, unwrapLinkInput, type SettingsTab, type ShellAddress } from "./shell-address";
import { ShellNavigation, type HistoryView, type NavigationEntry, type NavigationIntent } from "./shell-navigation";
import { WORKSPACE_CHOOSER_TITLE, type AddressLocation } from "./address-bar";
import { installShellShortcuts, Toolbar, type ToolbarModel } from "./toolbar";

export type ShellRoute =
  /** Join or create a Workspace. It is not Workspace-relative, so it has no address. */
  | Readonly<{ kind: "workspace-chooser" }>
  /** The Workspace's Home, `cloudless://shell/home`. */
  | Readonly<{ kind: "home"; workspaceId: string }>
  /** Workspace settings. `tab` is General when absent (`cloudless://shell/settings[/members|/packages]`). */
  | Readonly<{ kind: "workspace-settings"; workspaceId: string; tab?: Exclude<SettingsTab, "general"> }>
  /** The main view of an open Package UI. */
  | Readonly<{ kind: "package-instance"; instance: PackageInstanceKey }>
  /**
   * A Package page. `tab` is About when absent. Configuration mounts the
   * Package's settings view below the page header.
   */
  | Readonly<{ kind: "package-page"; workspaceId: string; packageIdentity: string; tab?: PackagePageTab }>;

export type ShellFrame = Readonly<{
  /** The single toolbar row: Workspace menu, history, address bar, Copy link, gear, update control. */
  toolbar: HTMLElement;
  shellScreen: HTMLElement;
  packageMount: HTMLElement;
  /** The notification row under the toolbar: link failures and their recovery actions. */
  notifications?: HTMLElement;
}>;

type PackageRouter = Readonly<{
  setBlocked(blocked: boolean): void;
  refresh(strict?: boolean): Promise<PackageHostSnapshot>;
  select(instance: PackageInstanceKey, view?: PackageUiView, expectedTier?: PackageTier): Promise<void>;
  cancelResource(): void;
  resumeResourceReports(): void;
  openResource(instance: PackageInstanceKey, generation: number | null, destination: PackageLinkDestination): Promise<void>;
  reloadUi(): Promise<void>;
  hide(): Promise<void>;
  suspendBackend(instance: PackageInstanceKey): Promise<PackageLifecycleResult>;
  recoverBackend(instance: PackageInstanceKey): Promise<PackageLifecycleResult>;
  disposeBackend(instance: PackageInstanceKey): Promise<PackageLifecycleResult>;
}>;

type PackageLifecycleAction = "recover" | "dispose";

type PackageLifecycleFeedback = Readonly<{
  action: PackageLifecycleAction;
  instance: PackageInstanceKey;
  /** The Package's name when the action ran. */
  name: string;
  failure: PackageLifecycleFailure | null;
}>;

type WorkspaceActions = Readonly<{
  selectWorkspace(workspaceId: string): void;
  createWorkspace(name: string, personName: string): Promise<void>;
  joinWorkspace(invitation: string, personName: string): Promise<void>;
  rename(workspaceId: string, name: string): Promise<void>;
  renameWorkspace(workspaceId: string, name: string): Promise<void>;
  deleteWorkspace(workspaceId: string): Promise<void>;
  addAgent(workspaceId: string, name: string): Promise<void>;
  removeAgent(workspaceId: string, agentId: string): Promise<void>;
  removePerson(workspaceId: string, personId: string): Promise<void>;
  removeDevice(workspaceId: string, deviceIdentity: string): Promise<void>;
  renameAgent(workspaceId: string, agentId: string, name: string): Promise<void>;
  /** Resolves `true` when the Invitation was copied. */
  copyInvitation(workspaceId: string): Promise<boolean | void>;
  copyDevicePairingInvitation(workspaceId: string): Promise<boolean | void>;
  claimDevicePairing(invitation: string): Promise<void>;
  completeDevicePairing(invitation: string): Promise<void>;
  refreshDevicePairings(workspaceId: string): Promise<void>;
  decideDevicePairing(workspaceId: string, claimId: string, label: string | null): Promise<void>;
  refreshMembership(workspaceId: string): Promise<void>;
  retry(): Promise<void>;
  dismissError(): void;
  dismissMembershipRefreshWarning(): void;
}>;

type ShellOptions = Readonly<{
  packageShell: PackageRouter;
  packageManagement: PackageManagementBridge;
  theme: InstallationThemeController;
  packageVisibility: InstallationPackageVisibility;
  workspaceActions: WorkspaceActions;
  onRouteChange?: (route: ShellRoute) => void;
  /** Mounts the application-owned version/update controls right of the gear, again after the toolbar is rebuilt. */
  mountApplicationUpdates?: (root: HTMLElement) => void;
  /** Copies text for the person; defaults to the clipboard. */
  copy?: (value: string) => Promise<void>;
  /** The timer that hides success messages; defaults to the browser's. */
  timers?: StatusMessageTimers;
}>;

export class Shell {
  private readonly links: PackageLinksRouter;
  private readonly linkFeedback: StatusMessageSlot<{ message: string; failed: boolean }>;
  private liveLinkOrigin: PackageLinkOrigin | null = null;
  private currentResource: { origin: PackageLinkOrigin; resource: CurrentResource } | null = null;
  private linkRecovery: PackageInstanceKey | null = null;
  private lastLink: string | null = null;
  private copySequence = 0;
  private copying = false;
  /** The global Copy link's success icon; Package-originated copies confirm in their own controls. */
  private readonly copySuccess = createCopySuccessIndicator({ onRestore: () => { this.toolbar.announce(""); } });
  /** Copy actions on Shell screens (Workspace Invitation, Package homepage) confirm on their button. */
  private readonly screenCopySuccess = createCopySuccessIndicator();
  private linkPending = false;
  private selectedRoute: ShellRoute = { kind: "workspace-chooser" };
  private workspaceModel: ShellModel | null = null;
  private workspacePresentation: ShellPresentation | null = null;
  /** The roster whose row indices the current presentation renders. */
  private presentedMembership: Membership | null = null;
  private packageSnapshot: PackageHostSnapshot | null = null;
  private packageSnapshotFailed = false;
  /** The Person closed the snapshot failure notification; the next failure shows it again. */
  private packageSnapshotFailureDismissed = false;
  /** The Agent whose name is edited in place on Workspace settings, by Principal ID. */
  private editingAgentId: string | null = null;
  private pendingMemberRemoval: MemberRemovalTarget | null = null;
  private renderedMemberRemoval: MemberRemovalTarget | null = null;
  /** Set while the selected screen's markup is replaced, so a field losing focus to removal is not a save. */
  private replacingScreen = false;
  /** The route the selected screen was last rendered for, so drafts are kept only within one screen. */
  private renderedRoute: ShellRoute | null = null;
  /** Drafts on Workspace settings tabs the Person left, kept while they stay in that Workspace's settings. */
  private settingsDrafts: { workspaceId: string; tabs: Map<string, readonly Draft[]> } | null = null;
  /** The last failed Recover or Dispose, for Retry and for a later successful refresh. */
  private packageLifecycleFeedback: PackageLifecycleFeedback | null = null;
  /** The message that result put in the Workspace page's message area. */
  private packageLifecycleMessage: RegistrationFeedback | null = null;
  private observedActiveWorkspaceId: string | null = null;
  private packageActionTargets: readonly PackageInstanceKey[] = [];
  private packagePresentation: PackageNavigationPresentation = { teamPackages: [], privatePackages: [] };
  private presentationRevision = 0;
  private applicationUpdating = false;
  private packagePageTabFocus = false;
  /** Set when a settings tab was chosen from the keyboard or a click, so focus returns to it after rendering. */
  private settingsTabFocus = false;
  /** The Recent entries Home last rendered, so a click opens the entry it showed. */
  private homeRecent: readonly NavigationEntry[] = [];
  private configurationUnavailable = false;
  /** Counts navigations, so one that finishes unmounting after a newer one started leaves the newer one's mount alone. */
  private navigation = 0;
  /** A newer presentation may finish recovery, but a newer navigation or block revokes it. */
  private recoveryNavigation: number | null = null;
  private readonly packageManagement: PackageManagementController;
  private readonly packagePage: PackagePageController;
  /** Per-Workspace Back/Forward history (ADR 0055). Fed by Shell navigation and Current Resource reports only. */
  private readonly navigationHistory = new ShellNavigation();
  private readonly toolbar: Toolbar;
  private readonly removeShortcuts: () => void;
  private readonly insidePackage = (element: Element | null): boolean => {
    const mount = this.shellFrame.packageMount;
    return element !== null && typeof mount.contains === "function" && mount.contains(element);
  };

  public constructor(
    private readonly shellFrame: ShellFrame,
    private readonly options: ShellOptions,
  ) {
    this.links = new PackageLinksRouter({
      workspace: () => this.workspaceModel?.activeWorkspaceId ?? null,
      blocked: () => this.applicationUpdating,
      refresh: async () => {
        const snapshot = await this.options.packageShell.refresh(true);
        this.updatePackages(snapshot);
        return snapshot;
      },
      clear: () => { this.linkPending = true; this.options.packageShell.cancelResource(); this.clearCurrentResource(); },
      open: (destination, intent) => this.openLinkDestination(destination, intent),
      fail: (message, recovery) => { this.failLink(message, recovery); },
    });
    this.linkFeedback = new StatusMessageSlot(() => { this.renderNotifications(); }, options.timers);
    this.shellFrame.packageMount.hidden = true;
    this.toolbar = new Toolbar(shellFrame.toolbar, {
      selectWorkspace: (index) => { this.selectWorkspaceAt(index); },
      addWorkspace: () => { void this.navigate({ kind: "workspace-chooser" }); },
      selectTheme: (preference) => { this.options.theme.selectPreference(preference); this.renderToolbar(); },
      back: () => { void this.back(); },
      forward: () => { void this.forward(); },
      goToHistory: (index) => { void this.goToHistory(index); },
      copyLink: () => { this.copySuccess.cancel(); void this.copyCurrentLink(); },
      openSettings: () => {
        const workspaceId = this.workspaceModel?.activeWorkspaceId;
        if (workspaceId) void this.navigate({ kind: "workspace-settings", workspaceId });
      },
      openAddress: (input) => { void this.openAddress(input); },
      openPackage: (id) => {
        const instance = this.packageActionTargets[Number(id)];
        if (instance) void this.navigate({ kind: "package-instance", instance });
      },
    });
    this.removeShortcuts = installShellShortcuts(shellFrame.toolbar.ownerDocument, {
      back: () => { void this.back(); },
      forward: () => { void this.forward(); },
      focusAddress: () => { if (!this.applicationUpdating) this.toolbar.focusAddress(); },
      selectWorkspace: (index) => { this.selectWorkspaceAt(index); },
      dismiss: () => this.toolbar.dismiss(),
    }, this.insidePackage);
    this.packageManagement = new PackageManagementController(options.packageManagement, {
      changed: () => { this.renderPackageConsumers(); },
      refresh: async () => {
        try {
          this.updatePackages(await this.options.packageShell.refresh());
        } catch (error: unknown) {
          this.updatePackageSnapshotFailure();
          throw error;
        }
      },
    }, options.timers);
    this.packagePage = new PackagePageController(options.packageManagement, {
      suspend: (instance) => this.runPageLifecycle(() => this.options.packageShell.suspendBackend(instance)),
      recover: (instance) => this.runPageLifecycle(() => this.options.packageShell.recoverBackend(instance)),
      dispose: (instance) => this.runPageLifecycle(() => this.options.packageShell.disposeBackend(instance)),
    }, this.packageManagement, {
      changed: () => { this.renderPackageConsumers(); },
      refresh: async () => {
        try {
          this.updatePackages(await this.options.packageShell.refresh());
        } catch (error: unknown) {
          this.updatePackageSnapshotFailure();
          throw error;
        }
      },
      // Removing a Package from its page returns to the Packages tab it is managed from.
      removed: (target) => { void this.navigate({ kind: "workspace-settings", workspaceId: target.workspaceId, tab: "packages" }); },
      copy: (value) => (this.options.copy ?? ((text) => navigator.clipboard.writeText(text)))(value),
    }, options.timers);
  }

  /** Removes the Shell's document listeners. */
  public dispose(): void {
    this.removeShortcuts();
    this.toolbar.dispose();
  }

  /** The Workspace menu and Ctrl+1 to Ctrl+9: switch to the Workspace at that position. */
  private selectWorkspaceAt(index: number): void {
    const model = this.workspaceModel;
    const workspace = model?.workspaces[index];
    if (this.applicationUpdating || !model || !workspace) return;
    if (workspace.id !== model.activeWorkspaceId) { this.options.workspaceActions.selectWorkspace(workspace.id); return; }
    if (this.selectedRoute.kind !== "workspace-chooser") return;
    // Choosing the active Workspace from the chooser returns to where it was.
    this.switchWorkspace(workspace.id);
    void this.preparePresentation().then((ready) => { if (ready) this.renderAll(); });
  }

  private clearCurrentResource(): void {
    this.currentResource = null;
    this.liveLinkOrigin = null;
    this.copySequence += 1;
    this.renderChrome();
  }

  private currentLinkOrigin(origin: PackageLinkOrigin): boolean {
    if (this.applicationUpdating || !origin.isCurrent() || this.workspaceModel?.activeWorkspaceId !== origin.instance.workspaceId) return false;
    const route = this.selectedRoute;
    const selected = route.kind === "package-instance" ? route.instance
      : isPackageConfiguration(route) ? { packageIdentity: route.packageIdentity, workspaceId: route.workspaceId } : null;
    if (!selected || !sameInstance(selected, origin.instance)) return false;
    const instance = this.packageSnapshot?.instances.find(({ key }) => sameInstance(key, origin.instance));
    return instance !== undefined && ["active", "admitted", "activating"].includes(instance.lifecycle)
      && (instance.processGeneration === null || instance.processGeneration === origin.processGeneration);
  }

  public packageLinkOpened(origin: PackageLinkOrigin): void {
    if (this.currentLinkOrigin(origin)) { this.liveLinkOrigin = origin; this.renderChrome(); }
  }

  public reportCurrentResource(origin: PackageLinkOrigin, resource: CurrentResource | null): void {
    if (!this.currentLinkOrigin(origin) || origin.view !== "main" || this.linkPending) return;
    this.copySequence += 1;
    this.currentResource = resource && parseCurrentResource(resource) ? { origin, resource } : null;
    // History sees only the canonical address and label the Package already reported; `null` records nothing.
    if (this.currentResource) this.navigationHistory.observeCurrentResource(this.resourceEntry(origin, this.currentResource.resource));
    this.renderChrome();
  }

  public cancelPackageFollow(origin: PackageLinkOrigin): void {
    if (this.currentLinkOrigin(origin)) this.links.invalidate();
  }

  public async followPackageLink(origin: PackageLinkOrigin, href: string): Promise<void> {
    if (!this.currentLinkOrigin(origin)) return;
    this.lastLink = href;
    this.linkRecovery = null;
    this.linkFeedback.clear();
    await this.routeAddress(href, "push", () => this.currentLinkOrigin(origin));
  }

  /**
   * Opens what the person typed or pasted: a `cloudless://` address, or a Markdown or
   * angle-bracket link that wraps one. The outcome matches following that link.
   */
  public async openAddress(input: string): Promise<void> {
    if (this.applicationUpdating) return;
    const href = unwrapLinkInput(input);
    this.lastLink = href;
    this.linkRecovery = null;
    this.linkFeedback.clear();
    await this.routeAddress(href, "push");
  }

  /** The active Workspace's history: entries and the current index. */
  public history(): HistoryView { return this.navigationHistory.entries(); }

  /** Distinct recently visited addresses in the active Workspace, newest first. */
  public recentHistory(limit?: number): readonly NavigationEntry[] { return this.navigationHistory.recent(limit); }

  /** Replays the previous entry. Resolves `false` when there is none. */
  public async back(): Promise<boolean> {
    return this.applicationUpdating ? false : this.traverse(this.navigationHistory.back());
  }

  public async forward(): Promise<boolean> {
    return this.applicationUpdating ? false : this.traverse(this.navigationHistory.forward());
  }

  public async goToHistory(index: number): Promise<boolean> {
    return this.applicationUpdating ? false : this.traverse(this.navigationHistory.go(index));
  }

  /** Replays a history entry through the ordinary router. A failed replay leaves the index where it moved. */
  private async traverse(entry: NavigationEntry | null): Promise<boolean> {
    if (!entry) return false;
    // The index moved; show it now, even if the replay then fails.
    this.renderToolbar();
    this.lastLink = entry.address;
    this.linkRecovery = null;
    this.linkFeedback.clear();
    await this.routeAddress(entry.address, "traverse");
    return true;
  }

  /**
   * The Shell router: Shell addresses first, then Package addresses and roots through
   * `PackageLinksRouter`. Unknown or malformed addresses fail explicitly.
   */
  private async routeAddress(href: string, intent: NavigationIntent, originCurrent: () => boolean = () => true): Promise<void> {
    const shellAddress = parseShellAddress(href);
    if (shellAddress === null) {
      await this.links.follow(href, originCurrent, intent);
      return;
    }
    if (this.applicationUpdating || !originCurrent()) return;
    this.links.invalidate();
    const workspaceId = this.workspaceModel?.activeWorkspaceId ?? null;
    if (!shellAddress.ok) { this.failLink(shellAddress.reason); return; }
    if (workspaceId === null) { this.failLink("Open a Workspace to use this link."); return; }
    await this.navigate(shellRoute(shellAddress.address, workspaceId), false, undefined, intent);
    if (intent === "traverse") this.navigationHistory.settleTraversal();
  }

  private failLink(message: string, recovery?: PackageInstanceKey): void {
    this.linkPending = false;
    this.options.packageShell.resumeResourceReports();
    this.linkRecovery = recovery ?? null;
    this.navigationHistory.settleTraversal();
    this.showLinkFeedback(message, true);
  }

  public packageLinkOutcome(origin: PackageLinkOrigin, outcome: NavigationOutcome): void {
    if (!this.currentLinkOrigin(origin)) return;
    if (outcome === "complete") { this.linkFeedback.clear(); this.renderChrome(); return; }
    this.clearCurrentResource();
    this.showLinkFeedback(outcome === "unsupported" ? "This Package does not support resource links."
      : outcome === "timeout" ? "Resource navigation timed out. Retry the link or reload the Package interface."
      : "Resource navigation failed. Retry the link or reload the Package interface.", true);
  }

  private async openLinkDestination(destination: PackageLinkRoute, intent: NavigationIntent = "push"): Promise<void> {
    if (destination.page) {
      await this.navigate({ kind: "package-page", ...destination.instance, tab: destination.page }, false, destination, intent);
      return;
    }
    await this.navigate({ kind: "package-instance", instance: destination.instance }, false, destination, intent);
  }

  private showLinkFeedback(message: string, failed: boolean): void {
    this.linkFeedback.set({ message, failed });
    this.renderNotifications();
  }

  public async copyPackageLink(origin: PackageLinkOrigin, resource: CurrentResource): Promise<CopyLinkResult> {
    return this.copyOwnResource(origin, resource, false);
  }

  private async copyOwnResource(origin: PackageLinkOrigin, resource: CurrentResource, confirm: boolean): Promise<CopyLinkResult> {
    if (!this.currentLinkOrigin(origin) || !parseCurrentResource(resource)) return { ok: false, error: "No resource selected" };
    const link: InternalLink = { ...resource.target, packageIdentity: origin.instance.packageIdentity, tier: origin.tier };
    return this.copyResource(() => formatInternalLinkMarkdown(link, resource.label), () => this.currentLinkOrigin(origin), confirm);
  }

  /**
   * The global Copy link (ADR 0055): the Current Resource when there is one, the Package root on a
   * Package main view without one, or the Shell page's or Package page's own address. It is
   * unavailable on the Workspace chooser, while a link is opening, and where the Shell cannot name
   * the page (a Package it cannot find).
   */
  public async copyCurrentLink(): Promise<CopyLinkResult> {
    if (this.linkPending || this.applicationUpdating) return { ok: false, error: "No resource selected" };
    const copy = this.locate().copy;
    return copy ? copy() : { ok: false, error: "No resource selected" };
  }

  /** Where the Shell is, as the address bar shows it, and how Copy link copies that same address. */
  private locate(): Readonly<{ location: AddressLocation; copy: (() => Promise<CopyLinkResult>) | null }> {
    const route = this.selectedRoute;
    const current = (): boolean => this.selectedRoute === route;
    if (route.kind === "workspace-chooser") {
      return { location: { address: null, title: WORKSPACE_CHOOSER_TITLE, detail: null, tier: null, icon: "workspaces" }, copy: null };
    }
    if (route.kind === "home" || route.kind === "workspace-settings") {
      const address: ShellAddress = route.kind === "home" ? { page: "home" } : { page: "settings", tab: route.tab ?? "general" };
      const title = route.kind === "home" ? "Home" : "Workspace settings";
      const detail = route.kind === "workspace-settings" && route.tab ? shellAddressLabel(address) : null;
      return {
        location: { address: formatShellAddress(address), title, detail, tier: null, icon: route.kind === "home" ? "home" : route.tab === "members" ? "members" : route.tab === "packages" ? "package" : "settings" },
        copy: () => this.copyResource(() => formatShellLinkMarkdown(address, detail ? `${title} — ${detail}` : title), current, true),
      };
    }
    const packageIdentity = route.kind === "package-instance" ? route.instance.packageIdentity : route.packageIdentity;
    const name = this.packageDisplayName(packageIdentity);
    const tier = this.liveLinkOrigin && this.currentLinkOrigin(this.liveLinkOrigin)
      ? this.liveLinkOrigin.tier
      : this.packageSnapshot ? packageAdmissionTier(this.packageSnapshot, packageIdentity) : null;
    if (route.kind === "package-page") {
      const tab = route.tab ?? "about";
      const detail = tab === "configuration" ? "Configuration" : "About";
      const page = buildPackagePagePresentation(this.packageSnapshot, route);
      // Nothing to name or copy where the Shell cannot find the Package or its Configuration is unavailable.
      if (!tier || !page || (tab === "configuration" && this.configurationUnavailable)) {
        return { location: { address: null, title: page?.name ?? name, detail, tier: null, icon: "package" }, copy: null };
      }
      const link: InternalLink = { packageIdentity, tier, segments: ["_", tab] };
      return {
        location: { address: formatInternalLink(link), title: page.name, detail, tier, icon: "package" },
        copy: () => this.copyResource(() => formatInternalLinkMarkdown(link, `${page.name} — ${detail}`), current, true),
      };
    }
    const resource = this.currentResource;
    if (resource && this.currentLinkOrigin(resource.origin)) {
      let address: string | null;
      try { address = formatInternalLink({ ...resource.resource.target, packageIdentity, tier: resource.origin.tier }); } catch { address = null; }
      return {
        location: { address, title: name, detail: resource.resource.label, tier: resource.origin.tier, icon: "package" },
        copy: () => this.copyOwnResource(resource.origin, resource.resource, true),
      };
    }
    if (!tier) return { location: { address: null, title: name, detail: null, tier: null, icon: "package" }, copy: null };
    // No Current Resource: the Package root, labelled with the Package's name.
    const root: InternalLink = { packageIdentity, tier, segments: [] };
    return {
      location: { address: packageRootAddress(packageIdentity, tier), title: name, detail: null, tier, icon: "package" },
      copy: () => this.copyResource(() => formatInternalLinkMarkdown(root, name), current, true),
    };
  }

  /**
   * Writes one link to the clipboard. Success clears an earlier failure; when `confirm` is set (the
   * global Copy link) it also swaps that button's icon and announces the copy. A Package's own copy
   * control confirms in the Package. Failure keeps its visible message and recovery actions.
   */
  private async copyResource(markdown: () => string, current: () => boolean, confirm: boolean): Promise<CopyLinkResult> {
    if (this.copying) return { ok: false, error: "Copy link is already pending" };
    const sequence = ++this.copySequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const text = markdown();
      this.copying = true;
      const writing = Promise.resolve().then(() => (this.options.copy ?? ((value) => navigator.clipboard.writeText(value)))(text));
      void writing.then(() => { this.copying = false; }, () => { this.copying = false; });
      await Promise.race([writing, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error("Clipboard timed out")); }, FRAME_CONNECT_TIMEOUT_MS);
      })]);
      if (sequence !== this.copySequence || !current() || this.applicationUpdating) return { ok: false, error: "Selection changed" };
      if (this.linkFeedback.current()) { this.linkFeedback.clear(); this.renderNotifications(); }
      if (confirm) this.confirmLinkCopied();
      return { ok: true };
    } catch {
      if (sequence === this.copySequence && current() && !this.applicationUpdating) this.showLinkFeedback("Could not copy link.", true);
      return { ok: false, error: "Could not copy link" };
    } finally { clearTimeout(timer); }
  }

  private confirmLinkCopied(): void {
    const button = this.toolbar.copyButton();
    if (!button || button.getAttribute("aria-disabled") === "true") return;
    this.copySuccess.show(button, "global");
    this.toolbar.announce("Link copied");
  }

  /** Shows success on the copy button now rendered for `selector`; the screen may have re-rendered. */
  private confirmScreenCopy(selector: string, key: string): void {
    const screen = this.shellFrame.shellScreen;
    if (!hasQueries(screen)) return;
    const button = screen.querySelector(selector);
    if (button) this.screenCopySuccess.show(button, key);
  }

  /** Renders everything outside the selected screen: the toolbar and the notification row. */
  private renderChrome(): void {
    this.renderToolbar();
    this.renderNotifications();
  }

  private renderToolbar(): void {
    if (this.applicationUpdating) return;
    this.updatePackagePresentation();
    this.shellFrame.toolbar.hidden = false;
    const model = this.toolbarModel();
    this.toolbar.update(model);
    if (!model.copyEnabled) this.copySuccess.cancel();
    const updates = this.toolbar.updateSlot();
    if (updates) this.options.mountApplicationUpdates?.(updates);
  }

  private toolbarModel(): ToolbarModel {
    const model = this.workspaceModel;
    const route = this.selectedRoute;
    const activeId = model?.activeWorkspaceId ?? null;
    const { location, copy } = this.locate();
    const visible = (row: PackageInstancePresentation): boolean => {
      const instance = this.packageActionTargets[row.actionIndex];
      return !instance || !this.options.packageVisibility.isHidden(instance);
    };
    return {
      // Inert until a Core or host Workspace activity signal exists (AC1 amended, Verify SF-001): Backlog Ticket #1894.
      workspaces: (model?.workspaces ?? []).map(({ id, name }) => ({ name, current: id === activeId, unread: false })),
      chooserCurrent: route.kind === "workspace-chooser",
      theme: this.options.theme.getPreference(),
      history: this.navigationHistory.entries(),
      copyEnabled: !this.linkPending && copy !== null,
      settings: { enabled: activeId !== null, current: route.kind === "workspace-settings" },
      address: {
        location,
        packages: packageRows(this.packagePresentation).filter(visible)
          .map(({ actionIndex, name, tier }) => ({ id: String(actionIndex), name, tier })),
        workspacePages: activeId !== null,
        recent: this.navigationHistory.recent(),
      },
    };
  }

  /** The active Workspace's Packages, for the launcher, Workspace settings and lifecycle actions. */
  private updatePackagePresentation(): void {
    const model = this.workspaceModel;
    const active = model?.workspaces.find(({ id }) => id === model.activeWorkspaceId);
    if (!active) {
      this.packageActionTargets = [];
      this.packagePresentation = { teamPackages: [], privatePackages: [] };
      return;
    }
    this.packageActionTargets = this.packageSnapshot?.instances
      .filter(({ key }) => key.workspaceId === active.id)
      .map(({ key }) => key) ?? [];
    this.packagePresentation = buildPackageNavigationPresentation(this.packageSnapshot, active.id);
  }

  /**
   * The notification row under the toolbar: a link failure with Retry link, Configuration and
   * Reload UI, and Package information failures on screens that have no place of their own for it.
   */
  private renderNotifications(): void {
    const row = this.shellFrame.notifications;
    if (!row || this.applicationUpdating) return;
    const route = this.selectedRoute;
    const feedback = this.linkFeedback?.current() ?? null;
    const ownsSnapshotFailure = (route.kind === "workspace-settings" && route.tab === "packages") || route.kind === "package-page";
    const snapshotFailure = ownsSnapshotFailure ? "" : renderPackageSnapshotFailure(this.packageSnapshotFailed && !this.packageSnapshotFailureDismissed, this.packageSnapshot !== null);
    const workspaceId = routeWorkspaceId(route);
    const upgradeNotice = workspaceId !== null && this.workspaceModel?.workspaceUpgradeRequired?.[workspaceId] === true
      && this.workspaceModel.workspaces.some(({ id }) => id === workspaceId)
      ? renderStatusMessage({ message: WORKSPACE_UPGRADE_GUIDANCE, failed: true }, null)
      : "";
    row.hidden = feedback === null && !snapshotFailure && !upgradeNotice;
    if (row.hidden) { row.innerHTML = ""; return; }
    const actions = feedback?.failed
      ? `${this.lastLink ? '<button type="button" data-link-retry>Retry link</button>' : ""}${this.linkRecovery ? '<button type="button" data-link-manage>Configuration</button>' : ""}${route.kind === "package-instance" ? '<button type="button" data-link-reload>Reload UI</button>' : ""}`
      : "";
    row.innerHTML = `${upgradeNotice ? `<div class="status-message-slot">${upgradeNotice}</div>` : ""}${snapshotFailure ? `<div class="status-message-slot">${snapshotFailure}</div>` : ""}${feedback ? renderStatusMessageSlot(feedback, "data-link-dismiss", actions) : ""}`;
    if (!hasQueries(row)) return;
    row.querySelector("[data-link-dismiss]")?.addEventListener("click", () => { this.linkFeedback.clear(); this.renderNotifications(); });
    row.querySelector("[data-link-retry]")?.addEventListener("click", () => { if (this.lastLink) void this.routeAddress(this.lastLink, "push"); });
    row.querySelector("[data-link-manage]")?.addEventListener("click", () => {
      if (this.linkRecovery) void this.navigate({ kind: "package-page", ...this.linkRecovery, tab: "configuration" });
    });
    row.querySelector("[data-link-reload]")?.addEventListener("click", () => { this.links.invalidate(); this.linkPending = false; void this.options.packageShell.reloadUi(); });
    this.bindPackageSnapshotRetry(row);
  }

  public setApplicationUpdating(blocked: boolean): void {
    if (blocked === this.applicationUpdating) return;
    this.applicationUpdating = blocked;
    this.links.invalidate();
    this.recoveryNavigation = blocked ? null : this.navigation;
    this.presentationRevision += 1;
    this.options.packageShell.setBlocked(blocked);
    if (blocked) {
      this.pendingMemberRemoval = null;
      this.toolbar.dismiss();
      for (const region of Object.values(this.shellFrame)) { region.innerHTML = ""; region.hidden = true; }
    } else {
      this.shellFrame.toolbar.hidden = false;
      if (this.workspaceModel) void this.updateWorkspace(this.workspaceModel);
    }
  }

  public frame(): ShellFrame { return this.shellFrame; }

  /**
   * The macOS Go menu's Open Location (⌘L) or Go To (⌘K), chosen with the mouse or by key from
   * inside a Package frame. When the Shell's own key handler takes the key it prevents the
   * default, so WebKit never offers it to the menu as well. Focusing an address bar that is
   * already being edited only selects its URL again.
   */
  public focusAddressFromMenu(): void {
    if (this.applicationUpdating) return;
    this.toolbar.focusAddress();
  }

  public route(): ShellRoute { return this.selectedRoute; }

  public async updateWorkspace(model: ShellModel): Promise<void> {
    this.workspaceModel = model;
    if (this.pendingMemberRemoval && !this.isCurrentMemberRemoval(this.pendingMemberRemoval)) this.pendingMemberRemoval = null;
    if (this.applicationUpdating) return;
    if (model.workspaces.length === 0) {
      if (this.selectedRoute.kind !== "workspace-chooser") {
        this.deactivatePackage();
        this.setRoute({ kind: "workspace-chooser" });
      }
      this.observedActiveWorkspaceId = null;
      this.navigationHistory.switchWorkspace(null);
    } else if (model.activeWorkspaceId !== null && model.activeWorkspaceId !== this.observedActiveWorkspaceId) {
      this.switchWorkspace(model.activeWorkspaceId);
    }
    if (await this.preparePresentation()) {
      this.renderAll();
      if (this.recoveryNavigation === this.navigation) {
        this.recoveryNavigation = null;
        // Recovery after an update replays the current route; it is not a new history entry.
        void this.navigate(this.selectedRoute, false, undefined, "traverse");
      }
    }
  }

  /**
   * The Workspace-switch policy (ADR 0055): show that Workspace's current history entry, replayed,
   * or Home when it has none. App start is the first switch.
   */
  private switchWorkspace(workspaceId: string): void {
    this.observedActiveWorkspaceId = workspaceId;
    this.deactivatePackage();
    this.linkRecovery = null;
    const entry = this.navigationHistory.switchWorkspace(workspaceId);
    const shellAddress = entry ? parseShellAddress(entry.address) : null;
    if (shellAddress?.ok) {
      this.setRoute(shellRoute(shellAddress.address, workspaceId));
      return;
    }
    // Home shows until a Package entry's replay opens it, or explains why it cannot.
    this.setRoute({ kind: "home", workspaceId });
    if (!entry) {
      this.navigationHistory.record(shellEntry({ page: "home" }), "push");
      return;
    }
    this.lastLink = entry.address;
    void this.routeAddress(entry.address, "traverse");
  }

  public updatePackages(snapshot: PackageHostSnapshot): void {
    this.packageSnapshot = snapshot;
    if (this.currentResource && !this.currentLinkOrigin(this.currentResource.origin)) this.clearCurrentResource();
    this.packageSnapshotFailed = false;
    this.packagePage.snapshotChanged(snapshot);
    const lifecycle = this.packageLifecycleFeedback;
    if (lifecycle && (lifecycle.failure === "refresh" || lifecycle.failure === "operation-and-refresh")) {
      // The refresh worked after all, so only the operation's own result is left to show.
      this.showPackageLifecycleFeedback(lifecycle.failure === "refresh"
        ? { ...lifecycle, failure: null }
        : { ...lifecycle, failure: "operation" });
    }
    this.renderPackageConsumers();
  }

  public updatePackageSnapshotFailure(): void {
    { this.packageSnapshotFailed = true; this.packageSnapshotFailureDismissed = false; }
    this.renderPackageConsumers();
  }

  private currentSettingsOrigin(origin: PackageSettingsOrigin): boolean {
    const route = this.selectedRoute;
    return !this.applicationUpdating && origin.isCurrent()
      && this.workspaceModel?.activeWorkspaceId === origin.instance.workspaceId
      && route.kind === "package-instance"
      && route.instance.workspaceId === origin.instance.workspaceId
      && route.instance.packageIdentity === origin.instance.packageIdentity;
  }

  public canOpenPackageSettings(origin: PackageSettingsOrigin): boolean {
    if (!this.currentSettingsOrigin(origin) || this.packageSnapshotFailed) return false;
    const instance = this.packageSnapshot?.instances.find(({ key }) => sameInstance(key, origin.instance));
    return this.packageSnapshot?.state === "running" && instance?.lifecycle === "active"
      && instance.processGeneration === origin.processGeneration
      && this.packageSnapshot.packages.some((entry) => entry.identity === origin.instance.packageIdentity && entry.views?.includes("settings"));
  }

  public async openPackageSettings(origin: PackageSettingsOrigin): Promise<void> {
    if (!this.currentSettingsOrigin(origin)) return;
    const callingInstance = this.packageSnapshot?.instances.find(({ key }) => sameInstance(key, origin.instance));
    if (callingInstance && callingInstance.processGeneration !== origin.processGeneration) return;
    const navigation = this.navigation;
    let unavailable = false;
    try {
      this.updatePackages(await this.options.packageShell.refresh());
    } catch {
      unavailable = true;
    }
    if (navigation !== this.navigation || !this.currentSettingsOrigin(origin)) return;
    const instance = this.packageSnapshot?.instances.find(({ key }) => sameInstance(key, origin.instance));
    // A replaced generation is not the calling mount, even for the same Package/Workspace.
    if (instance && instance.processGeneration !== origin.processGeneration) return;
    unavailable ||= !this.canOpenPackageSettings(origin);
    await this.navigate({
      kind: "package-page", ...origin.instance, tab: "configuration",
    }, unavailable);
  }

  private configurationAvailable(route: Extract<ShellRoute, { kind: "package-page" }>): boolean {
    const instance = this.packageSnapshot?.instances.find(({ key }) => key.workspaceId === route.workspaceId && key.packageIdentity === route.packageIdentity);
    return !this.packageSnapshotFailed && this.packageSnapshot?.state === "running"
      && instance?.lifecycle === "active"
      && buildPackagePagePresentation(this.packageSnapshot, route)?.settings === true;
  }

  /**
   * Shows a route. `intent` says how history records it: `push` (default), `replace`, or `traverse`
   * for a replay (Back, Forward, a Workspace switch, update or Configuration recovery), which records nothing.
   */
  public async navigate(requested: ShellRoute, unavailable = false, destination?: PackageLinkRoute, intent: NavigationIntent = "push"): Promise<void> {
    if (this.applicationUpdating) return;
    this.links.invalidate();
    this.linkPending = false;
    this.recoveryNavigation = null;
    const navigation = ++this.navigation;
    const route = this.availableRoute(requested);
    this.setRoute(route);
    const entry = this.routeEntry(route, destination);
    if (entry && this.navigationHistory.record(entry, intent)) this.renderToolbar();
    this.configurationUnavailable = isPackageConfiguration(route) && (unavailable || !this.configurationAvailable(route));
    if (route.kind === "package-instance") {
      placePackageMount(this.shellFrame.packageMount, "pane");
      this.shellFrame.shellScreen.hidden = true;
      this.shellFrame.packageMount.hidden = false;
      if (destination && destination.target.segments.length > 0) {
        await this.options.packageShell.openResource(route.instance, destination.generation, { target: destination.target, tier: destination.tier });
      } else if (destination) {
        // A Package root opens the main view with no target, so the Package restores its remembered state.
        await this.options.packageShell.select(route.instance, "main", destination.tier);
      } else await this.options.packageShell.select(route.instance, "main");
      return;
    }

    if (route.kind === "package-page" && route.tab === "configuration" && !this.configurationUnavailable) {
      // The settings view mounts below the page header and its tabs.
      placePackageMount(this.shellFrame.packageMount, "package-page");
      this.shellFrame.shellScreen.hidden = false;
      this.shellFrame.packageMount.hidden = false;
      // Select before awaiting anything, so a later route's unmount is ordered after this mount.
      const selected = this.options.packageShell.select(
        { packageIdentity: route.packageIdentity, workspaceId: route.workspaceId },
        "settings",
        destination?.tier,
      );
      if (await this.preparePresentation()) this.renderAll();
      await selected;
      return;
    }

    // A failed unmount still leaves the Shell screen. Only an unacknowledged unmount is
    // recorded as a UI fault; other cleanup failures are logged here.
    await this.options.packageShell.hide().catch(warnUnmountFailure);
    if (this.applicationUpdating || navigation !== this.navigation) return;
    placePackageMount(this.shellFrame.packageMount, "pane");
    this.shellFrame.packageMount.hidden = true;
    this.shellFrame.shellScreen.hidden = false;
    if (await this.preparePresentation()) this.renderAll();
  }

  /** The history entry for a route, or `null` for the Workspace chooser or a Package with unknown tier. */
  private routeEntry(route: ShellRoute, destination?: PackageLinkRoute): NavigationEntry | null {
    if (route.kind === "workspace-chooser") return null;
    if (route.kind === "home") return shellEntry({ page: "home" });
    if (route.kind === "workspace-settings") return shellEntry({ page: "settings", tab: route.tab ?? "general" });
    const packageIdentity = route.kind === "package-instance" ? route.instance.packageIdentity : route.packageIdentity;
    const tier = destination?.tier ?? (this.packageSnapshot ? packageAdmissionTier(this.packageSnapshot, packageIdentity) : null);
    if (!tier) return null;
    const packageName = this.packageDisplayName(packageIdentity);
    try {
      if (route.kind === "package-page") {
        const tab = route.tab ?? "about";
        return { address: formatInternalLink({ packageIdentity, tier, segments: ["_", tab] }),
          label: `${packageName} — ${tab === "configuration" ? "Configuration" : "About"}`, packageName, tier };
      }
      const target = destination?.target;
      // Until the Package reports the resource's label, a followed resource carries the Package's name.
      const address = target && target.segments.length > 0
        ? formatInternalLink({ ...target, packageIdentity, tier })
        : packageRootAddress(packageIdentity, tier);
      return { address, label: packageName, packageName, tier };
    } catch {
      return null;
    }
  }

  private resourceEntry(origin: PackageLinkOrigin, resource: CurrentResource): NavigationEntry | null {
    try {
      return {
        address: formatInternalLink({ ...resource.target, packageIdentity: origin.instance.packageIdentity, tier: origin.tier }),
        label: resource.label,
        packageName: this.packageDisplayName(origin.instance.packageIdentity),
        tier: origin.tier,
      };
    } catch {
      return null;
    }
  }

  private packageDisplayName(packageIdentity: string): string {
    return this.packageSnapshot?.packages.find(({ identity }) => identity === packageIdentity)?.displayName ?? packageIdentity;
  }

  /** Keep unavailable Configuration explicit; never silently substitute About. */
  private availableRoute(route: ShellRoute): ShellRoute {
    if (route.kind !== "package-page" || route.tab === undefined) return route;
    if (route.tab === "configuration") {
      return route;
    }
    return { kind: "package-page", workspaceId: route.workspaceId, packageIdentity: route.packageIdentity };
  }

  /** Selects a Package page tab and keeps keyboard focus on it, because rendering replaces the tabs. */
  private async selectPackagePageTab(tab: string | undefined): Promise<void> {
    const route = this.selectedRoute;
    if (route.kind !== "package-page" || (tab !== "about" && tab !== "configuration")) return;
    if ((route.tab ?? "about") === tab) return;
    this.packagePageTabFocus = true;
    await this.navigate({
      kind: "package-page",
      workspaceId: route.workspaceId,
      packageIdentity: route.packageIdentity,
      ...(tab === "configuration" ? { tab } : {}),
    });
  }

  private setRoute(route: ShellRoute): void {
    if (route.kind === "package-page") {
      const current = this.packagePage.current();
      if (!current || current.packageIdentity !== route.packageIdentity || current.workspaceId !== route.workspaceId) {
        this.packagePage.close();
        this.packagePage.open({ workspaceId: route.workspaceId, packageIdentity: route.packageIdentity }, this.packageSnapshot);
      }
    } else {
      this.packagePage.close();
    }
    this.linkPending = false;
    this.selectedRoute = route;
    if (this.pendingMemberRemoval && !this.isCurrentMemberRemoval(this.pendingMemberRemoval)) this.pendingMemberRemoval = null;
    this.renderChrome();
    this.options.onRouteChange?.(route);
  }

  private async preparePresentation(): Promise<boolean> {
    const model = this.workspaceModel;
    if (!model) return false;
    const revision = ++this.presentationRevision;
    const workspaceId = routeWorkspaceId(this.selectedRoute);
    const presentation = await buildShellPresentation(model, workspaceId);
    if (this.applicationUpdating || revision !== this.presentationRevision) return false;
    this.workspacePresentation = presentation;
    this.presentedMembership = workspaceId ? model.memberships[workspaceId] ?? null : null;
    return true;
  }

  private renderAll(): void {
    if (this.applicationUpdating) return;
    this.renderChrome();
    this.renderSelectedScreen();
  }

  private deactivatePackage(): void {
    this.links.invalidate();
    this.linkFeedback.clear();
    this.lastLink = null;
    if (this.selectedRoute.kind === "package-instance" || isPackageConfiguration(this.selectedRoute)) {
      void this.options.packageShell.hide().catch(warnUnmountFailure);
    }
    placePackageMount(this.shellFrame.packageMount, "pane");
    this.shellFrame.packageMount.hidden = true;
    this.shellFrame.shellScreen.hidden = false;
  }

  private renderSelectedScreen(): void {
    if (this.applicationUpdating) return;
    if (!this.workspacePresentation || this.selectedRoute.kind === "package-instance") return;
    if (this.selectedRoute.kind === "package-page") {
      this.shellFrame.shellScreen.innerHTML = renderShell(this.workspacePresentation, this.selectedRoute, {
        packagePage: `${renderPackageSnapshotFailure(this.packageSnapshotFailed && !this.packageSnapshotFailureDismissed, this.packageSnapshot !== null)}${this.packagePage.render(this.packageSnapshot, this.selectedRoute.tab ?? "about", this.configurationUnavailable)}${this.configurationUnavailable ? '<p role="alert">Configuration is unavailable. The Package must be active and declare a settings view. Try reopening it after refreshing.</p>' : ""}`,
      });
      this.bindSelectedScreen();
      const pageOpened = this.packagePage.takeFocusRequest();
      const tabSelected = this.packagePageTabFocus;
      this.packagePageTabFocus = false;
      if (!hasQueries(this.shellFrame.shellScreen)) return;
      if (pageOpened) {
        this.shellFrame.shellScreen.querySelector<HTMLElement>("[data-package-page-focus]")?.focus();
      } else if (tabSelected) {
        // Rendering replaced the tabs, so return keyboard focus to the selected one.
        this.shellFrame.shellScreen.querySelector<HTMLElement>(`[data-package-page-tab="${this.selectedRoute.tab ?? "about"}"]`)?.focus();
      }
      return;
    }
    const packageSettings = this.selectedRoute.kind === "workspace-settings" && this.selectedRoute.tab === "packages"
      ? `${renderPackageSnapshotFailure(this.packageSnapshotFailed && !this.packageSnapshotFailureDismissed, this.packageSnapshot !== null)}${this.packageManagement.renderMessage(this.packageSnapshot)}${this.packageManagement.renderPanel(this.packageSnapshot)}${renderPackageInstanceSettings(
        this.packagePresentation,
        this.packageActionTargets,
        this.options.packageVisibility,
      )}${this.packageManagement.renderRegistrations(this.packageSnapshot)}`
      : undefined;
    const drafts = this.selectedScreenDrafts();
    const editingAgentId = this.editingAgentId !== null
      && this.workspacePresentation.workspace?.members.some(({ agentId, canRenameAgent }) => canRenameAgent && agentId === this.editingAgentId)
      ? this.editingAgentId
      : null;
    this.editingAgentId = editingAgentId;
    const membership = this.presentedMembership;
    const pending = this.pendingMemberRemoval;
    const screen = this.shellFrame.shellScreen;
    const memberRemovalFocus = pending && pending === this.renderedMemberRemoval
      ? ["[data-confirm-member-removal]", "[data-cancel-member-removal]"].find((selector) =>
        screen.querySelector(selector) === screen.ownerDocument.activeElement)
      : undefined;
    this.replacingScreen = true;
    try {
      screen.innerHTML = renderShell(
        this.workspacePresentation,
        this.selectedRoute,
        {
          packageSettings,
          editingAgentId,
          pendingMemberRemoval: pending && membership?.workspaceId === pending.workspaceId ? pending.subject : undefined,
          hidePersonRemoval: membership?.workspaceId !== routeWorkspaceId(this.selectedRoute),
          packageInstallOpen: this.packageManagement.state().kind !== "closed",
          ...(this.selectedRoute.kind === "home" ? { home: this.homeInput() } : {}),
        },
      );
    } finally {
      this.replacingScreen = false;
    }
    this.renderedRoute = this.selectedRoute;
    this.renderedMemberRemoval = pending;
    this.bindSelectedScreen();
    if (hasQueries(screen)) restoreDrafts(screen, drafts);
    if (memberRemovalFocus) {
      const button = screen.querySelector<HTMLButtonElement>(memberRemovalFocus);
      if (button && !button.disabled) button.focus();
      else screen.querySelector<HTMLButtonElement>("[data-cancel-member-removal]")?.focus();
    }
    this.focusPackageInstallStep();
    this.focusSettingsTab();
  }

  /**
   * What the Person is typing survives a render caused by something else, such as a notice hiding
   * itself or a roster update, but never carries over to a different screen. Workspace settings
   * tabs are one screen for this: a tab the Person leaves keeps its drafts until they return to
   * it, while they stay in that Workspace's settings.
   */
  private selectedScreenDrafts(): readonly Draft[] {
    const route = this.selectedRoute;
    const previous = this.renderedRoute;
    const screen = this.shellFrame.shellScreen;
    const sameScreen = previous !== null && JSON.stringify(previous) === JSON.stringify(route);
    if (route.kind !== "workspace-settings") {
      this.settingsDrafts = null;
      return sameScreen && hasQueries(screen) ? captureDrafts(screen) : [];
    }
    const fromSettings = previous?.kind === "workspace-settings" && previous.workspaceId === route.workspaceId;
    if (!fromSettings || this.settingsDrafts?.workspaceId !== route.workspaceId) {
      this.settingsDrafts = { workspaceId: route.workspaceId, tabs: new Map() };
    }
    if (!fromSettings || !hasQueries(screen)) return [];
    const captured = captureDrafts(screen);
    if (sameScreen) return captured;
    // The tab that is no longer shown keeps its fields, without focus, for when the Person returns.
    this.settingsDrafts.tabs.set(previous.tab ?? "general", captured.map((draft) => ({ ...draft, focused: false })));
    return this.settingsDrafts.tabs.get(route.tab ?? "general") ?? [];
  }

  /**
   * Home's launcher and Recent, from what the Shell already holds: the Package snapshot and
   * visibility setting, and this Workspace's history. Home itself is left out of Recent.
   */
  private homeInput(): HomeInput {
    const home = formatShellAddress({ page: "home" });
    this.homeRecent = this.navigationHistory.recent().filter(({ address }) => address !== home);
    const packages = this.packageSnapshot === null ? null : packageRows(this.packagePresentation)
      .filter(({ actionIndex }) => {
        const instance = this.packageActionTargets[actionIndex];
        return instance !== undefined && !this.options.packageVisibility.isHidden(instance);
      })
      .map(({ actionIndex, name, tier, availability }) => ({ id: String(actionIndex), name, tier, availability }));
    return { packages, recent: this.homeRecent };
  }

  /** Selects a Workspace settings tab. Each tab replaces the current history entry with its own address. */
  private async selectSettingsTab(tab: string | undefined, focus: boolean): Promise<void> {
    const route = this.selectedRoute;
    const selected = SETTINGS_TABS.find(({ id }) => id === tab)?.id;
    if (route.kind !== "workspace-settings" || !selected || (route.tab ?? "general") === selected) return;
    this.settingsTabFocus = focus;
    await this.navigate(shellRoute({ page: "settings", tab: selected }, route.workspaceId), false, undefined, "replace");
  }

  /** Rendering replaced the tabs, so return keyboard focus to the selected one. */
  private focusSettingsTab(): void {
    if (!this.settingsTabFocus || this.selectedRoute.kind !== "workspace-settings") return;
    this.settingsTabFocus = false;
    if (!hasQueries(this.shellFrame.shellScreen)) return;
    this.shellFrame.shellScreen.querySelector<HTMLElement>(`[data-settings-tab="${this.selectedRoute.tab ?? "general"}"]`)?.focus();
  }

  /** Home's Package tiles, Recent entries and its link to the Packages tab. */
  private bindHome(screen: HTMLElement): void {
    screen.querySelectorAll<HTMLButtonElement>("[data-home-package]").forEach((button) => {
      button.addEventListener("click", () => {
        const instance = this.packageActionTargets[Number(button.dataset.homePackage)];
        if (instance) void this.navigate({ kind: "package-instance", instance });
      });
    });
    const recent = this.homeRecent;
    screen.querySelectorAll<HTMLButtonElement>("[data-home-recent]").forEach((button) => {
      button.addEventListener("click", () => {
        const entry = recent[Number(button.dataset.homeRecent)];
        if (entry) void this.openAddress(entry.address);
      });
    });
    screen.querySelector<HTMLButtonElement>("[data-home-settings]")?.addEventListener("click", () => {
      const workspaceId = routeWorkspaceId(this.selectedRoute);
      if (workspaceId) void this.navigate({ kind: "workspace-settings", workspaceId, tab: "packages" });
    });
  }

  private bindSettingsTabs(screen: HTMLElement): void {
    screen.querySelectorAll<HTMLButtonElement>("[data-settings-tab]").forEach((button) => {
      button.addEventListener("click", () => { void this.selectSettingsTab(button.dataset.settingsTab, true); });
    });
    screen.querySelector<HTMLElement>("[data-settings-tabs]")?.addEventListener("keydown", (event) => {
      const route = this.selectedRoute;
      if (route.kind !== "workspace-settings") return;
      const key = (event as KeyboardEvent).key;
      const index = SETTINGS_TABS.findIndex(({ id }) => id === (route.tab ?? "general"));
      const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
      const next = key === "Home" ? SETTINGS_TABS[0] : key === "End" ? SETTINGS_TABS.at(-1)
        : step ? SETTINGS_TABS[(index + step + SETTINGS_TABS.length) % SETTINGS_TABS.length] : undefined;
      if (!next) return;
      event.preventDefault();
      void this.selectSettingsTab(next.id, true);
    });
  }

  /** Starts or ends editing an Agent's name in place, and moves focus to the field or the name. */
  private editAgentName(agentId: string | null): void {
    const previous = this.editingAgentId;
    this.editingAgentId = agentId;
    this.renderSelectedScreen();
    if (!hasQueries(this.shellFrame.shellScreen)) return;
    const members = this.workspacePresentation?.workspace?.members ?? [];
    if (agentId !== null) {
      const input = this.shellFrame.shellScreen.querySelector<HTMLInputElement>(".member-name-input");
      input?.focus();
      input?.select();
    } else if (previous !== null) {
      const index = members.findIndex((member) => member.agentId === previous);
      this.shellFrame.shellScreen.querySelector<HTMLElement>(`[data-edit-agent="${index}"]`)?.focus();
    }
  }

  private focusPackageInstallStep(): void {
    if (!this.packageManagement.takeFocusRequest() || !hasQueries(this.shellFrame.shellScreen)) return;
    const selector = this.packageManagement.state().kind === "closed"
      ? '[data-package-install-action="open"]'
      : "[data-package-install-focus]";
    this.shellFrame.shellScreen.querySelector<HTMLElement>(selector)?.focus();
  }

  private isCurrentMemberRemoval(target: MemberRemovalTarget): boolean {
    const route = this.selectedRoute;
    const model = this.workspaceModel;
    return !this.applicationUpdating && route.kind === "workspace-settings" && route.tab === "members"
      && route.workspaceId === target.workspaceId && model?.activeWorkspaceId === target.workspaceId
      && canRemoveMember(model, target);
  }

  private bindMemberRemoval(workspaceId: string): void {
    const screen = this.shellFrame.shellScreen;
    const membership = this.presentedMembership;
    if (membership?.workspaceId !== workspaceId) return;
    const bind = (button: HTMLButtonElement, target: MemberRemovalTarget): void => {
      button.addEventListener("click", () => {
        if (this.workspaceModel?.loading || !screen.contains(button) || !this.isCurrentMemberRemoval(target)) return;
        this.pendingMemberRemoval = target;
        this.renderSelectedScreen();
        screen.querySelector<HTMLElement>("[data-cancel-member-removal]")?.focus();
      });
    };
    screen.querySelectorAll<HTMLButtonElement>("[data-remove-member]").forEach((button) => {
      const id = this.workspacePresentation?.workspace?.members[Number(button.dataset.removeMember)]?.principalId;
      if (id) bind(button, { workspaceId, subject: { kind: "person", id } });
    });
    screen.querySelectorAll<HTMLButtonElement>("[data-remove-device]").forEach((button) => {
      const id = button.dataset.removeDevice;
      if (id) bind(button, { workspaceId, subject: { kind: "device", id } });
    });
    const target = this.pendingMemberRemoval;
    if (!target) return;
    const cancel = (): void => {
      if (this.pendingMemberRemoval !== target) return;
      this.pendingMemberRemoval = null;
      this.renderSelectedScreen();
      const { subject } = target;
      if (subject.kind === "device") {
        Array.from(screen.querySelectorAll<HTMLButtonElement>("[data-remove-device]"))
          .find((button) => button.dataset.removeDevice === subject.id)?.focus();
      } else {
        const index = this.workspacePresentation?.workspace?.members.findIndex(({ principalId }) => principalId === subject.id);
        screen.querySelector<HTMLElement>(`[data-remove-member="${index}"]`)?.focus();
      }
    };
    screen.querySelector<HTMLButtonElement>("[data-cancel-member-removal]")?.addEventListener("click", cancel);
    screen.querySelector<HTMLElement>("[data-member-removal-confirmation]")?.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); cancel(); }
    });
    screen.querySelector<HTMLButtonElement>("[data-confirm-member-removal]")?.addEventListener("click", () => {
      if (this.pendingMemberRemoval !== target || this.workspaceModel?.loading || !this.isCurrentMemberRemoval(target)) return;
      this.pendingMemberRemoval = null;
      this.renderSelectedScreen();
      if (target.subject.kind === "person") void this.options.workspaceActions.removePerson(workspaceId, target.subject.id);
      else void this.options.workspaceActions.removeDevice(workspaceId, target.subject.id);
    });
  }

  private bindDevicePairing(workspaceId: string): void {
    const screen = this.shellFrame.shellScreen;
    const isCurrent = (control: HTMLElement): boolean => !this.applicationUpdating && !this.workspaceModel?.loading
      && this.selectedRoute.kind === "workspace-settings" && this.selectedRoute.tab === "members"
      && this.selectedRoute.workspaceId === workspaceId && this.workspaceModel?.activeWorkspaceId === workspaceId
      && screen.contains(control);
    const copy = screen.querySelector<HTMLButtonElement>("#copy-device-pairing");
    if (copy) this.screenCopySuccess.adopt(copy, `pairing:${workspaceId}`);
    copy?.addEventListener("click", () => {
      if (!isCurrent(copy)) return;
      this.screenCopySuccess.cancel();
      void this.options.workspaceActions.copyDevicePairingInvitation(workspaceId).then((copied) => {
        if (copied === true) this.confirmScreenCopy("#copy-device-pairing", `pairing:${workspaceId}`);
      });
    });
    const refresh = screen.querySelector<HTMLButtonElement>("#refresh-device-pairings");
    refresh?.addEventListener("click", () => {
      if (isCurrent(refresh)) void this.options.workspaceActions.refreshDevicePairings(workspaceId);
    });
    screen.querySelectorAll<HTMLFormElement>("[data-pairing-claim]").forEach((form) => {
      const id = form.dataset.pairingClaim;
      if (!id) return;
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!isCurrent(form)) return;
        const label = form.querySelector<HTMLInputElement>("[data-pairing-label]")?.value.trim();
        const decision = (event.submitter as HTMLButtonElement | null)?.value;
        if (decision === "decline" || (decision === "approve" && label)) {
          void this.options.workspaceActions.decideDevicePairing(workspaceId, id, decision === "decline" ? null : label!);
        }
      });
    });
  }

  private bindPackageManagement(): void {
    const screen = this.shellFrame.shellScreen;
    screen.querySelectorAll<HTMLButtonElement>("[data-package-install-action]").forEach((button) => {
      button.addEventListener("click", () => {
        void this.packageManagement.installAction(button.dataset.packageInstallAction);
      });
    });
    screen.querySelector<HTMLFormElement>("#package-install-path-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const path = screen.querySelector<HTMLInputElement>("#package-install-path");
      if (path) void this.packageManagement.inspectPath(path.value);
    });
    screen.querySelectorAll<HTMLButtonElement>("[data-package-registration-action]").forEach((button) => {
      button.addEventListener("click", () => {
        const identity = this.packageManagement.registrationIdentity(
          this.packageSnapshot,
          Number(button.dataset.packageRegistrationIndex),
        );
        if (identity) {
          void this.packageManagement.registrationAction(
            button.dataset.packageRegistrationAction,
            identity,
            this.packageSnapshot,
          );
        }
      });
    });
    screen.querySelector<HTMLButtonElement>("[data-package-change-restart]")?.addEventListener("click", () => {
      void this.packageManagement.restartAfterChange();
    });
    screen.querySelector<HTMLButtonElement>("[data-package-message-dismiss]")?.addEventListener("click", () => {
      this.packageManagement.dismissMessage();
    });
    screen.querySelectorAll<HTMLButtonElement>("[data-package-registration-page]").forEach((button) => {
      button.addEventListener("click", () => {
        const identity = this.packageManagement.registrationIdentity(
          this.packageSnapshot,
          Number(button.dataset.packageRegistrationPage),
        );
        const workspaceId = routeWorkspaceId(this.selectedRoute);
        if (identity && workspaceId) void this.navigate({ kind: "package-page", workspaceId, packageIdentity: identity });
      });
    });
    const homepageKey = `homepage:${this.packagePage.current()?.packageIdentity ?? ""}`;
    screen.querySelectorAll<HTMLButtonElement>("[data-package-page-action]").forEach((button) => {
      const action = button.dataset.packagePageAction;
      if (action === "copy-homepage") this.screenCopySuccess.adopt(button, homepageKey);
      button.addEventListener("click", () => {
        if (action === "copy-homepage") this.screenCopySuccess.cancel();
        void this.packagePage.action(action, this.packageSnapshot).then((copied) => {
          if (copied === true && action === "copy-homepage") this.confirmScreenCopy('[data-package-page-action="copy-homepage"]', homepageKey);
        });
      });
    });
    screen.querySelectorAll<HTMLButtonElement>("[data-package-page-tab]").forEach((button) => {
      button.addEventListener("click", () => { void this.selectPackagePageTab(button.dataset.packagePageTab); });
    });
    screen.querySelector<HTMLElement>("[data-package-page-tabs]")?.addEventListener("keydown", (event) => {
      const tab = adjacentPackagePageTab(this.selectedRoute, screen, (event as KeyboardEvent).key);
      if (!tab) return;
      event.preventDefault();
      void this.selectPackagePageTab(tab);
    });
    this.bindPackagePageLinks(screen);
  }

  /** Package rows open their Package page through `data-package-page-index`. */
  private bindPackagePageLinks(region: HTMLElement): void {
    region.querySelectorAll<HTMLButtonElement>("[data-package-page-index]").forEach((button) => {
      button.addEventListener("click", () => {
        const instance = this.packageActionTargets[Number(button.dataset.packagePageIndex)];
        if (instance) {
          void this.navigate({ kind: "package-page", workspaceId: instance.workspaceId, packageIdentity: instance.packageIdentity });
        }
      });
    });
  }

  /** Applies a lifecycle result for the Package page, and throws when the operation failed. */
  private async runPageLifecycle(operation: () => Promise<PackageLifecycleResult>): Promise<void> {
    const result = await operation();
    if (result.snapshot) {
      this.packageSnapshot = result.snapshot;
      this.packageSnapshotFailed = false;
    }
    if (result.failure === "refresh" || result.failure === "operation-and-refresh") { this.packageSnapshotFailed = true; this.packageSnapshotFailureDismissed = false; }
    if (result.failure === "operation" || result.failure === "operation-and-refresh") {
      throw new Error("Package lifecycle operation failed");
    }
  }

  private bindSelectedScreen(): void {
    if (!this.workspaceModel || !hasQueries(this.shellFrame.shellScreen)) return;
    this.shellFrame.shellScreen.querySelector<HTMLFormElement>("#create-workspace")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = this.shellFrame.shellScreen.querySelector<HTMLInputElement>("#workspace-name");
      const person = this.shellFrame.shellScreen.querySelector<HTMLInputElement>("#create-person-name");
      if (input && person) void this.options.workspaceActions.createWorkspace(input.value, person.value);
    });
    this.shellFrame.shellScreen.querySelector<HTMLFormElement>("#join-workspace")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = this.shellFrame.shellScreen.querySelector<HTMLTextAreaElement>("#invitation-value");
      const person = this.shellFrame.shellScreen.querySelector<HTMLInputElement>("#join-person-name");
      if (input && person && !this.workspaceModel?.loading) {
        const invitation = input.value;
        input.value = "";
        void this.options.workspaceActions.joinWorkspace(invitation, person.value);
      }
    });
    this.shellFrame.shellScreen.querySelector<HTMLFormElement>("#pair-device")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = this.shellFrame.shellScreen.querySelector<HTMLTextAreaElement>("#pairing-invitation");
      if (!input || this.workspaceModel?.loading || this.applicationUpdating || this.selectedRoute.kind !== "workspace-chooser") return;
      const invitation = input.value.trim();
      input.value = "";
      if ((event.submitter as HTMLButtonElement | null)?.value === "finish") {
        void this.options.workspaceActions.completeDevicePairing(invitation);
      } else {
        void this.options.workspaceActions.claimDevicePairing(invitation);
      }
    });
    const workspaceId = routeWorkspaceId(this.selectedRoute);
    if (workspaceId) {
      this.shellFrame.shellScreen.querySelector<HTMLFormElement>("#rename-workspace")?.addEventListener("submit", (event) => {
        event.preventDefault();
        const name = this.shellFrame.shellScreen.querySelector<HTMLInputElement>("#rename-workspace-name");
        if (name) void this.options.workspaceActions.renameWorkspace(workspaceId, name.value);
      });
      const deletion = this.shellFrame.shellScreen.querySelector<HTMLFormElement>("#delete-workspace");
      const confirmation = deletion?.querySelector<HTMLInputElement>("#delete-workspace-confirm");
      const confirm = deletion?.querySelector<HTMLButtonElement>("button");
      const confirmed = (): boolean => confirmation?.value === deletion?.dataset.workspaceName;
      confirmation?.addEventListener("input", () => { if (confirm) confirm.disabled = !confirmed(); });
      deletion?.addEventListener("submit", (event) => {
        event.preventDefault();
        if (confirmed()) void this.options.workspaceActions.deleteWorkspace(workspaceId);
      });
      this.shellFrame.shellScreen.querySelector<HTMLFormElement>("#rename-person")?.addEventListener("submit", (event) => {
        event.preventDefault();
        const name = this.shellFrame.shellScreen.querySelector<HTMLInputElement>("#rename-person-name");
        if (name) void this.options.workspaceActions.rename(workspaceId, name.value);
      });
      this.shellFrame.shellScreen.querySelector<HTMLFormElement>("#add-agent")?.addEventListener("submit", (event) => {
        event.preventDefault();
        const name = this.shellFrame.shellScreen.querySelector<HTMLInputElement>("#agent-name");
        if (!name) return;
        void this.options.workspaceActions.addAgent(workspaceId, name.value).then(() => {
          // The field kept the name while the Agent was added; clear it once the add succeeded.
          if (this.workspaceModel?.error !== null) return;
          const added = this.shellFrame.shellScreen.querySelector<HTMLInputElement>("#agent-name");
          if (added) added.value = "";
        });
      });
      if (this.selectedRoute.kind === "workspace-settings" && this.selectedRoute.tab === "members") this.bindMemberRemoval(workspaceId);
      this.shellFrame.shellScreen.querySelectorAll<HTMLButtonElement>("[data-remove-agent]").forEach((button) => {
        button.addEventListener("click", () => {
          const member = this.workspacePresentation?.workspace?.members[Number(button.dataset.removeAgent)];
          if (member?.canRemoveAgent && member.agentId) void this.options.workspaceActions.removeAgent(workspaceId, member.agentId);
        });
      });
      this.shellFrame.shellScreen.querySelectorAll<HTMLButtonElement>("[data-edit-agent]").forEach((button) => {
        button.addEventListener("click", () => {
          const member = this.workspacePresentation?.workspace?.members[Number(button.dataset.editAgent)];
          if (member?.canRenameAgent && member.agentId) this.editAgentName(member.agentId);
        });
      });
      this.shellFrame.shellScreen.querySelectorAll<HTMLFormElement>("[data-rename-agent]").forEach((form) => {
        const member = this.workspacePresentation?.workspace?.members[Number(form.dataset.renameAgent)];
        const name = form.querySelector<HTMLInputElement>("input");
        if (!member?.canRenameAgent || !member.agentId || !name) return;
        const agentId = member.agentId;
        let settled = false;
        // Enter or leaving the field saves a changed name; Escape, or an unchanged or empty name, cancels.
        const finish = (save: boolean): void => {
          if (settled) return;
          settled = true;
          const value = name.value.trim();
          const changed = save && value !== "" && value !== member.name;
          this.editAgentName(null);
          if (changed) void this.options.workspaceActions.renameAgent(workspaceId, agentId, value);
        };
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          finish(true);
        });
        name.addEventListener("keydown", (event) => {
          if ((event as KeyboardEvent).key !== "Escape") return;
          event.preventDefault();
          finish(false);
        });
        name.addEventListener("blur", () => { if (!this.replacingScreen) finish(true); });
      });
      const invitation = this.shellFrame.shellScreen.querySelector<HTMLButtonElement>("#copy-invitation");
      if (invitation) this.screenCopySuccess.adopt(invitation, `invitation:${workspaceId}`);
      invitation?.addEventListener("click", () => {
        this.screenCopySuccess.cancel();
        void this.options.workspaceActions.copyInvitation(workspaceId).then((copied) => {
          if (copied === true) this.confirmScreenCopy("#copy-invitation", `invitation:${workspaceId}`);
        });
      });
      if (this.selectedRoute.kind === "workspace-settings" && this.selectedRoute.tab === "members") this.bindDevicePairing(workspaceId);
      for (const selector of ["#refresh-membership", "#retry-membership-refresh", "#retry-member-removal-refresh"]) {
        this.shellFrame.shellScreen.querySelector<HTMLButtonElement>(selector)?.addEventListener("click", () => {
          void this.options.workspaceActions.refreshMembership(workspaceId);
        });
      }
    }
    this.shellFrame.shellScreen.querySelector<HTMLButtonElement>("#retry")?.addEventListener("click", () => {
      void this.options.workspaceActions.retry();
    });
    this.shellFrame.shellScreen.querySelector<HTMLButtonElement>("[data-workspace-error-dismiss]")?.addEventListener("click", () => {
      this.options.workspaceActions.dismissError();
    });
    this.shellFrame.shellScreen.querySelector<HTMLButtonElement>("[data-membership-refresh-dismiss]")?.addEventListener("click", () => {
      this.options.workspaceActions.dismissMembershipRefreshWarning();
    });
    this.bindPackageSnapshotRetry(this.shellFrame.shellScreen);
    this.bindPackageManagement();
    this.bindHome(this.shellFrame.shellScreen);
    this.bindSettingsTabs(this.shellFrame.shellScreen);
    this.shellFrame.shellScreen.querySelectorAll<HTMLButtonElement>("[data-package-action]").forEach((button) => {
      button.addEventListener("click", () => {
        const index = Number(button.dataset.packageActionIndex);
        const instance = this.packageActionTargets[index];
        const row = packageRows(this.packagePresentation).find(({ actionIndex }) => actionIndex === index);
        const action = button.dataset.packageAction;
        if (!instance || !row || !lifecycleActionAllowed(row, action)) return;
        void this.runPackageLifecycle(action, instance);
      });
    });
    this.shellFrame.shellScreen.querySelectorAll<HTMLButtonElement>("[data-package-visibility-index]").forEach((button) => {
      button.addEventListener("click", () => {
        const index = Number(button.dataset.packageVisibilityIndex);
        const instance = this.packageActionTargets[index];
        if (!instance) return;
        // Toggling is the next action, so an earlier result no longer applies.
        this.packageManagement.clearMessage();
        this.options.packageVisibility.setHidden(instance, !this.options.packageVisibility.isHidden(instance));
        this.renderPackageConsumers();
        // Re-rendering replaces the buttons, so return keyboard focus to the toggled one.
        this.shellFrame.shellScreen.querySelector<HTMLButtonElement>(`[data-package-visibility-index="${index}"]`)?.focus();
      });
    });
    this.shellFrame.shellScreen.querySelectorAll<HTMLButtonElement>("[data-package-failure-action]").forEach((button) => {
      button.addEventListener("click", () => {
        const feedback = this.packageLifecycleFeedback;
        const action = button.dataset.packageFailureAction;
        if (!feedback || !isLifecycleAction(action) || action !== feedback.action) return;
        void this.runPackageLifecycle(action, feedback.instance);
      });
    });
  }

  private renderPackageConsumers(): void {
    if (this.applicationUpdating) return;
    const route = this.selectedRoute;
    // Retire a settings frame when its destination disappears, keeping an explicit explanation.
    if (isPackageConfiguration(route) && !this.configurationUnavailable && !this.configurationAvailable(route)) {
      void this.navigate(route, false, undefined, "traverse");
      return;
    }
    this.renderChrome();
    if (this.selectedRoute.kind === "home" || this.selectedRoute.kind === "workspace-settings" || this.selectedRoute.kind === "package-page") {
      this.renderSelectedScreen();
    }
  }

  private bindPackageSnapshotRetry(region: HTMLElement): void {
    region.querySelector<HTMLButtonElement>("[data-package-snapshot-retry]")?.addEventListener("click", () => {
      void this.retryPackageSnapshot();
    });
    region.querySelector<HTMLButtonElement>("[data-package-snapshot-dismiss]")?.addEventListener("click", () => {
      this.packageSnapshotFailureDismissed = true;
      this.renderPackageConsumers();
    });
  }

  private async retryPackageSnapshot(): Promise<void> {
    try {
      this.updatePackages(await this.options.packageShell.refresh());
    } catch {
      this.updatePackageSnapshotFailure();
    }
  }

  private async runPackageLifecycle(
    action: PackageLifecycleAction,
    instance: PackageInstanceKey,
  ): Promise<void> {
    // A new action replaces the previous result in the message area.
    this.packageManagement.clearMessage();
    this.packageLifecycleFeedback = null;
    this.packageLifecycleMessage = null;
    const name = this.packageInstanceName(instance);
    const result = action === "recover"
      ? await this.options.packageShell.recoverBackend(instance)
      : await this.options.packageShell.disposeBackend(instance);
    if (result.snapshot) {
      this.packageSnapshot = result.snapshot;
      this.packageSnapshotFailed = false;
    }
    if (result.failure === "refresh" || result.failure === "operation-and-refresh") {
      { this.packageSnapshotFailed = true; this.packageSnapshotFailureDismissed = false; }
    }
    this.showPackageLifecycleFeedback({ action, instance, name, failure: result.failure });
    this.renderPackageConsumers();
  }

  /**
   * Shows a Recover or Dispose result in the Workspace page's message area.
   * A failed operation keeps what Retry needs; anything else forgets it.
   */
  private showPackageLifecycleFeedback(feedback: PackageLifecycleFeedback): void {
    // A result the person dismissed, or a later action replaced, is not shown again.
    if (this.packageLifecycleFeedback && this.packageManagement.currentMessage() !== this.packageLifecycleMessage) {
      this.packageLifecycleFeedback = null;
      this.packageLifecycleMessage = null;
      return;
    }
    const message = packageLifecycleMessage(feedback);
    this.packageManagement.showMessage(message);
    this.packageLifecycleFeedback = feedback.failure === null ? null : feedback;
    this.packageLifecycleMessage = message;
  }

  private packageInstanceName(instance: PackageInstanceKey): string {
    const index = this.packageActionTargets.findIndex((target) => samePackageInstance(target, instance));
    return packageRows(this.packagePresentation).find(({ actionIndex }) => actionIndex === index)?.name
      ?? instance.packageIdentity;
  }
}

export function shellFrameFromDocument(root: ParentNode = document): ShellFrame {
  const toolbar = root.querySelector<HTMLElement>("#shell-toolbar");
  const shellScreen = root.querySelector<HTMLElement>("#shell-screen");
  const packageMount = root.querySelector<HTMLElement>("#package-mount");
  if (!toolbar || !shellScreen || !packageMount) {
    throw new Error("Shell frame is unavailable");
  }
  const notifications = root.querySelector<HTMLElement>("#shell-notifications") ?? undefined;
  return Object.freeze({ toolbar, shellScreen, packageMount, ...(notifications ? { notifications } : {}) });
}

function shellRoute(address: ShellAddress, workspaceId: string): ShellRoute {
  if (address.page === "home") return { kind: "home", workspaceId };
  return address.tab === "general" ? { kind: "workspace-settings", workspaceId } : { kind: "workspace-settings", workspaceId, tab: address.tab };
}

function shellEntry(address: ShellAddress): NavigationEntry {
  return { address: formatShellAddress(address), label: shellAddressLabel(address), packageName: null, tier: null };
}

function isPackageConfiguration(route: ShellRoute): route is Extract<ShellRoute, { kind: "package-page" }> {
  return route.kind === "package-page" && route.tab === "configuration";
}

/**
 * Where the Package mount sits: the whole pane for a Package UI, or below a
 * Package page's header as that page's Configuration tab panel.
 */
function placePackageMount(mount: HTMLElement, placement: "pane" | "package-page"): void {
  if (typeof mount.setAttribute !== "function") return;
  if (placement === "package-page") {
    mount.setAttribute("data-placement", "package-page");
    mount.setAttribute("role", "tabpanel");
    mount.setAttribute("aria-labelledby", "package-page-tab-configuration");
    mount.removeAttribute("aria-label");
  } else {
    mount.removeAttribute("data-placement");
    mount.removeAttribute("role");
    mount.removeAttribute("aria-labelledby");
    mount.setAttribute("aria-label", "Package interface");
  }
}

/** The tab an arrow, Home, or End key moves to, among the tabs the page shows. */
function adjacentPackagePageTab(route: ShellRoute, screen: HTMLElement, key: string): PackagePageTab | null {
  if (route.kind !== "package-page") return null;
  const tabs = [...screen.querySelectorAll<HTMLElement>("[data-package-page-tab]")]
    .map((tab) => tab.dataset.packagePageTab)
    .filter((tab): tab is PackagePageTab => tab === "about" || tab === "configuration");
  const index = tabs.indexOf(route.tab ?? "about");
  if (index < 0 || tabs.length === 0) return null;
  const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
  const next = key === "Home" ? tabs[0] : key === "End" ? tabs.at(-1) : step ? tabs[(index + step + tabs.length) % tabs.length] : undefined;
  return next ?? null;
}

function hasQueries(element: HTMLElement): boolean {
  return typeof element.querySelector === "function" && typeof element.querySelectorAll === "function";
}

function routeWorkspaceId(route: ShellRoute): string | null {
  return route.kind === "workspace-chooser"
    ? null
    : route.kind === "package-instance" ? route.instance.workspaceId : route.workspaceId;
}

const EYE_OPEN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';

const EYE_CLOSED_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><path d="M2 2l20 20"/></svg>';

function renderPackageInstanceSettings(
  presentation: PackageNavigationPresentation,
  packageActionTargets: readonly PackageInstanceKey[],
  visibility: InstallationPackageVisibility,
): string {
  const rows = packageRows(presentation);
  if (rows.length === 0) return '<p class="empty-state">No Packages are available for this Workspace.</p>';
  return `<div class="package-instance-list">${rows.map((row) => {
    const localMarker = row.installationLocal
      ? '<span class="package-installation-marker">Runs only on this Installation</span>'
      : "";
    const sourceMarker = `<span class="package-source" aria-label="Package source: ${row.sourceLabel}">${row.sourceLabel}</span>`;
    const instance = packageActionTargets[row.actionIndex];
    const visibilityToggle = instance ? packageVisibilityButton(row, visibility.isHidden(instance)) : "";
    return `<article class="package-instance" aria-labelledby="package-instance-name-${row.actionIndex}"><div class="package-instance-summary"><div><h3 id="package-instance-name-${row.actionIndex}"><button type="button" class="package-instance-link" data-package-page-index="${row.actionIndex}" aria-label="${escape(`About ${row.name}`)}">${escape(row.name)}</button></h3><p>${escape(row.availability)}</p>${sourceMarker}${localMarker}</div>${visibilityToggle}</div>
      ${renderPackageInstanceActions(row)}</article>`;
  }).join("")}</div>`;
}

function packageVisibilityButton(row: PackageInstancePresentation, hidden: boolean): string {
  const label = `${hidden ? "Show" : "Hide"} ${row.name} in navigation`;
  return `<button type="button" class="package-visibility-toggle" data-package-visibility-index="${row.actionIndex}" aria-pressed="${hidden ? "false" : "true"}" aria-label="${escape(label)}" title="${escape(label)}">${hidden ? EYE_CLOSED_ICON : EYE_OPEN_ICON}</button>`;
}

/** The message area's copy for a Recover or Dispose result; the slot names the Package. */
function packageLifecycleMessage(feedback: PackageLifecycleFeedback): RegistrationFeedback {
  const verb = feedback.action === "recover" ? "recover" : "dispose";
  const past = feedback.action === "recover" ? "Recovered" : "Disposed";
  const refreshFailed = feedback.failure === "refresh" || feedback.failure === "operation-and-refresh";
  const operationFailed = feedback.failure === "operation" || feedback.failure === "operation-and-refresh";
  const message = operationFailed
    ? `Could not ${verb}${refreshFailed ? ", and Package information could not be refreshed" : ""}.`
    : refreshFailed
      ? `${past}, but Package information could not be refreshed.`
      : `${past}.`;
  return {
    source: "lifecycle",
    identity: feedback.instance.packageIdentity,
    name: feedback.name,
    message,
    failed: feedback.failure !== null,
    restart: false,
    ...(operationFailed ? { retry: feedback.action } : {}),
  };
}

function renderPackageSnapshotFailure(failed: boolean, hasSnapshot: boolean): string {
  if (!failed) return "";
  const message = hasSnapshot
    ? "Package information may be out of date. Showing the latest available Package information."
    : "Package information is unavailable.";
  return renderStatusMessage({ message, failed: true }, "data-package-snapshot-dismiss", '<button type="button" data-package-snapshot-retry>Retry Package information</button>');
}

// Only Package Instances that need recovery get lifecycle controls; healthy rows stay quiet.
function renderPackageInstanceActions(row: PackageInstancePresentation): string {
  if (!row.canRecover) return "";
  const buttons = [
    lifecycleButton("Recover Backend", "recover", row.actionIndex, row.name),
    row.canDispose ? lifecycleButton("Dispose", "dispose", row.actionIndex, row.name) : "",
  ].join("");
  return `<div class="package-instance-actions">${buttons}</div>`;
}

function lifecycleButton(label: string, action: PackageLifecycleAction, index: number, name: string): string {
  return `<button type="button" data-package-action="${action}" data-package-action-index="${index}" aria-label="${label} ${escape(name)}">${label}</button>`;
}

function packageRows(presentation: PackageNavigationPresentation): readonly PackageInstancePresentation[] {
  return [...presentation.teamPackages, ...presentation.privatePackages];
}

function lifecycleActionAllowed(row: PackageInstancePresentation, action: string | undefined): action is PackageLifecycleAction {
  return row.canRecover && (action === "recover" || (action === "dispose" && row.canDispose));
}

/**
 * Logs a failed Package UI unmount for diagnosis; the person sees no change.
 * It logs an Error's message or a bridge error's code, never a payload.
 */
function warnUnmountFailure(error: unknown): void {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
  console.warn("Package UI unmount cleanup failed", { reason: error instanceof Error ? error.message : code ?? typeof error });
}

function isLifecycleAction(action: string | undefined): action is PackageLifecycleAction {
  return action === "recover" || action === "dispose";
}

function samePackageInstance(left: PackageInstanceKey, right: PackageInstanceKey): boolean {
  return left.packageIdentity === right.packageIdentity && left.workspaceId === right.workspaceId;
}

function escape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sameInstance(left: PackageInstanceKey, right: PackageInstanceKey): boolean {
  return left.workspaceId === right.workspaceId && left.packageIdentity === right.packageIdentity;
}
