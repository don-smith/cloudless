import { boundedLinkLabel, type LinkTarget, type CurrentResource, type PackageSubscription, type PanelLayoutState, type TypedPackageClient } from "@teamarness/package-ui-sdk";
import type {
  Actor, ExhibitsContract, ContentStatus, HistoryPage, OperationStatus, RevisionSummary, SnapshotPage, SnapshotSummary, Summary, ViewState,
} from "./contract.generated";
import { snapshotIdFromTarget } from "./links";
import { icon, iconButton, type IconName } from "./icons";

/** The local Draft list, read by the mount and shown in the one Exhibits list. */
export type DraftList =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly exhibits: readonly Summary[]; readonly nextBefore?: string };

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}
function textButton(label: string, action: () => void, className = "exhibits-text-button"): HTMLButtonElement {
  const result = node("button", label, className);
  result.type = "button";
  result.addEventListener("click", action);
  return result;
}
function operationId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}
function codeOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return "unknown";
  const value = error as { code?: string; packageError?: { code?: string } };
  return value.packageError?.code ?? value.code ?? "unknown";
}
/** "2h ago"-style age; falls back to the raw value when it is not a date. */
export function ago(timestamp: string, now = Date.now()): string {
  const time = new Date(timestamp).getTime();
  if (Number.isNaN(time)) return timestamp;
  const minutes = Math.round((now - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days}d ago`;
  return new Date(time).toLocaleDateString();
}
/** Milliseconds for ordering; an unreadable time sorts last. */
function timeOf(timestamp: string): number {
  const time = new Date(timestamp).getTime();
  return Number.isNaN(time) ? -Infinity : time;
}
/**
 * A Member's display name; signing keys are never shown. The Backend labels an unnamed Member
 * (or every author after a failed lookup) by fingerprint, so no name means the author has left.
 */
function actorName(actor: Actor): string {
  const name = actor.name ?? "Former member";
  return `${name}${actor.kind === "agent" && !name.startsWith("Agent · ") ? " (Agent)" : ""}`;
}
function authorOf(snapshot: SnapshotSummary): string {
  return snapshot.authorName ?? "Former member";
}
/** Exhibit IDs are derived from a name; the Person never types one. A name without ASCII letters or digits gets a random ID. */
function exhibitIdFrom(name: string): string {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  return slug || `exhibit-${operationId().slice(0, 8)}`;
}
const NAME_IN_USE = "Another Exhibit already uses that name. Choose a different name.";
const CONFLICT = "Two people created and shared this Exhibit separately. Both versions are kept. Continue one under a new name to share it again.";
const CONTENT_STATE: Record<string, string> = {
  absent: "Not on this device yet.",
  waiting_for_key: "Waiting for access to this content.",
  queued: "Downloading…",
  fetching: "Downloading…",
  unavailable: "Not available from anyone online right now. It can arrive later.",
  failed: "This content couldn't be verified.",
};

type SharingState = "local" | "pending" | "shared";
const SHARING: Record<SharingState, { readonly icon: IconName; readonly text: string }> = {
  local: { icon: "local", text: "Only on this device" },
  pending: { icon: "sharing", text: "Sharing…" },
  shared: { icon: "shared", text: "Shared" },
};

/** Owns exact workflow selection; async replies may update only the selection that issued them. */
export class ExhibitsWorkflows {
  private generation = 0;
  private navigationSignal: AbortSignal | undefined;
  private navigationMessage = "";
  // Current history and publication observations have independent freshness.
  private draftRefreshGeneration = 0;
  private publicationGeneration = 0;
  private messageGeneration = 0;
  private selectedDraftId: string | undefined;
  private draftHead = 0;
  private draftViewRevision: number | undefined;
  private draftReadPending = false;
  private requestedViewHead = 0;
  private disposed = false;
  private draft: { id: string; history: HistoryPage; revision: number; pinned: boolean } | undefined;
  private draftError = "";
  private publication: OperationStatus | null = null;
  private publicationKnown = false;
  private busy = false;
  // A change notice that arrived while an action was running; re-read once the action ends.
  private draftRefreshOwed = false;
  private message = "";
  private retry: (() => Promise<void>) | undefined;
  private popup: "menu" | "delete" | "deleteRevision" | "rename" | undefined;
  private snapshot: SnapshotSummary | undefined;
  private status: ContentStatus | undefined;
  private snapshots: SnapshotPage | undefined;
  private showArchived = false;
  private sharedGeneration = 0;
  private subscription: PackageSubscription | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = 0;
  private sharedError = "";
  private preferenceError = "";
  private preferenceGeneration = 0;
  private drafts: DraftList = { kind: "loading" };
  // Expanded Exhibits and the selection are kept by the Backend while the app runs.
  private readonly expanded = new Set<string>();
  private viewSaveQueued = false;
  private readonly dismissMenu = (event: Event) => {
    if (this.popup !== "menu") return;
    if (event instanceof KeyboardEvent && event.key !== "Escape") return;
    if (event.type === "pointerdown" && event.composedPath().some((n) => n instanceof Element
      && (n.classList.contains("exhibits-menu") || n.getAttribute("aria-label") === "More actions"))) return;
    this.popup = undefined;
    if (event.type === "pointerdown") {
      // Close in place: rebuilding now would detach the control under the pointer and drop its click.
      for (const menu of this.details.querySelectorAll(".exhibits-menu")) menu.remove();
      this.details.querySelector('[aria-label="More actions"]')?.setAttribute("aria-expanded", "false");
      return;
    }
    this.render();
  };
  private renameValue = "";
  private snapshotShown = false;
  // Last history read per Draft, so its revisions stay listed while a Snapshot is selected.
  private readonly histories = new Map<string, HistoryPage>();
  private pendingPin: number | undefined;

  constructor(
    private readonly client: TypedPackageClient<ExhibitsContract>,
    private readonly details: HTMLElement,
    private readonly sidebar: HTMLElement,
    private readonly sidebarActions: HTMLElement,
    private readonly actions: {
      readonly currentResource?: (resource: CurrentResource | null) => void;
      readonly pin: () => void;
      readonly show: (id: string, revision: number, url: string) => void;
      readonly clear: () => void;
      readonly selectDraft: (id: string) => void;
      readonly refreshDrafts: () => Promise<void>;
      readonly refreshView: (id: string) => void;
      readonly olderDrafts: () => void;
      /** The panel layout now, saved with the list and selection. */
      readonly layout?: () => PanelLayoutState;
      /** Applies a remembered panel layout. */
      readonly restoreLayout?: (layout: PanelLayoutState) => void;
    },
  ) {}

  async start(): Promise<void> {
    // A click anywhere else, Escape, or focus moving into an Exhibit frame closes the menu.
    const root = this.sidebar.getRootNode();
    root.addEventListener("pointerdown", this.dismissMenu, true);
    root.addEventListener("keydown", this.dismissMenu, true);
    this.sidebar.ownerDocument?.defaultView?.addEventListener("blur", this.dismissMenu);
    await this.follow();
    await this.readPreference();
  }

  /**
   * Re-applies the panel layout from before the last remount and, with `restoreSelection`, the
   * list and selection; a vanished item is skipped.
   */
  async restoreView(restoreSelection = true): Promise<void> {
    const generation = this.generation;
    let saved: ViewState;
    try { saved = await this.client.request("view.state", {}); } catch { return; }
    if (this.disposed) return;
    if (saved.layout !== undefined) this.actions.restoreLayout?.(saved.layout);
    if (!restoreSelection) return;
    if (!this.current(generation) || this.selectedDraftId !== undefined || this.snapshot) return;
    for (const id of saved.expanded) this.expanded.add(id);
    const selection = saved.selection;
    if (selection?.kind === "draft") {
      if (this.drafts.kind === "ready" && !this.drafts.exhibits.some((e) => e.id === selection.exhibitId)) { this.renderSidebar(); return; }
      this.pendingPin = selection.revision;
      this.actions.selectDraft(selection.exhibitId);
    } else if (selection?.kind === "snapshot") {
      try {
        const manifest = await this.client.request("snapshot.read", { snapshotId: selection.snapshotId });
        if (this.current(generation) && this.selectedDraftId === undefined && !this.snapshot) await this.selectSnapshot(manifest);
      } catch { this.renderSidebar(); }
    } else this.renderSidebar();
  }

  /** Commit a loading presentation now; remote content never holds bridge completion open. */
  navigate(target: LinkTarget, signal: AbortSignal): void {
    if (this.disposed || signal.aborted) return;
    const generation = ++this.generation;
    this.navigationSignal = signal;
    this.selectedDraftId = undefined; this.draft = undefined; this.snapshot = undefined; this.status = undefined;
    this.busy = false; this.message = ""; this.retry = undefined; this.popup = undefined; this.pendingPin = undefined;
    const id = snapshotIdFromTarget(target);
    this.navigationMessage = id ? "Opening Snapshot…" : "Unsupported Exhibits link";
    this.actions.clear(); this.render();
    signal.addEventListener("abort", () => {
      if (generation === this.generation || this.navigationSignal === signal) {
        ++this.generation; this.actions.currentResource?.(null);
      }
    }, { once: true });
    if (!id) return;
    void this.client.request("snapshot.read", { snapshotId: id }).then((manifest) => {
      if (this.current(generation)) void this.selectSnapshot(manifest, signal);
    }).catch((error: unknown) => {
      if (!this.current(generation)) return;
      this.navigationMessage = codeOf(error) === "exhibits.not_found" ? "Snapshot not found"
        : `Couldn't open Snapshot (${codeOf(error)}). Select the link again to retry.`;
      this.render();
    });
  }

  private reportCurrentResource(): void {
    let resource: CurrentResource | null = null;
    if (!this.disposed && !this.navigationSignal?.aborted) {
      if (this.snapshot) resource = { target: { segments: ["snapshots", this.snapshot.snapshotId] }, label: boundedLinkLabel(this.snapshot.title) };
      else if (this.draft && !this.busy && !this.retry && !this.draftReadPending && this.publicationKnown
        && (!this.publication || ["complete", "cancelled"].includes(this.publication.state))) {
        const draft = this.draft;
        const revision = draft.history.revisions.find((row) => row.revision === draft.revision);
        if (this.draftViewRevision === draft.revision && (draft.pinned || draft.history.head >= this.draftHead)
          && revision?.shared === "shared" && revision.snapshotId) {
          resource = { target: { segments: ["snapshots", revision.snapshotId] }, label: boundedLinkLabel(revision.title) };
        }
      }
    }
    this.actions.currentResource?.(resource);
  }

  /** Saves a panel layout the person changed, with the list and selection. */
  layoutChanged(): void {
    this.saveView();
  }

  /** Coalesces this turn's layout, list and selection changes into one save. */
  private saveView(): void {
    if (this.viewSaveQueued || this.disposed) return;
    this.viewSaveQueued = true;
    queueMicrotask(() => {
      this.viewSaveQueued = false;
      if (this.disposed) return;
      const draft = this.draft;
      const selection: ViewState["selection"] = this.snapshot
        ? { kind: "snapshot", snapshotId: this.snapshot.snapshotId }
        : this.selectedDraftId !== undefined
          ? { kind: "draft", exhibitId: this.selectedDraftId,
            ...(draft?.id === this.selectedDraftId && draft.pinned ? { revision: draft.revision } : {}) }
          : undefined;
      const layout = this.actions.layout?.();
      void this.client.request("view.state", { set: { expanded: [...this.expanded].slice(0, 256),
        ...(layout ? { layout } : {}), ...(selection ? { selection } : {}) } }).catch(() => undefined);
    });
  }

  /** The mount's latest local Draft list. */
  setDrafts(drafts: DraftList): void {
    this.drafts = drafts;
    this.renderSidebar();
  }

  private async readPreference(): Promise<void> {
    const generation = ++this.preferenceGeneration;
    try {
      const preference = await this.client.request("snapshot.preferences", {});
      if (this.disposed || generation !== this.preferenceGeneration) return;
      this.showArchived = preference.showArchived;
      this.preferenceError = "";
    } catch {
      if (this.disposed || generation !== this.preferenceGeneration) return;
      this.preferenceError = "Couldn't read your archive filter.";
    }
    await this.refreshShared();
  }

  async dispose(): Promise<void> {
    this.disposed = true; this.actions.currentResource?.(null); ++this.generation; ++this.sharedGeneration;
    const root = this.sidebar.getRootNode();
    root.removeEventListener("pointerdown", this.dismissMenu, true);
    root.removeEventListener("keydown", this.dismissMenu, true);
    this.sidebar.ownerDocument?.defaultView?.removeEventListener("blur", this.dismissMenu);
    if (this.timer !== undefined) clearTimeout(this.timer);
    await this.subscription?.close();
  }

  private async follow(): Promise<void> {
    let terminated = false;
    const reconnect = () => {
      if (this.disposed || this.timer !== undefined) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.follow().then(() => this.refreshShared());
      }, this.retryDelay);
      this.retryDelay = Math.min(Math.max(this.retryDelay * 2, 1000), 30_000);
    };
    try {
      const subscription = await this.client.subscribe("snapshots.changed", {}, () => {
        void this.refreshShared();
        this.draftNoticed();
      }, {
        onTerminated: () => { terminated = true; this.subscription = undefined; reconnect(); },
      });
      if (this.disposed || terminated) await subscription.close();
      else { this.subscription = subscription; this.retryDelay = 0; }
    } catch { reconnect(); }
  }

  /**
   * Re-reads the selected Draft after a change notice. A committed publication projects its
   * Snapshot, so re-read the Draft's sharing state; while an earlier state is shown, re-read only
   * the pending publication, never the history. While an action is busy the re-read is owed and
   * `run()` repeats this decision when the action finishes.
   */
  private draftNoticed(): void {
    const id = this.selectedDraftId;
    if (id === undefined) return;
    if (this.busy) { this.draftRefreshOwed = true; return; }
    const settling = this.publication && !["committed", "complete", "cancelled"].includes(this.publication.state);
    if (settling) void this.refreshPending(id);
    else void this.draftChanged(id, false);
  }

  async refreshShared(before?: string): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.sharedGeneration;
    const selectionGeneration = this.generation;
    const selected = this.snapshot;
    try {
      const page = await this.client.request("snapshot.list", { showArchived: this.showArchived, ...(before ? { before } : {}) });
      if (this.disposed || generation !== this.sharedGeneration) return;
      this.snapshots = before && this.snapshots ? { ...page, snapshots: [...this.snapshots.snapshots, ...page.snapshots] } : page;
      this.sharedError = "";
      this.renderSidebar();
      if (selected && this.current(selectionGeneration)) {
        // Exact selected IDs remain pinned even when hidden by an archive filter or a new default.
        const [manifest, status] = await Promise.all([
          this.client.request("snapshot.read", { snapshotId: selected.snapshotId }),
          this.client.request("snapshot.status", { snapshotId: selected.snapshotId }),
        ]);
        if (this.current(selectionGeneration) && generation === this.sharedGeneration) {
          this.snapshot = manifest;
          this.status = status;
          if (status.locallyRemoved) { this.snapshotShown = false; this.actions.clear(); }
          this.render();
          // Content that became available (for example after Download) opens without another click.
          if (status.ready && !status.locallyRemoved && !this.snapshotShown) void this.openSnapshot(manifest);
        }
      }
    } catch (error) {
      if (this.disposed || generation !== this.sharedGeneration) return;
      this.sharedError = `Couldn't refresh shared Exhibits (${codeOf(error)}).`;
      this.renderSidebar();
    }
  }

  /** Flips at once; only the newest save's reply may settle the filter, and a failure reverts it. */
  private setShowArchived(desired: boolean): void {
    const generation = ++this.preferenceGeneration;
    const previous = this.showArchived;
    this.showArchived = desired;
    this.renderSidebar();
    void this.client.request("snapshot.preferences", { showArchived: desired }).then(async (preference) => {
      if (this.disposed || generation !== this.preferenceGeneration) return;
      this.showArchived = preference.showArchived;
      this.preferenceError = "";
      await this.refreshShared();
    }).catch((error: unknown) => {
      if (this.disposed || generation !== this.preferenceGeneration) return;
      this.showArchived = previous;
      this.preferenceError = `Couldn't save your archive filter (${codeOf(error)}).`; this.renderSidebar();
    });
  }

  private renderSidebar(): void {
    if (this.disposed) return;
    const archived = iconButton(this.showArchived ? "eye" : "eyeOff", this.showArchived ? "Hide archived" : "Show archived",
      () => this.setShowArchived(!this.showArchived));
    archived.setAttribute("aria-pressed", String(this.showArchived));
    this.sidebarActions.replaceChildren(archived, iconButton("refresh", "Refresh", () => {
      void this.actions.refreshDrafts(); void this.refreshShared();
      if (this.selectedDraftId !== undefined && !this.busy) void this.draftChanged(this.selectedDraftId, false);
    }));

    const list = node("ul", undefined, "exhibits-list");
    const groups = this.groups();
    for (const group of groups) list.append(this.renderGroup(group));

    const body = node("div", undefined, "exhibits-list-body");
    if (this.drafts.kind === "failed") {
      const notice = node("div", undefined, "exhibits-notice exhibits-notice--danger");
      notice.setAttribute("role", "alert");
      notice.append(node("span", "Exhibits could not be loaded."), textButton("Try again", () => void this.actions.refreshDrafts(), "exhibits-text-button exhibits-retry"));
      body.append(notice);
    }
    if (groups.length) body.append(list);
    else if (this.drafts.kind === "loading") body.append(node("p", "Loading Exhibits…", "exhibits-empty"));
    else if (this.drafts.kind === "ready") body.append(node("p", "No Exhibits yet.", "exhibits-empty"));
    if (this.drafts.kind === "ready" && this.drafts.nextBefore !== undefined) body.append(textButton("Show older Exhibits", () => this.actions.olderDrafts(), "exhibits-text-button exhibits-older"));
    if (this.snapshots?.nextBefore) { const cursor = this.snapshots.nextBefore; body.append(textButton("Show more shared Exhibits", () => void this.refreshShared(cursor))); }
    for (const error of [this.sharedError, this.preferenceError].filter(Boolean)) {
      const line = node("p", error, "exhibits-error-line");
      line.append(" ", textButton("Retry", () => void this.readPreference()));
      body.append(line);
    }

    const legend = node("div", undefined, "exhibits-legend");
    for (const [name, text] of [["shared", "Shared"], ["sharing", "Sharing…"], ["local", "Only on this device"], ["warning", "Needs attention"]] as const) {
      const item = node("span"); item.append(icon(name), text); legend.append(item);
    }
    this.sidebar.replaceChildren(body, legend);
  }

  /** One entry per Exhibit: its local Draft (if any) and every visible shared Snapshot. */
  private groups(): { id: string; title: string; draft?: Summary; snapshots: SnapshotSummary[] }[] {
    const groups = new Map<string, { id: string; title: string; draft?: Summary; snapshots: SnapshotSummary[] }>();
    for (const draft of this.drafts.kind === "ready" ? this.drafts.exhibits : []) groups.set(draft.id, { id: draft.id, title: draft.title, draft, snapshots: [] });
    for (const snapshot of this.snapshots?.snapshots ?? []) {
      const group = groups.get(snapshot.exhibitId) ?? { id: snapshot.exhibitId, title: snapshot.title, snapshots: [] };
      group.snapshots.push(snapshot);
      groups.set(snapshot.exhibitId, group);
    }
    return [...groups.values()];
  }

  private selectedExhibit(): string | undefined {
    return this.snapshot?.exhibitId ?? this.selectedDraftId;
  }

  private renderGroup(group: { id: string; title: string; draft?: Summary; snapshots: SnapshotSummary[] }): HTMLLIElement {
    const item = node("li", undefined, "exhibits-group");
    const open = this.expanded.has(group.id);
    if (open) item.classList.add("is-open");
    const row = node("button", undefined, "exhibits-row");
    row.type = "button";
    row.setAttribute("aria-expanded", String(open));
    if (this.selectedExhibit() === group.id) row.setAttribute("aria-current", "true");
    const main = node("span", undefined, "exhibits-row-main");
    main.append(node("span", group.title, "exhibits-item-title"));
    if (group.draft) main.append(node("span", ago(group.draft.updatedAt), "exhibits-row-meta"));
    const badges = node("span", undefined, "exhibits-badges");
    if (group.snapshots.some((s) => s.conflict)) badges.append(this.badge("warning", "Two separate versions"));
    const revisions = this.draft?.id === group.id ? this.draft.history.revisions : [];
    badges.append(group.snapshots.length || revisions.some((r) => r.shared === "shared")
      ? this.badge("shared", "Has shared revisions")
      : this.badge("local", "Only on this device"));
    row.append(icon("chevron", "exhibits-chevron"), main, badges);
    row.addEventListener("click", () => this.toggleGroup(group));
    item.append(row);
    if (open) item.append(this.renderRevisions(group));
    return item;
  }

  private badge(name: IconName, label: string): HTMLSpanElement {
    const badge = node("span", undefined, `exhibits-badge exhibits-badge--${name}`);
    badge.title = label;
    badge.append(icon(name));
    return badge;
  }

  private toggleGroup(group: { id: string; draft?: Summary; snapshots: SnapshotSummary[] }): void {
    if (this.expanded.has(group.id) && this.selectedExhibit() === group.id) {
      this.expanded.delete(group.id);
      this.renderSidebar(); this.saveView();
      return;
    }
    this.expanded.add(group.id);
    if (this.selectedExhibit() === group.id) { this.renderSidebar(); this.saveView(); }
    else if (group.draft) this.actions.selectDraft(group.id);
    else {
      const first = group.snapshots.find((s) => s.defaultVisible) ?? group.snapshots[0];
      if (first) void this.selectSnapshot(first);
    }
  }

  private renderRevisions(group: { id: string; draft?: Summary; snapshots: SnapshotSummary[] }): HTMLUListElement {
    const list = node("ul", undefined, "exhibits-revisions");
    const draft = this.draft?.id === group.id && !this.snapshot ? this.draft : undefined;
    const history = this.draft?.id === group.id ? this.draft.history : this.histories.get(group.id);
    // Each row carries its edit time, so local and shared revisions read in one timeline.
    const rows: { time: number; row: HTMLLIElement }[] = [];
    if (group.draft && !history) {
      if (this.draftError && this.selectedDraftId === group.id) list.append(node("li", this.draftError, "exhibits-revisions-note"));
      else rows.push({ time: timeOf(group.draft.updatedAt), row: this.revisionRow(`Revision ${group.draft.revision}`, "local", false, () => this.actions.selectDraft(group.id), { latest: true, when: ago(group.draft.updatedAt) }) });
    }
    if (group.draft && history) {
      for (const revision of history.revisions) {
        const current = draft?.revision === revision.revision
          || (revision.snapshotId !== undefined && this.snapshot?.snapshotId === revision.snapshotId);
        rows.push({ time: timeOf(revision.updatedAt), row: this.revisionRow(`Revision ${revision.revision}`, revision.shared ?? "local", current,
          () => this.openRevision(group.id, revision.revision, history.head), {
            latest: revision.revision === history.head, when: ago(revision.updatedAt),
          }) });
      }
    }
    // A revision shared from this device is listed once, as that revision.
    const own = new Set(group.draft ? history?.revisions.map((r) => r.snapshotId).filter(Boolean) : []);
    const snapshots = group.snapshots.filter((s) => !own.has(s.snapshotId));
    // The local Draft's own shared root is the viewer's version; other roots are grouped by author.
    const ownRoots = new Set(group.snapshots.filter((s) => own.has(s.snapshotId)).map((s) => s.rootId));
    const roots = new Map<string, SnapshotSummary[]>();
    for (const snapshot of snapshots) if (!ownRoots.has(snapshot.rootId)) roots.set(snapshot.rootId, [...(roots.get(snapshot.rootId) ?? []), snapshot]);
    const sharedRow = (snapshot: SnapshotSummary) => ({
      time: snapshot.editedAt === undefined ? -Infinity : timeOf(snapshot.editedAt),
      row: this.revisionRow(`Shared by ${authorOf(snapshot)}`, snapshot.locallyRemoved ? "removed" : "shared",
        this.snapshot?.snapshotId === snapshot.snapshotId, () => void this.selectSnapshot(snapshot), {
          // A local Draft's head is its latest; Snapshots are "Latest" only without one.
          latest: !group.draft && snapshot.defaultVisible, archived: snapshot.archived, tooltip: snapshot.title,
          ...(snapshot.editedAt !== undefined ? { when: ago(snapshot.editedAt) } : {}),
        }),
    });
    // Newest first; a stable sort keeps listed order among equal or unknown times.
    const newestFirst = (a: { time: number }, b: { time: number }) => b.time - a.time || 0;
    if (group.snapshots.some((s) => s.conflict) && new Set(group.snapshots.map((s) => s.rootId)).size > 1) {
      // Separately created versions stay apart, each under its author.
      if (ownRoots.size) list.append(node("li", "Your version", "exhibits-version"));
      rows.push(...snapshots.filter((s) => ownRoots.has(s.rootId)).map(sharedRow));
      list.append(...rows.sort(newestFirst).map((r) => r.row));
      for (const shared of roots.values()) {
        list.append(node("li", `${authorOf(shared[0]!)}'s version`, "exhibits-version"));
        list.append(...shared.map(sharedRow).sort(newestFirst).map((r) => r.row));
      }
    } else {
      rows.push(...snapshots.map(sharedRow));
      list.append(...rows.sort(newestFirst).map((r) => r.row));
    }
    if (draft?.history.nextBefore) {
      const more = node("li"); more.append(textButton("Show older revisions", () => this.olderRevisions(draft))); list.append(more);
    }
    if (!list.childElementCount) list.append(node("li", "Nothing to show. Archived items are hidden.", "exhibits-revisions-note"));
    return list;
  }

  private revisionRow(label: string, state: SharingState | "removed", current: boolean, select: () => void,
    extra: { latest?: boolean; when?: string; archived?: boolean; tooltip?: string }): HTMLLIElement {
    const item = node("li");
    const row = node("button", undefined, `exhibits-revision${extra.archived ? " is-archived" : ""}`);
    row.type = "button";
    if (current) row.setAttribute("aria-current", "true");
    if (extra.tooltip) row.title = extra.tooltip;
    const status = node("span", undefined, `exhibits-status exhibits-status--${state}`);
    status.title = state === "removed" ? "Shared · removed from this device" : SHARING[state].text;
    // Local-only revisions stay unmarked so shared ones stand out.
    if (state !== "local") status.append(icon(state === "removed" ? "removed" : SHARING[state].icon));
    row.append(status, node("span", label, "exhibits-revision-label"));
    if (extra.latest) row.append(node("span", "Latest", "exhibits-tag"));
    if (extra.archived) { const archived = this.badge("archive", "Archived"); row.append(archived); }
    if (extra.when) row.append(node("span", extra.when, "exhibits-when"));
    row.addEventListener("click", select);
    item.append(row);
    return item;
  }

  /** Shows one listed revision: the head follows the Draft, an older one is pinned. */
  private openRevision(id: string, revision: number, head: number): void {
    const draft = this.draft?.id === id && !this.snapshot ? this.draft : undefined;
    if (draft) { this.viewRevision(draft, revision); return; }
    this.pendingPin = revision === head ? undefined : revision;
    this.actions.selectDraft(id);
  }

  private viewRevision(draft: NonNullable<ExhibitsWorkflows["draft"]>, revision: number): void {
    if (revision === draft.history.head) { if (draft.pinned) this.actions.selectDraft(draft.id); return; }
    if (draft.pinned && draft.revision === revision) return;
    const generation = this.generation;
    const { history } = draft;
    draft.pinned = true; draft.revision = revision; this.actions.pin(); this.saveView();
    void this.run(async () => {
      const opened = await this.client.request("draft.revision.open", { exhibitId: draft.id, incarnation: history.incarnation, revision });
      if (this.current(generation)) this.actions.show(draft.id, opened.revision, opened.url);
    });
  }

  private olderRevisions(draft: NonNullable<ExhibitsWorkflows["draft"]>): void {
    const generation = this.generation;
    const { history } = draft;
    void this.run(async () => {
      const refreshGeneration = this.draftRefreshGeneration;
      try {
        const page = await this.client.request("draft.history", { exhibitId: draft.id, before: history.nextBefore });
        if (this.currentDraftRefresh(generation, refreshGeneration) && draft.history === history) {
          draft.history = { ...page, revisions: [...history.revisions, ...page.revisions] };
          this.histories.set(draft.id, draft.history);
        }
      } catch (error) {
        if (this.currentDraftRefresh(generation, refreshGeneration) && draft.history === history) throw error;
      }
    });
  }

  /** Shows exactly what the team receives for a revision this device shared. */
  private async openSharedCopy(snapshotId: string): Promise<void> {
    const listed = this.snapshots?.snapshots.find((s) => s.snapshotId === snapshotId);
    if (listed) { await this.selectSnapshot(listed); return; }
    const generation = this.generation;
    await this.run(async () => {
      const manifest = await this.client.request("snapshot.read", { snapshotId });
      if (this.current(generation)) void this.selectSnapshot(manifest);
    });
  }

  private async selectSnapshot(snapshot: SnapshotSummary, signal?: AbortSignal): Promise<void> {
    this.navigationSignal = signal; this.navigationMessage = "";
    const generation = ++this.generation;
    this.selectedDraftId = undefined; this.draft = undefined; this.snapshot = snapshot; this.status = undefined; this.busy = false;
    const visibleShared = this.snapshots?.snapshots.some((row) => row.snapshotId === snapshot.snapshotId);
    const visibleLocal = this.drafts.kind === "ready" && this.drafts.exhibits.some((row) => row.id === snapshot.exhibitId)
      && this.histories.get(snapshot.exhibitId)?.revisions.some((row) => row.snapshotId === snapshot.snapshotId);
    if (visibleShared || visibleLocal) this.expanded.add(snapshot.exhibitId);
    this.saveView(); this.renameValue = ""; this.pendingPin = undefined; this.snapshotShown = false;
    this.message = ""; this.retry = undefined; this.popup = undefined; this.actions.clear(); this.render(); this.renderSidebar();
    if (snapshot.locallyRemoved) return;
    await this.openSnapshot(snapshot, generation);
  }

  private async openSnapshot(snapshot: SnapshotSummary, generation = this.generation): Promise<void> {
    if (this.status?.locallyRemoved ?? snapshot.locallyRemoved) return;
    await this.run(async () => {
      const opened = await this.client.request("snapshot.open", { snapshotId: snapshot.snapshotId });
      if (!this.current(generation)) return;
      this.status = opened;
      if (opened.ready && opened.url) { this.snapshotShown = true; this.actions.show(snapshot.exhibitId, 0, opened.url); }
    });
  }

  private render(): void {
    this.reportCurrentResource();
    if (this.navigationMessage) this.details.replaceChildren(node("p", this.navigationMessage, "exhibits-loading"));
    else if (this.snapshot) this.renderSnapshot(); else this.renderDraft();
    this.renderSidebar();
  }

  /** Header bar: title, state, toolbar; then one detail line and any notices. */
  private header(title: string, state: { icon: IconName; text: string; prefix?: string }, byline: HTMLElement | undefined,
    tools: HTMLElement[], menu: HTMLElement[]): HTMLDivElement {
    const content = node("div", undefined, "exhibits-header");
    const bar = node("div", undefined, "exhibits-header-bar");
    const heading = node("div", undefined, "exhibits-header-title");
    const sub = node("span", undefined, "exhibits-header-sub");
    if (state.prefix) sub.append(`${state.prefix} · `);
    sub.append(icon(state.icon), state.text);
    heading.append(node("h2", title), sub);
    const toolbar = node("div", undefined, "exhibits-toolbar");
    toolbar.append(...tools);
    if (menu.length) {
      toolbar.append(node("span", undefined, "exhibits-toolbar-separator"));
      const more = iconButton("more", "More actions", () => { this.popup = this.popup === "menu" ? undefined : "menu"; this.render(); });
      more.setAttribute("aria-expanded", String(this.popup === "menu"));
      toolbar.append(more);
    }
    bar.append(heading, toolbar);
    if (this.popup === "menu" && menu.length) {
      const list = node("div", undefined, "exhibits-menu");
      list.append(...menu);
      bar.append(list);
    }
    content.append(bar);
    if (byline) content.append(byline);
    return content;
  }

  private menuItem(name: IconName, label: string, action: () => void, danger = false): HTMLButtonElement {
    const item = node("button", undefined, `exhibits-menu-item${danger ? " is-danger" : ""}`);
    item.type = "button";
    item.append(icon(name), label);
    item.addEventListener("click", () => { this.popup = undefined; action(); });
    return item;
  }

  private notice(name: IconName, text: string, tone: "attention" | "danger" | "info" = "attention", ...controls: HTMLElement[]): HTMLDivElement {
    const notice = node("div", undefined, `exhibits-notice exhibits-notice--${tone}`);
    if (tone === "danger") notice.setAttribute("role", "alert");
    notice.append(icon(name), node("span", text), ...controls);
    return notice;
  }

  private byline(verb: string, who: string, kind: Actor["kind"], when?: string, extra?: string): HTMLParagraphElement {
    const line = node("p", undefined, "exhibits-byline");
    const name = node("b");
    name.append(icon(kind === "agent" ? "agent" : "person"), who);
    line.append(`${verb} by `, name);
    if (when) line.append(` · ${when}`);
    if (extra) line.append(node("span", extra, "exhibits-byline-extra"));
    return line;
  }

  /** Status messages and the exact-retry control shared by both headers. */
  private footer(content: HTMLElement): void {
    if (this.retry) {
      const retry = this.retry;
      content.append(this.notice("warning", this.message, "danger", textButton("Retry", () => void this.run(retry))));
    } else if (this.message) {
      const message = node("p", this.message, "exhibits-message");
      message.setAttribute("role", "status");
      content.append(message);
    }
    for (const control of content.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")) {
      if (this.busy || (this.retry && control.textContent !== "Retry")) control.disabled = true;
    }
  }

  /** A local action takes ownership of the surviving selection, never of an old link read. */
  private snapshotAction(snapshot: SnapshotSummary, action: (generation: number) => void): void {
    if (this.disposed || this.busy || this.snapshot !== snapshot) return;
    if (this.navigationSignal) {
      this.navigationSignal = undefined;
      ++this.generation;
    }
    action(this.generation);
  }

  private renderSnapshot(): void {
    const snapshot = this.snapshot;
    if (this.disposed || !snapshot) return;
    const removed = this.status?.locallyRemoved ?? snapshot.locallyRemoved;
    const retention = () => this.snapshotAction(snapshot, (generation) => {
      const request = { snapshotId: snapshot.snapshotId, operationId: operationId() };
      const operation = removed ? "snapshot.restore" : "snapshot.remove";
      void this.run(async () => {
        const status = await this.client.request(operation, request);
        if (!this.current(generation)) return;
        this.status = status;
        this.message = removed ? "Downloading to this device…" : "Removed from this device. The team still has it.";
        if (!removed) { this.snapshotShown = false; this.actions.clear(); }
        void this.refreshShared();
      });
    });
    const archive = () => this.snapshotAction(snapshot, (generation) => {
      const request = { snapshotId: snapshot.snapshotId, archived: !snapshot.archived, operationId: operationId() };
      const apply = async () => {
        const result = await this.client.request("snapshot.archive", request);
        if (this.current(generation)) {
          this.message = result.state === "complete" ? (request.archived ? "Archived for everyone." : "Unarchived for everyone.") : `Archiving is ${result.state}.`;
          if (result.state !== "complete") this.retry = apply;
          void this.refreshShared();
        }
      };
      void this.run(apply);
    });
    const primary = removed
      ? iconButton("download", "Download to this device", retention, "is-primary")
      : snapshot.conflict
        ? iconButton("branch", "Continue under a new name", () => { this.popup = "rename"; this.renameValue = ""; this.render(); }, "is-primary")
        : iconButton("branch", "Create Draft from share", () => this.snapshotAction(snapshot, generation => this.continueInto(snapshot, snapshot.exhibitId, generation)), "is-primary");
    const menu = [
      this.menuItem("archive", snapshot.archived ? "Unarchive for everyone" : "Archive for everyone", archive),
      this.menuItem(removed ? "download" : "removed", removed ? "Download to this device" : "Remove from this device", retention),
      this.menuItem("refresh", "Check availability", () => this.snapshotAction(snapshot, generation => void this.run(async () => {
        const status = await this.client.request("snapshot.status", { snapshotId: snapshot.snapshotId });
        if (this.current(generation)) { this.status = status; if (status.locallyRemoved) { this.snapshotShown = false; this.actions.clear(); } }
      }))),
    ];
    const content = this.header(snapshot.title,
      removed ? { icon: "removed", text: "Removed from this device" } : { icon: "shared", text: snapshot.archived ? "Shared · Archived" : "Shared" },
      this.byline("Shared", authorOf(snapshot), "person"), [primary], menu);
    if (this.popup === "rename") content.append(this.renamePopover(snapshot));
    if (snapshot.conflict) content.append(this.notice("warning", CONFLICT));
    if (removed) content.append(this.notice("removed", "Removed from this device. Download it to view it again.", "info"));
    else if (this.status && !this.status.ready) {
      const states = this.status.states.filter((s) => s.state !== "present");
      const worst = states.find((s) => s.state === "failed") ?? states.find((s) => s.state === "unavailable") ?? states[0];
      const text = worst ? `${CONTENT_STATE[worst.state] ?? "Not ready yet."}${worst.reason !== "none" ? ` (${worst.reason})` : ""}` : "Not ready yet.";
      content.append(this.notice(worst?.state === "failed" ? "warning" : "sharing", text, worst?.state === "failed" ? "danger" : "info"));
    }
    this.footer(content);
    this.details.replaceChildren(content);
  }

  private renamePopover(snapshot: SnapshotSummary): HTMLFormElement {
    const form = node("form", undefined, "exhibits-popover");
    const label = node("label", "Name for your copy");
    const input = node("input"); input.value = this.renameValue; input.required = true; input.maxLength = 80;
    input.addEventListener("input", () => { this.renameValue = input.value; });
    label.append(input);
    const actions = node("div", undefined, "exhibits-popover-actions");
    actions.append(textButton("Cancel", () => { this.popup = undefined; this.render(); }, "exhibits-button"));
    const go = node("button", "Continue", "exhibits-button is-primary"); go.type = "submit";
    actions.append(go);
    form.append(node("p", "Your copy becomes a new Exhibit. Nothing is shared until you share it."), label, actions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const title = input.value.trim();
      if (!title) return;
      const exhibitId = exhibitIdFrom(title);
      // Continuing into a listed Exhibit would replace or join it; ask for another name instead.
      if (this.groups().some((g) => g.id === exhibitId)) { this.message = NAME_IN_USE; this.render(); return; }
      this.popup = undefined;
      this.snapshotAction(snapshot, generation => this.continueInto(snapshot, exhibitId, generation, title));
    });
    return form;
  }

  /**
   * Continues a Snapshot into a private Draft. Continuing into the same Exhibit replaces its
   * local Draft as a new revision (history kept). The guard and the operation identity are
   * captured once and reused by every retry. A `title` names a new Exhibit and never replaces.
   */
  private continueInto(snapshot: SnapshotSummary, exhibitId: string, generation: number, title?: string): void {
    const mayReplace = title === undefined;
    const id = operationId();
    let request: ExhibitsContract["requests"]["snapshot.continue"]["request"] | undefined;
    void this.run(async () => {
      if (!request) {
        let guard: HistoryPage | undefined;
        if (mayReplace) {
          try { guard = await this.client.request("draft.history", { exhibitId }); }
          catch (error) { if (codeOf(error) !== "exhibits.not_found") throw error; }
        }
        request = { exhibitId, snapshotId: snapshot.snapshotId, operationId: id, expectedRevision: guard?.head ?? 0,
          ...(guard ? { incarnation: guard.incarnation } : {}), ...(title !== undefined ? { title } : {}) };
      }
      try { await this.client.request("snapshot.continue", request); }
      catch (error) {
        // A new name whose ID an unlisted Exhibit already has: the same request can never succeed.
        if (!mayReplace && codeOf(error) === "exhibits.revision_conflict") { if (this.current(generation)) this.message = NAME_IN_USE; return; }
        throw error;
      }
      if (this.current(generation)) { await this.actions.refreshDrafts(); if (this.current(generation)) this.actions.selectDraft(exhibitId); }
    });
  }

  async selectDraft(id: string): Promise<void> {
    this.navigationSignal = undefined; this.navigationMessage = "";
    this.actions.currentResource?.(null);
    ++this.generation;
    this.snapshot = undefined; this.status = undefined; this.busy = false;
    this.expanded.add(id);
    this.draft = undefined; this.draftError = ""; this.publication = null; this.publicationKnown = false; this.message = ""; this.retry = undefined; this.popup = undefined;
    this.details.replaceChildren(node("p", "Loading…", "exhibits-loading"));
    this.selectedDraftId = id; this.draftHead = 0; this.draftViewRevision = undefined; this.requestedViewHead = 0;
    this.renderSidebar(); this.saveView();
    await this.draftChanged(id, false);
  }

  draftViewChanged(id: string, revision?: number): void {
    if (this.selectedDraftId !== id || this.disposed) return;
    this.draftViewRevision = revision;
    if (revision !== undefined) this.draftHead = Math.max(this.draftHead, revision);
    if (this.draft && this.draft.history.head < this.draftHead && !this.draftReadPending) void this.draftChanged(id, false);
    this.reconcileDraftView();
    this.render();
  }

  private reconcileDraftView(): void {
    const draft = this.draft;
    if (!draft || draft.pinned || this.draftViewRevision === undefined) return;
    if (draft.history.head > this.draftViewRevision && draft.history.head > this.requestedViewHead) {
      this.requestedViewHead = draft.history.head;
      this.actions.refreshView(draft.id);
    }
  }

  async draftChanged(id: string, deleted: boolean, revision = 0): Promise<void> {
    if (this.selectedDraftId !== id || this.disposed) return;
    if (deleted) { ++this.generation; this.histories.delete(id); this.selectedDraftId = undefined; this.draft = undefined; this.actions.currentResource?.(null); this.details.replaceChildren(); this.renderSidebar(); return; }
    this.draftHead = Math.max(this.draftHead, revision);
    const observedHead = this.draftHead;
    this.draftReadPending = true;
    this.render();
    const generation = this.generation;
    const refreshGeneration = ++this.draftRefreshGeneration;
    const publicationGeneration = ++this.publicationGeneration;
    const messageGeneration = this.messageGeneration;
    const [historyResult, pendingResult] = await Promise.allSettled([
      this.client.request("draft.history", { exhibitId: id }),
      this.client.request("snapshot.publication.pending", { exhibitId: id }),
    ]);
    if (!this.current(generation)) return;
    const currentHistory = this.currentDraftRefresh(generation, refreshGeneration);
    if (currentHistory) {
      this.draftReadPending = false;
      if (historyResult.status === "fulfilled") {
        const history = historyResult.value;
        const draft = this.draft;
        if (draft && history.incarnation !== draft.history.incarnation) {
          ++this.generation;
          this.actions.clear();
          this.selectedDraftId = undefined; this.draft = undefined;
          this.details.replaceChildren(node("p", "This Draft was replaced. Select it again.", "exhibits-loading"));
          this.renderSidebar();
          return;
        }
        if (history.head < this.draftHead) {
          // A view can observe a newer head after this read started, without another event.
          if (observedHead < this.draftHead) void this.draftChanged(id, false);
        } else {
          this.draftHead = history.head;
          this.draftError = "";
          this.histories.set(id, history);
          if (draft) {
            draft.history = history;
            if (!draft.pinned) draft.revision = history.head;
          } else this.draft = { id, history, revision: history.head, pinned: false };
          this.reconcileDraftView();
          const pin = this.pendingPin;
          this.pendingPin = undefined;
          if (this.draft && pin !== undefined && pin !== history.head && history.revisions.some((r) => r.revision === pin)) this.viewRevision(this.draft, pin);
        }
      } else if (messageGeneration === this.messageGeneration && !this.busy && !this.retry) {
        if (this.draft) this.message = `Couldn't refresh this Draft (${codeOf(historyResult.reason)}).`;
        else {
          this.draftError = "Couldn't load this Draft's history.";
          const notice = this.notice("warning", `${this.draftError} (${codeOf(historyResult.reason)})`, "danger",
            textButton("Retry", () => void this.selectDraft(id)));
          this.details.replaceChildren(notice);
        }
      }
    }
    if (publicationGeneration === this.publicationGeneration) {
      this.publicationKnown = pendingResult.status === "fulfilled";
      if (pendingResult.status === "fulfilled") this.publication = pendingResult.value.publication;
      else if (messageGeneration === this.messageGeneration && !this.busy && !this.retry) this.message = `Couldn't check sharing status (${codeOf(pendingResult.reason)}).`;
    }
    this.render();
  }

  private current(generation: number): boolean { return !this.disposed && !this.navigationSignal?.aborted && generation === this.generation; }

  /**
   * After a publication commits, re-reads only which revisions are shared. It copies sharing
   * marks onto the revisions already shown and never moves the head, selection or refreshes.
   */
  private async refreshSharing(id: string): Promise<void> {
    const generation = this.generation;
    try {
      const page = await this.client.request("draft.history", { exhibitId: id });
      const draft = this.draft;
      if (!this.current(generation) || !draft || draft.id !== id || page.incarnation !== draft.history.incarnation) return;
      const marks = new Map(page.revisions.map((r) => [r.revision, r]));
      draft.history = { ...draft.history, revisions: draft.history.revisions.map((r) => {
        const mark = marks.get(r.revision);
        return mark?.shared ? { ...r, shared: mark.shared, ...(mark.snapshotId ? { snapshotId: mark.snapshotId } : {}) } : r;
      }) };
      this.histories.set(id, draft.history);
      this.render();
    } catch { /* Sharing marks refresh again on the next history read. */ }
  }

  /**
   * A passive per-Exhibit read of the shown publication, so a completion notice that arrives
   * after the reply clears "Sharing…". It copies sharing marks once the publication settles.
   */
  private async refreshPending(id: string): Promise<void> {
    const generation = this.generation;
    const publicationGeneration = ++this.publicationGeneration;
    try {
      const { publication } = await this.client.request("snapshot.publication.pending", { exhibitId: id });
      if (!this.current(generation) || publicationGeneration !== this.publicationGeneration) return;
      this.publicationKnown = true; this.publication = publication;
      if (!publication || ["committed", "complete"].includes(publication.state)) void this.refreshSharing(id);
      this.render();
    } catch { /* Check again stays available. */ }
  }

  private currentDraftRefresh(generation: number, refreshGeneration: number): boolean {
    return this.current(generation) && refreshGeneration === this.draftRefreshGeneration;
  }

  private async runPublication(action: () => Promise<void>): Promise<void> {
    const generation = this.generation;
    await this.run(async () => {
      try { await action(); }
      catch (error) { if (this.current(generation)) ++this.publicationGeneration; throw error; }
    });
  }

  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy || this.disposed) return;
    const generation = this.generation;
    ++this.messageGeneration;
    this.busy = true; this.message = ""; this.retry = undefined; this.render();
    try { await action(); }
    catch (error) {
      if (this.current(generation)) {
        if (codeOf(error) === "exhibits.identity_conflict") {
          // Repeating it can never succeed while two separately created versions exist.
          this.message = "Two separate versions of this Exhibit exist, so it can't be shared under this name. Select a shared version and choose Continue under a new name.";
        } else {
          this.message = `Couldn't finish that (${codeOf(error)}). Retry repeats the same action.`;
          this.retry = action;
        }
      }
    } finally {
      if (this.current(generation)) {
        ++this.messageGeneration; this.busy = false; this.render();
        // A publication can finish in the background while an action is busy; the change notice
        // for that finish was skipped, so "Sharing…" would never clear. Only the current action
        // settles the owed re-read; a stale one must not discard it.
        const owed = this.draftRefreshOwed;
        this.draftRefreshOwed = false;
        if (owed) this.draftNoticed();
      }
    }
  }

  private renderDraft(): void {
    if (this.disposed || !this.draft) return;
    const draft = this.draft;
    const generation = this.generation;
    const { history } = draft;
    const summary: RevisionSummary | undefined = history.revisions.find((r) => r.revision === draft.revision);
    const currentHeadReady = history.head >= this.draftHead;
    // A captured operation can finish/retry while a new deliberate action waits for the displayed choice.
    const chosenStateReady = this.publicationKnown && (draft.pinned || currentHeadReady) && this.draftViewRevision === draft.revision;
    const pending = this.publication && !["complete", "cancelled"].includes(this.publication.state);
    const sharing: SharingState = summary?.shared ?? (pending && this.publication ? "pending" : "local");
    // A Draft already shared into a conflicting root cannot share again under this Exhibit ID.
    const listed = this.snapshots?.snapshots.filter((s) => s.exhibitId === draft.id) ?? [];
    const conflict = listed.some((s) => s.conflict);
    const conflicted = history.revisions.some((r) => listed.some((s) => s.conflict && s.snapshotId === r.snapshotId));

    const share = iconButton("share", "Share this revision", () => {
      const request = { exhibitId: draft.id, incarnation: history.incarnation, revision: draft.revision, operationId: operationId() };
      void this.runPublication(async () => {
        const result = await this.client.request("snapshot.publish", request);
        if (this.current(generation)) {
          ++this.publicationGeneration; this.publicationKnown = true; this.publication = result;
          if (result.state === "complete") this.message = "Shared. It reaches teammates as they sync.";
          if (["committed", "complete"].includes(result.state)) void this.refreshSharing(draft.id);
        }
      });
    }, "is-primary");
    share.disabled = !chosenStateReady || this.busy || !!pending || !!this.retry || sharing !== "local" || conflicted;
    if (sharing !== "local") share.title = sharing === "shared" ? "Already shared" : "Sharing…";
    else if (conflicted) share.title = "Two separate versions exist. Open the shared copy and choose Continue under a new name.";
    const tools: HTMLElement[] = [share];
    if (draft.revision !== history.head) {
      const restore = iconButton("latest", "Restore as latest revision (keeps history)", () => {
        const request = { exhibitId: draft.id, incarnation: history.incarnation, expectedRevision: history.head, sourceRevision: draft.revision, operationId: operationId() };
        void this.run(async () => {
          await this.client.request("draft.restore", request);
          if (this.current(generation)) { ++this.draftRefreshGeneration; this.message = "Restored as the latest revision. Earlier revisions are kept."; await this.draftChanged(draft.id, false); }
        });
      });
      restore.disabled = !(chosenStateReady && currentHeadReady);
      tools.push(restore);
    }
    const menu: HTMLButtonElement[] = [];
    if (summary?.shared === "shared" && summary.snapshotId) {
      const sharedId = summary.snapshotId;
      menu.push(this.menuItem("shared", "Open the shared copy", () => void this.openSharedCopy(sharedId)));
    }
    const deletable = chosenStateReady && currentHeadReady && !pending && !this.retry && !this.busy;
    const removeRevision = this.menuItem("trash", "Delete this revision…", () => { this.popup = "deleteRevision"; this.render(); }, true);
    // The latest revision is the Draft itself; restore an earlier one first to replace it.
    removeRevision.disabled = !deletable || draft.revision === history.head;
    if (draft.revision === history.head) removeRevision.title = "The latest revision can't be deleted. Restore an earlier one as latest first.";
    const remove = this.menuItem("trash", "Delete Draft and its history…", () => { this.popup = "delete"; this.render(); }, true);
    remove.disabled = !deletable;
    menu.push(removeRevision, remove);

    const by = summary
      ? this.byline("Edited", actorName(summary.updatedBy), summary.updatedBy.kind, ago(summary.updatedAt),
        summary.operation === "restore" && summary.sourceRevision !== undefined ? `Restored from revision ${summary.sourceRevision}` : undefined)
      : undefined;
    const content = this.header(summary?.title ?? draft.id, { prefix: `Revision ${draft.revision}`, ...SHARING[sharing] }, by, tools, menu);
    if (this.popup === "delete" && !pending) {
      const popover = node("div", undefined, "exhibits-popover");
      popover.setAttribute("role", "dialog");
      popover.setAttribute("aria-label", "Delete Draft");
      const actions = node("div", undefined, "exhibits-popover-actions");
      const confirm = textButton("Delete", () => {
        const request = { exhibitId: draft.id, incarnation: history.incarnation, expectedRevision: history.head, operationId: operationId() };
        void this.run(async () => {
          await this.client.request("draft.delete", request);
          if (this.current(generation)) {
            ++this.generation; this.histories.delete(draft.id); this.selectedDraftId = undefined; this.actions.clear(); this.draft = undefined; this.expanded.delete(draft.id); this.popup = undefined; this.saveView();
            this.details.replaceChildren(node("p", "Draft deleted.", "exhibits-loading"));
            await this.actions.refreshDrafts();
          }
        });
      }, "exhibits-button is-danger");
      confirm.disabled = !(chosenStateReady && currentHeadReady);
      actions.append(textButton("Cancel", () => { this.popup = undefined; this.render(); }, "exhibits-button"), confirm);
      popover.append(node("p", "Delete this Draft and all its revisions?", "exhibits-popover-title"),
        node("p", "Shared revisions stay available to the team."), actions);
      content.append(popover);
    }
    if (this.popup === "deleteRevision" && !pending && draft.revision !== history.head) {
      const revision = draft.revision;
      const popover = node("div", undefined, "exhibits-popover");
      popover.setAttribute("role", "dialog");
      popover.setAttribute("aria-label", "Delete revision");
      const actions = node("div", undefined, "exhibits-popover-actions");
      const confirm = textButton("Delete", () => {
        const request = { exhibitId: draft.id, incarnation: history.incarnation, revision, expectedRevision: history.head, operationId: operationId() };
        void this.run(async () => {
          await this.client.request("draft.revision.delete", request);
          if (this.current(generation)) {
            this.popup = undefined;
            this.actions.selectDraft(draft.id);
            this.message = `Revision ${revision} deleted.`;
          }
        });
      }, "exhibits-button is-danger");
      confirm.disabled = !(chosenStateReady && currentHeadReady);
      actions.append(textButton("Cancel", () => { this.popup = undefined; this.render(); }, "exhibits-button"), confirm);
      popover.append(node("p", `Delete revision ${revision}?`, "exhibits-popover-title"),
        node("p", summary?.shared === "shared" ? "It's removed from this device only. The team keeps the shared copy." : "It's removed from this device. Other revisions stay."), actions);
      content.append(popover);
    }
    if (conflict) content.append(this.notice("warning", CONFLICT));
    if (pending && this.publication) {
      const publication = this.publication;
      const controls: HTMLElement[] = [iconButton("refresh", "Check again", () => void this.runPublication(async () => {
        const result = await this.client.request("snapshot.publication.status", { operationId: publication.operationId });
        if (this.current(generation)) {
          ++this.publicationGeneration; this.publicationKnown = true; this.publication = result;
          if (result.state === "complete") this.message = "Shared. It reaches teammates as they sync.";
          if (result.state === "cancelled") this.message = "Sharing cancelled.";
          if (["committed", "complete"].includes(result.state)) void this.refreshSharing(draft.id);
        }
      }))];
      if (["captured", "ready"].includes(publication.state)) controls.push(iconButton("close", "Cancel sharing", () => void this.runPublication(async () => {
        const result = await this.client.request("snapshot.publication.cancel", { operationId: publication.operationId });
        if (this.current(generation)) {
          ++this.publicationGeneration; this.publicationKnown = true; this.publication = result;
          if (result.state === "cancelled") this.message = "Sharing cancelled.";
        }
      })));
      content.append(this.notice("sharing", publication.errorCode
        ? `Sharing is retrying (${publication.errorCode}). It continues in the background, even after a restart.`
        : "Sharing… This continues in the background, even after a restart.", "attention", ...controls));
    }
    this.footer(content);
    this.details.replaceChildren(content);
  }
}
