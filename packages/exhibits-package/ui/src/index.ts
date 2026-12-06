import { adoptPackageStyles, createPanelLayout, installPackageUiKit, typedPackageClient } from "@teamarness/package-ui-sdk";
import exhibitsCss from "./styles.css?raw";
// Retain the CSS asset declared by the Package manifest; the Frame adopts the raw CSS below.
import "./styles.css";
import type { PackageMountContext, PackageSubscription, PackageUnmount, PanelLayout, PanelLayoutState } from "@teamarness/package-ui-sdk";
import type { Change, ExhibitsContract } from "./contract.generated";
import { ExhibitsWorkflows, type DraftList } from "./workflows";

export type { ExhibitsContract };

/**
 * The only sandbox the viewer frame gets: scripts run, nothing else. The content scheme also
 * sends a CSP `sandbox allow-scripts` directive, so the content stays opaque-origin even without
 * this attribute; the attribute keeps the frame's own flags explicit.
 */
export const VIEWER_SANDBOX = "allow-scripts";

const RETRY_LIMIT_MS = 30_000;

/**
 * The page header's status, from state the view already has: the first page of the list and
 * whether the `exhibits.changed` stream is open. It is local known state, like the other
 * Packages' "Up to date"; Exhibits has no peer sync of its own to report.
 */
export type ExhibitsStatus = "loading" | "current" | "reconnecting" | "unavailable";

const STATUS_LABEL: Readonly<Record<ExhibitsStatus, string>> = {
  loading: "Loading",
  current: "Up to date",
  reconnecting: "Reconnecting",
  unavailable: "Unavailable",
};

type ViewerState =
  | { readonly kind: "none" }
  | { readonly kind: "opening"; readonly exhibitId: string }
  | { readonly kind: "open"; readonly exhibitId: string; readonly revision: number; readonly url: string }
  | { readonly kind: "failed"; readonly exhibitId: string }
  | { readonly kind: "deleted"; readonly exhibitId: string };

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { packageError, code } = error as { packageError?: { code?: unknown } | null; code?: unknown };
  if (typeof packageError?.code === "string") return packageError.code;
  return typeof code === "string" ? code : undefined;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  if (className) created.className = className;
  if (text !== undefined) created.textContent = text;
  return created;
}

/** The Exhibits panel's id in the remembered layout, and its widths in CSS pixels. */
export const EXHIBITS_PANEL = { id: "exhibits", defaultWidth: 296, minWidth: 200, maxWidth: 560 } as const;

/**
 * Lays out the page header (the Package title and its status) above the Exhibits panel (the list
 * and its revisions), which sits beside the selection header and the viewer in the SDK panel layout. It owns the one viewer frame, which it creates with the
 * sandbox attribute set before any `src`, and reuses across revisions of the open Draft.
 *
 * The view installs no `message` listener: nothing an Exhibit posts can change Exhibits state.
 */
class ExhibitsView {
  private readonly page: HTMLElement;
  private readonly viewer: HTMLElement;
  private readonly status = element("p", "availability");
  private frame: HTMLIFrameElement | null = null;
  readonly sidebar = element("nav", "exhibits-sidebar");
  /** The panel header's controls (show archived, refresh), rendered by the workflows. */
  readonly sidebarActions = element("div", "exhibits-sidebar-actions");
  readonly details = element("section", "exhibits-details");
  readonly layout: PanelLayout;

  constructor(root: ShadowRoot, title: string, onLayoutChange: (state: PanelLayoutState) => void) {
    const page = element("div", "teamarness-page exhibits-page");
    const header = element("header", "teamarness-page-header");
    this.status.setAttribute("role", "status");
    header.append(element("h1", "teamarness-page-title", title), this.status);
    const shell = element("div", "exhibits-shell");
    page.append(header, shell);
    this.sidebar.setAttribute("aria-label", "Exhibits");
    this.viewer = element("section", "exhibits-viewer");
    this.viewer.setAttribute("aria-label", "Exhibit viewer");
    const main = element("div", "exhibits-main");
    main.append(this.details, this.viewer);
    this.layout = createPanelLayout({
      root: shell,
      left: [{ ...EXHIBITS_PANEL, title: "Exhibits", content: this.sidebar, actions: [this.sidebarActions] }],
      main,
      onChange: onLayoutChange,
    });
    root.append(page);
    this.page = page;
  }

  dispose(): void {
    this.frame = null;
    this.layout.dispose();
    this.page.remove();
  }

  renderStatus(status: ExhibitsStatus): void {
    const label = STATUS_LABEL[status];
    if (this.status.textContent !== label) this.status.textContent = label;
  }

