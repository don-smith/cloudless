import type { PackageSubscription, TypedPackageClient } from "@teamarness/package-ui-sdk";
import type { ExhibitsContract, ContentStatus, HistoryPage, OperationStatus, SnapshotPage, SnapshotSummary } from "./contract.generated";

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  return result;
}
function button(label: string, action: () => void): HTMLButtonElement {
  const result = node("button", label);
  result.type = "button";
  result.className = "teamarness-control";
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

/** Owns exact workflow selection; async replies may update only the selection that issued them. */
export class ExhibitsWorkflows {
  private generation = 0;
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
  private publication: OperationStatus | null = null;
  private publicationKnown = false;
  private busy = false;
  private message = "";
  private retry: (() => Promise<void>) | undefined;
  private deleting = false;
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
  private continuation = { exhibitId: "", replace: false };

  constructor(
    private readonly client: TypedPackageClient<ExhibitsContract>,
    private readonly details: HTMLElement,
    private readonly shared: HTMLElement,
    private readonly actions: {
      readonly pin: () => void;
      readonly show: (id: string, revision: number, url: string) => void;
      readonly clear: () => void;
      readonly selectDraft: (id: string) => void;
      readonly refreshDrafts: () => Promise<void>;
      readonly refreshView: (id: string) => void;
    },
  ) {}

  async start(): Promise<void> {
    await this.follow();
    await this.readPreference();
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
      this.preferenceError = "Archive preference could not be read. The displayed filter is not a saved preference.";
    }
    await this.refreshShared();
  }

  async dispose(): Promise<void> {
    this.disposed = true; ++this.generation; ++this.sharedGeneration;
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
      const subscription = await this.client.subscribe("snapshots.changed", {}, () => { void this.refreshShared(); }, {
        onTerminated: () => { terminated = true; this.subscription = undefined; reconnect(); },
      });
      if (this.disposed || terminated) await subscription.close();
      else { this.subscription = subscription; this.retryDelay = 0; }
    } catch { reconnect(); }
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
      this.renderShared();
      if (selected && this.current(selectionGeneration)) {
        // Exact selected IDs remain pinned even when hidden by an archive filter or a new default.
        const [manifest, status] = await Promise.all([
          this.client.request("snapshot.read", { snapshotId: selected.snapshotId }),
          this.client.request("snapshot.status", { snapshotId: selected.snapshotId }),
        ]);
        if (this.current(selectionGeneration) && generation === this.sharedGeneration) {
          this.snapshot = manifest;
          this.status = status;
          if (status.locallyRemoved) this.actions.clear();
          this.render();
        }
      }
    } catch (error) {
      if (this.disposed || generation !== this.sharedGeneration) return;
      this.sharedError = `Shared history could not be refreshed: ${codeOf(error)}. Reload the first page if its cursor changed.`;
      this.renderShared();
    }
  }

  private renderShared(): void {
    if (this.disposed) return;
    const content = node("div");
    content.append(node("h2", "Shared Snapshots"));
    const label = node("label", "Show archived (this viewer only) ");
    const filter = node("input"); filter.type = "checkbox"; filter.checked = this.showArchived;
    filter.setAttribute("aria-label", "Show archived");
    filter.addEventListener("change", () => {
      const desired = filter.checked;
      const generation = ++this.preferenceGeneration;
      filter.disabled = true;
      void this.client.request("snapshot.preferences", { showArchived: desired }).then(async (preference) => {
        if (this.disposed || generation !== this.preferenceGeneration) return;
        this.showArchived = preference.showArchived;
        this.preferenceError = "";
        await this.refreshShared();
      }).catch((error: unknown) => {
        if (this.disposed || generation !== this.preferenceGeneration) return;
        this.preferenceError = `Archive preference not saved: ${codeOf(error)}`; this.renderShared();
      });
    });
    label.append(filter); content.append(label);
    if (this.preferenceError) content.append(node("p", this.preferenceError), button("Retry archive preference", () => void this.readPreference()));
    const roots = new Map<string, SnapshotSummary[]>();
    for (const snapshot of this.snapshots?.snapshots ?? []) {
      const root = roots.get(snapshot.rootId) ?? []; root.push(snapshot); roots.set(snapshot.rootId, root);
    }
    for (const [id, snapshots] of roots) {
      const root = node("section"); root.className = "exhibits-root";
      root.append(node("h3", `${snapshots[0]!.exhibitId} · root ${id}`));
      if (snapshots.some((s) => s.conflict)) root.append(node("p", "Identity conflict — independent roots are retained. Rename a continuation before sharing."));
      if (!snapshots.some((s) => s.defaultVisible)) root.append(node("p", "No unarchived default in this page; Show archived to inspect history."));
      for (const snapshot of snapshots) {
        const entry = button(snapshot.title, () => void this.selectSnapshot(snapshot));
        entry.setAttribute("aria-label", `Open shared Snapshot: ${snapshot.title}`);
        if (this.snapshot?.snapshotId === snapshot.snapshotId) entry.setAttribute("aria-current", "true");
        root.append(entry, node("p", `${snapshot.defaultVisible ? "Default · " : "Earlier / independent result · "}${snapshot.archived ? "Archived · " : ""}${snapshot.locallyRemoved ? "Removed locally · " : ""}${snapshot.snapshotId}`));
      }
      content.append(root);
    }
    if (!roots.size) content.append(node("p", "No visible shared Snapshots. Show archived to inspect all-archived roots."));
    if (this.snapshots?.nextBefore) { const cursor = this.snapshots.nextBefore; content.append(button("Older shared Snapshots", () => void this.refreshShared(cursor))); }
    if (this.sharedError) content.append(node("p", this.sharedError));
    content.append(button("Refresh shared history", () => void this.refreshShared()));
    this.shared.replaceChildren(content);
  }

  private async selectSnapshot(snapshot: SnapshotSummary): Promise<void> {
    const generation = ++this.generation;
    this.selectedDraftId = undefined; this.draft = undefined; this.snapshot = snapshot; this.status = undefined; this.busy = false;
    this.continuation = { exhibitId: snapshot.exhibitId, replace: false };
    this.message = ""; this.retry = undefined; this.actions.clear(); this.render(); this.renderShared();
    if (snapshot.locallyRemoved) return;
    await this.openSnapshot(snapshot, generation);
  }

  private async openSnapshot(snapshot: SnapshotSummary, generation = this.generation): Promise<void> {
    if (this.status?.locallyRemoved ?? snapshot.locallyRemoved) return;
    await this.run(async () => {
      const opened = await this.client.request("snapshot.open", { snapshotId: snapshot.snapshotId });
      if (!this.current(generation)) return;
      this.status = opened;
      if (opened.ready && opened.url) this.actions.show(snapshot.exhibitId, 0, opened.url);
    });
  }

  private render(): void { if (this.snapshot) this.renderSnapshot(); else this.renderDraft(); }

  private renderSnapshot(): void {
    const snapshot = this.snapshot;
    if (this.disposed || !snapshot) return;
    const generation = this.generation;
    const removed = this.status?.locallyRemoved ?? snapshot.locallyRemoved;
    const content = node("div"); content.className = "exhibits-workflow";
    content.append(node("h2", `Snapshot · ${snapshot.title}${snapshot.archived ? " · Archived" : ""}`),
      node("p", `Person signing key: ${snapshot.author}. Historical attribution includes former members; it does not grant current authority.`),
      node("p", `Snapshot ${snapshot.snapshotId} · root ${snapshot.rootId}`));
    if (snapshot.conflict) content.append(node("p", "Identity conflict: choose a new Exhibit ID when continuing to share as a new root."));
    if (removed) content.append(node("p", "Removed on this Installation. Restore before opening or continuing; metadata and peer copies remain."));
    else if (this.status?.ready) content.append(node("p", "Content available on this Installation."));
    else content.append(node("p", "Scheduling acknowledgment is not content availability or peer receipt."));
    for (const state of this.status?.states ?? []) content.append(node("p", `${state.state === "unavailable" ? "Unavailable from current peers — a later holder may recover it" : state.state === "failed" ? "Content failure — not peer unavailability" : state.state} · ${state.reason} · ${state.count} file(s)`));
    const check = button("Check content status", () => void this.run(async () => {
      const status = await this.client.request("snapshot.status", { snapshotId: snapshot.snapshotId });
      if (this.current(generation)) { this.status = status; if (status.locallyRemoved) this.actions.clear(); }
    }));
    content.append(check);
    if (!removed) content.append(button("Open Snapshot", () => void this.openSnapshot(snapshot)));
    content.append(button(removed ? "Restore on this Installation" : "Remove on this Installation", () => {
      const request = { snapshotId: snapshot.snapshotId, operationId: operationId() };
      const operation = removed ? "snapshot.restore" : "snapshot.remove";
      void this.run(async () => {
        const status = await this.client.request(operation, request);
        if (!this.current(generation)) return;
        this.status = status;
        this.message = removed ? "Restore requested. Scheduling acknowledgment is not content availability." : "Removed locally; other Snapshot owners or read leases may retain the same bytes. Peer copies and private Drafts are unchanged.";
        if (!removed) this.actions.clear();
        void this.refreshShared();
      });
    }));
    content.append(node("p", "Remove affects only this Installation, not archive or other holders. Other references may retain bytes; no secure erasure."));
    content.append(button(snapshot.archived ? "Unarchive Snapshot" : "Archive Snapshot", () => {
      const request = { snapshotId: snapshot.snapshotId, archived: !snapshot.archived, operationId: operationId() };
      const apply = async () => {
        const result = await this.client.request("snapshot.archive", request);
        if (this.current(generation)) {
          this.message = `Archive operation ${result.state}. Shared state changes after projection; no fetch or eviction.`;
          if (result.state !== "complete") this.retry = apply;
          void this.refreshShared();
        }
      };
      void this.run(apply);
    }));
    const form = node("form");
    const label = node("label", "Continue into local Draft ID ");
    const target = node("input"); target.value = this.continuation.exhibitId; target.required = true; target.pattern = "[a-z0-9]+(-[a-z0-9]+)*"; target.maxLength = 48;
    target.addEventListener("input", () => { this.continuation.exhibitId = target.value; });
    target.setAttribute("aria-label", "Continuation Exhibit ID"); label.append(target);
    const replaceLabel = node("label", "Replace existing local Draft (preserve all history) ");
    const replace = node("input"); replace.type = "checkbox"; replace.checked = this.continuation.replace;
    replace.addEventListener("change", () => { this.continuation.replace = replace.checked; });
    replace.setAttribute("aria-label", "Replace existing Draft"); replaceLabel.append(replace);
    const proceed = node("button", "Continue as private Draft"); proceed.type = "submit"; proceed.className = "teamarness-control";
    proceed.dataset.action = "continue"; proceed.disabled = removed;
    form.append(label, replaceLabel, proceed, node("p", "Continuation never publishes or unarchives. Removed sources require explicit Restore; complete verified bytes are required."));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (removed) return;
      const exhibitId = target.value;
      const replacing = replace.checked;
      const id = operationId();
      // Capture the guard once, then preserve it and the operation identity on every retry.
      let request: ExhibitsContract["requests"]["snapshot.continue"]["request"] | undefined;
      void this.run(async () => {
        if (!request) {
          const guard = replacing ? await this.client.request("draft.history", { exhibitId }) : undefined;
          request = { exhibitId, snapshotId: snapshot.snapshotId, operationId: id, expectedRevision: guard?.head ?? 0,
            ...(guard ? { incarnation: guard.incarnation } : {}) };
        }
        await this.client.request("snapshot.continue", request);
        if (this.current(generation)) { await this.actions.refreshDrafts(); if (this.current(generation)) this.actions.selectDraft(exhibitId); }
      });
    });
    content.append(form);
    if (this.message) { const message = node("p", this.message); message.setAttribute("role", "status"); content.append(message); }
    if (this.retry) { const retry = this.retry; content.append(button("Retry exact action", () => void this.run(retry))); }
    for (const control of content.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")) {
      if (this.busy || (this.retry && control.textContent !== "Retry exact action")) control.disabled = true;
    }
    this.details.replaceChildren(content);
  }

  async selectDraft(id: string): Promise<void> {
    ++this.generation;
    this.snapshot = undefined; this.status = undefined; this.busy = false;
    this.renderShared();
    this.draft = undefined; this.publication = null; this.publicationKnown = false; this.message = ""; this.retry = undefined; this.deleting = false;
    this.details.replaceChildren(node("p", "Loading private history…"));
    this.selectedDraftId = id; this.draftHead = 0; this.draftViewRevision = undefined; this.requestedViewHead = 0;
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
    if (deleted) { ++this.generation; this.selectedDraftId = undefined; this.draft = undefined; this.details.replaceChildren(); return; }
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
          this.details.replaceChildren(node("p", "This Draft was replaced. Select it again."));
          return;
        }
        if (history.head < this.draftHead) {
          // A view can observe a newer head after this read started, without another event.
          if (observedHead < this.draftHead) void this.draftChanged(id, false);
        } else {
          this.draftHead = history.head;
          if (draft) {
            draft.history = history;
            if (!draft.pinned) draft.revision = history.head;
          } else this.draft = { id, history, revision: history.head, pinned: false };
          this.reconcileDraftView();
        }
      } else if (messageGeneration === this.messageGeneration && !this.busy && !this.retry) {
        if (this.draft) this.message = `History refresh failed: ${codeOf(historyResult.reason)}`;
        else this.details.replaceChildren(node("p", `Private history could not be loaded: ${codeOf(historyResult.reason)}`),
          button("Retry history", () => void this.selectDraft(id)));
      }
    }
    if (publicationGeneration === this.publicationGeneration) {
      this.publicationKnown = pendingResult.status === "fulfilled";
      if (pendingResult.status === "fulfilled") this.publication = pendingResult.value.publication;
      else if (messageGeneration === this.messageGeneration && !this.busy && !this.retry) this.message = `Publication status could not be refreshed: ${codeOf(pendingResult.reason)}. Follow current Draft to retry.`;
    }
    this.render();
  }

  private current(generation: number): boolean { return !this.disposed && generation === this.generation; }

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
    this.busy = true; this.message = "Working…"; this.retry = undefined; this.render();
    try { await action(); }
    catch (error) {
      if (this.current(generation)) {
        this.message = `Action not confirmed: ${codeOf(error)}. Retry uses the same operation identity; do not start another share.`;
        this.retry = action;
      }
    } finally {
      if (this.current(generation)) { ++this.messageGeneration; this.busy = false; this.render(); }
    }
  }

  private renderDraft(): void {
    if (this.disposed || !this.draft) return;
    const draft = this.draft;
    const generation = this.generation;
    const { history } = draft;
    const content = node("div"); content.className = "exhibits-workflow";
    content.append(node("h2", `Local Draft · revision ${draft.revision}`), node("p", "Private history on this Installation. Sharing is an explicit Person action."),
      node("p", `History available from revision ${history.earliestRevision}. Earlier discarded revisions cannot be recovered.`));
    const revisions = node("div"); revisions.className = "exhibits-revisions";
    for (const revision of history.revisions) {
      const row = node("div");
      row.append(button(`View revision ${revision.revision}`, () => {
        draft.pinned = true; draft.revision = revision.revision; this.actions.pin();
        void this.run(async () => {
          const opened = await this.client.request("draft.revision.open", { exhibitId: draft.id, incarnation: history.incarnation, revision: revision.revision });
          if (this.current(generation)) this.actions.show(draft.id, opened.revision, opened.url);
        });
      }), node("span", ` ${revision.updatedBy.kind}: ${revision.updatedBy.identity} · ${revision.operation}`));
      revisions.append(row);
    }
    if (history.nextBefore) revisions.append(button("Older revisions", () => void this.run(async () => {
      const refreshGeneration = this.draftRefreshGeneration;
      try {
        const page = await this.client.request("draft.history", { exhibitId: draft.id, before: history.nextBefore });
        if (this.currentDraftRefresh(generation, refreshGeneration) && draft.history === history) draft.history = { ...page, revisions: [...history.revisions, ...page.revisions] };
      } catch (error) {
        if (this.currentDraftRefresh(generation, refreshGeneration) && draft.history === history) throw error;
      }
    })));
    content.append(revisions, button("Follow current Draft", () => this.actions.selectDraft(draft.id)));
    const currentHeadReady = history.head >= this.draftHead;
    // A captured operation can finish/retry while a new deliberate action waits for the displayed choice.
    const chosenStateReady = this.publicationKnown && (draft.pinned || currentHeadReady) && this.draftViewRevision === draft.revision;
    const pending = this.publication && !["complete", "cancelled"].includes(this.publication.state);
    const share = button("Share selected revision", () => {
      const request = { exhibitId: draft.id, incarnation: history.incarnation, revision: draft.revision, operationId: operationId() };
      void this.runPublication(async () => {
        const result = await this.client.request("snapshot.publish", request);
        if (this.current(generation)) { ++this.publicationGeneration; this.publicationKnown = true; this.publication = result; }
      });
    });
    share.disabled = !chosenStateReady || this.busy || !!pending || !!this.retry;
    content.append(share);
    if (this.publication) {
      const publication = this.publication;
      content.append(node("p", publication.state === "complete"
        ? "Committed locally — not guaranteed peer receipt or future availability."
        : `Publication ${publication.state}${publication.errorCode ? ` · ${publication.errorCode}` : ""}. Pending work is durable; admission may be unresolved.`));
      if (pending) {
        content.append(button("Check publication", () => void this.runPublication(async () => {
          const result = await this.client.request("snapshot.publication.status", { operationId: publication.operationId });
          if (this.current(generation)) { ++this.publicationGeneration; this.publicationKnown = true; this.publication = result; }
        })));
        if (["captured", "ready"].includes(publication.state)) content.append(button("Cancel before admission", () => void this.runPublication(async () => {
          const result = await this.client.request("snapshot.publication.cancel", { operationId: publication.operationId });
          if (this.current(generation)) { ++this.publicationGeneration; this.publicationKnown = true; this.publication = result; }
        })));
      }
    }
    const restore = button("Restore selected revision as new head", () => {
      const request = { exhibitId: draft.id, incarnation: history.incarnation, expectedRevision: history.head, sourceRevision: draft.revision, operationId: operationId() };
      void this.run(async () => {
        await this.client.request("draft.restore", request);
        if (this.current(generation)) { ++this.draftRefreshGeneration; this.message = "Restored as a new private revision; intervening history is preserved."; await this.draftChanged(draft.id, false); }
      });
    });
    restore.disabled = !(chosenStateReady && currentHeadReady);
    content.append(restore);
    const remove = button("Delete local Draft and all history…", () => { this.deleting = true; this.render(); });
    remove.disabled = !(chosenStateReady && currentHeadReady) || !!pending || !!this.retry || this.busy;
    content.append(remove);
    if (this.deleting && !pending) {
      const confirm = button("Confirm full-history deletion", () => {
          const request = { exhibitId: draft.id, incarnation: history.incarnation, expectedRevision: history.head, operationId: operationId() };
          void this.run(async () => {
            await this.client.request("draft.delete", request);
            if (this.current(generation)) { ++this.generation; this.selectedDraftId = undefined; this.actions.clear(); this.draft = undefined; this.details.replaceChildren(node("p", "Local Draft and history deleted.")); await this.actions.refreshDrafts(); }
          });
        });
      confirm.disabled = !(chosenStateReady && currentHeadReady);
      content.append(node("p", "Delete this entire local Draft and every revision? Published Snapshots and other Drafts stay. Unreferenced files have a 24-hour cleanup grace; this is not secure erasure."),
        button("Cancel deletion", () => { this.deleting = false; this.render(); }), confirm);
    }
    if (this.message) { const message = node("p", this.message); message.setAttribute("role", "status"); content.append(message); }
    if (this.retry) { const retry = this.retry; content.append(button("Retry exact action", () => void this.run(retry))); }
    for (const control of content.querySelectorAll("button")) {
      if (this.busy || (this.retry && control.textContent !== "Retry exact action")) control.disabled = true;
    }
    this.details.replaceChildren(content);
  }
}