  renderViewer(state: ViewerState, title: string | undefined): void {
    if (state.kind === "open") {
      const frame = this.frame ?? this.createFrame();
      frame.setAttribute("title", `Exhibit: ${title ?? state.exhibitId}`);
      if (frame.getAttribute("src") !== state.url) frame.setAttribute("src", state.url);
      if (!frame.isConnected) this.viewer.replaceChildren(frame);
      return;
    }
    if (state.kind === "opening" && this.frame?.isConnected) return;
    this.frame = null;
    this.viewer.replaceChildren();
    if (state.kind === "none") {
      this.viewer.append(element("p", "exhibits-placeholder", "Select an Exhibit to view it."));
    } else if (state.kind === "opening") {
      this.viewer.append(element("p", "exhibits-placeholder", "Opening…"));
    } else if (state.kind === "deleted") {
      this.viewer.append(element("p", "exhibits-placeholder", "This Exhibit was deleted."));
    } else {
      const notice = element("div", "teamarness-notice teamarness-notice--danger", "This Exhibit could not be opened.");
      notice.setAttribute("role", "alert");
      this.viewer.append(notice);
    }
  }

  private createFrame(): HTMLIFrameElement {
    const frame = element("iframe", "exhibits-frame");
    // The sandbox is set before the first `src`, so the very first load is already sandboxed.
    frame.setAttribute("sandbox", VIEWER_SANDBOX);
    frame.setAttribute("referrerpolicy", "no-referrer");
    this.frame = frame;
    return frame;
  }
}

export async function mount(context: PackageMountContext): Promise<PackageUnmount> {
  const client = typedPackageClient<ExhibitsContract>(context.client);
  const cleanupKit = installPackageUiKit(context.root);
  let cleanupStyles: () => void;
  try {
    cleanupStyles = adoptPackageStyles(context.root, exhibitsCss);
  } catch (error) {
    cleanupKit();
    throw error;
  }

  let disposed = false;
  let list: DraftList = { kind: "loading" };
  let viewer: ViewerState = { kind: "none" };
  let selected: string | undefined;
  let followingHead = true;
  let listGeneration = 0;
  let openGeneration = 0;
  let pendingOpen: string | undefined;
  let subscription: PackageSubscription | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 0;

  const titleOf = (exhibitId: string): string | undefined =>
    list.kind === "ready" ? list.exhibits.find((exhibit) => exhibit.id === exhibitId)?.title : undefined;

  const status = (): ExhibitsStatus => {
    if (list.kind === "loading") return "loading";
    if (list.kind === "failed") return "unavailable";
    return subscription === null ? "reconnecting" : "current";
  };

  const renderStatus = () => {
    if (!disposed) view.renderStatus(status());
  };

  const render = () => {
    if (disposed) return;
    view.renderStatus(status());
    workflows.setDrafts(list);
    view.renderViewer(viewer, selected === undefined ? undefined : titleOf(selected));
  };

  /** Opens a fresh view of `exhibitId`; only the latest open request may change the viewer. */
  const open = async (exhibitId: string): Promise<void> => {
    const generation = ++openGeneration;
    pendingOpen = exhibitId;
    if (viewer.kind !== "open" || viewer.exhibitId !== exhibitId) viewer = { kind: "opening", exhibitId };
    render();
    try {
      const opened = await client.request("exhibit.open", { exhibitId });
      if (disposed || generation !== openGeneration) return;
      pendingOpen = undefined;
      viewer = { kind: "open", exhibitId, revision: opened.revision, url: opened.url };
      workflows.draftViewChanged(exhibitId, opened.revision);
    } catch (error) {
      if (disposed || generation !== openGeneration) return;
      pendingOpen = undefined;
      workflows.draftViewChanged(exhibitId);
      viewer = errorCode(error) === "exhibits.not_found" && viewer.kind === "open"
        ? { kind: "deleted", exhibitId }
        : { kind: "failed", exhibitId };
    }
    render();
  };

  const select = (exhibitId: string) => {
    selected = exhibitId;
    followingHead = true;
    void workflows.selectDraft(exhibitId);
    void open(exhibitId);
  };

  /** Re-reads the first page; when the open Draft moved past the shown revision, re-opens it. */
  const refresh = async (): Promise<void> => {
    const generation = ++listGeneration;
    try {
      const page = await client.request("exhibit.list", {});
      if (disposed || generation !== listGeneration) return;
      list = { kind: "ready", exhibits: page.exhibits, nextBefore: page.nextBefore };
      if (followingHead && viewer.kind === "open") {
        const shown = viewer;
        const listed = page.exhibits.find((exhibit) => exhibit.id === shown.exhibitId);
        if (listed && listed.revision > shown.revision && pendingOpen !== shown.exhibitId) void open(shown.exhibitId);
      }
    } catch {
      if (disposed || generation !== listGeneration) return;
      list = { kind: "failed" };
    }
    render();
  };

  const older = async (): Promise<void> => {
    if (list.kind !== "ready" || list.nextBefore === undefined) return;
    const current = list;
    const generation = ++listGeneration;
    try {
      const page = await client.request("exhibit.list", { before: current.nextBefore });
      if (disposed || generation !== listGeneration) return;
      list = { kind: "ready", exhibits: [...current.exhibits, ...page.exhibits], nextBefore: page.nextBefore };
    } catch {
      if (disposed || generation !== listGeneration) return;
      list = { kind: "failed" };
    }
    render();
  };

  const onChange = (change: Change) => {
    if (disposed) return;
    void workflows.draftChanged(change.exhibitId, change.deleted, change.revision);
    if (selected === change.exhibitId) {
      if (change.deleted) {
        ++openGeneration;
        pendingOpen = undefined;
        viewer = { kind: "deleted", exhibitId: change.exhibitId };
        render();
      } else if (followingHead && (viewer.kind !== "open" || change.revision > viewer.revision)) {
        void open(change.exhibitId);
      }
    }
    void refresh();
  };

  /**
   * Follows `exhibits.changed`. A stream that ends (for example a subscriber left too far
   * behind) is reopened at once and the list re-read; a failing reopen backs off.
   */
  const follow = async (): Promise<void> => {
    let terminated = false;
    try {
      const opened = await client.subscribe("exhibits.changed", {}, onChange, {
        onTerminated: () => {
          terminated = true;
          subscription = null;
          renderStatus();
          scheduleFollow();
        },
      });
      if (disposed || terminated) {
        await opened.close();
        return;
      }
      subscription = opened;
      retryDelay = 0;
      renderStatus();
    } catch {
      renderStatus();
      scheduleFollow();
    }
  };

  const scheduleFollow = () => {
    if (disposed || retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void follow().then(() => (disposed ? undefined : refresh()));
    }, retryDelay);
    retryDelay = Math.min(Math.max(retryDelay * 2, 1_000), RETRY_LIMIT_MS);
  };

  // A layout the person changed before the remembered one arrived wins over it.
  let layoutChanged = false;
  const view = new ExhibitsView(context.root, context.package.displayName, () => {
    layoutChanged = true;
    workflows.layoutChanged();
  });

  const workflows = new ExhibitsWorkflows(client, view.details, view.sidebar, view.sidebarActions, {
    currentResource: (resource) => context.links?.setCurrentResource(resource),
    pin: () => { followingHead = false; ++openGeneration; pendingOpen = undefined; },
    show: (exhibitId, revision, url) => { viewer = { kind: "open", exhibitId, revision, url }; workflows.draftViewChanged(exhibitId, revision); render(); },
    clear: () => { ++openGeneration; followingHead = false; viewer = { kind: "none" }; selected = undefined; render(); },
    selectDraft: select,
    refreshDrafts: refresh,
    refreshView: (id) => { if (followingHead && selected === id) void open(id); },
    olderDrafts: () => void older(),
    layout: () => view.layout.state(),
    restoreLayout: (layout) => { if (!layoutChanged) view.layout.restore(layout); },
  });

  const cleanupNavigation = context.links?.onNavigate((target, signal) => workflows.navigate(target, signal));
  context.links?.setCurrentResource(null);

  const closeSubscription = async () => { await subscription?.close(); };

  try {
    render();
    // Subscribe before the first list, so a change in between is not missed.
    await follow();
    await workflows.start();
    await refresh();
    // The Frame is new on every mount; the Backend keeps the layout, list and selection while the
    // app runs. A link the mount opens wins over the remembered list and selection.
    await workflows.restoreView(!context.links?.initialTarget);
  } catch (error) {
    disposed = true;
    cleanupNavigation?.();
    if (retryTimer) clearTimeout(retryTimer);
    await Promise.allSettled([workflows.dispose(), closeSubscription()]);
    view.dispose();
    cleanupStyles();
    cleanupKit();
    throw error;
  }

  return async () => {
    if (disposed) return;
    disposed = true;
    cleanupNavigation?.();
    if (retryTimer) clearTimeout(retryTimer);
    try {
      const closed = await Promise.allSettled([workflows.dispose(), closeSubscription()]);
      const failed = closed.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    } finally {
      view.dispose();
      cleanupStyles();
      cleanupKit();
    }
  };
}
