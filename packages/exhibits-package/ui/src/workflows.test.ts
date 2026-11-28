// @vitest-environment happy-dom
// TEAM.SYS.PKG-R22, TEAM.SYS.PKG-R23, TEAM.SYS.PKG-R24: mounted Person workflows.
import { createFakePackageClient, createTestMountContext } from "@teamarness/package-ui-sdk/testing";
import type { PackageUnmount, PackageValue } from "@teamarness/package-ui-sdk";
import { afterEach, expect, it } from "vitest";
import { mount } from "./index";
import type { HistoryPage, SnapshotSummary } from "./contract.generated";

const cleanups: PackageUnmount[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function settle() { for (let n = 0; n < 30; n++) await Promise.resolve(); }
const history: HistoryPage = {
  incarnation: "a".repeat(32), head: 4, highWater: 4, earliestRevision: 3,
  revisions: [4, 3].map((revision) => ({ revision, title: `Revision ${revision}`, operation: revision === 3 ? "migration" : "update",
    updatedAt: "2026-11-28T00:00:00Z", updatedBy: { kind: "agent", identity: "writer" } })),
};
const snapshot: SnapshotSummary = { snapshotId: "1".repeat(64), rootId: "1".repeat(64), exhibitId: "demo", title: "Shared demo",
  author: "e".repeat(64), orderKey: "01", archived: false, locallyRemoved: false, conflict: false, defaultVisible: true, historicalNewest: true };
type Handler = (payload: PackageValue) => PackageValue | Promise<PackageValue>;
async function setup(overrides: Record<string, Handler> = {}, snapshots = [snapshot]) {
  const fake = createFakePackageClient({ requests: {
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: 4, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: 4, url: "teamarness-content://localhost/head/index.html" }),
    "draft.history": () => history,
    "draft.revision.open": (p) => ({ revision: (p as { revision: number }).revision, url: "teamarness-content://localhost/old/index.html" }),
    "snapshot.publication.pending": () => ({ publication: null }),
    "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots, highWater: "water", showArchived: false }),
    "snapshot.read": (p) => ({ ...(snapshots.find((s) => s.snapshotId === (p as { snapshotId: string }).snapshotId) ?? snapshot), entry: "index.html", files: [], fileCount: 1 }),
    "snapshot.status": () => ({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [] }),
    "snapshot.open": () => ({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [], url: "teamarness-content://localhost/shared/index.html" }),
    ...overrides,
  }, subscriptions: { "exhibits.changed": () => undefined, "snapshots.changed": () => undefined } });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const cleanup = await mount(createTestMountContext({ client: fake.client, root })); cleanups.push(cleanup);
  await settle();
  const click = async (label: string) => {
    const button = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label || b.querySelector(".exhibits-item-title")?.textContent === label);
    if (!button) throw new Error(`Missing button: ${label}`);
    button.click(); await settle();
  };
  return { root, fake, click, cleanup, calls: (name: string) => fake.calls.filter((c) => c.operation === name).map((c) => c.payload) };
}

it("browses exact private history, pins old revisions during updates, and shares only the selected revision", async () => {
  const h = await setup({ "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete", recordId: snapshot.snapshotId }) });
  await h.click("Private demo");
  expect(h.root.textContent).toContain("History available from revision 3");
  await h.click("View revision 3");
  expect(h.calls("draft.revision.open")).toEqual([{ exhibitId: "demo", incarnation: history.incarnation, revision: 3 }]);
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/old/");
  expect(h.calls("exhibit.open")).toHaveLength(1);
  await h.click("Share selected revision");
  expect(h.calls("snapshot.publish")).toEqual([{ exhibitId: "demo", incarnation: history.incarnation, revision: 3, operationId: expect.stringMatching(/^[a-f0-9]{32}$/) }]);
  expect(h.root.textContent).toContain("Committed locally");
  expect(h.root.textContent).toContain("not guaranteed peer receipt");
});

it("keeps conflicting roots and concurrent results visible, including an all-archived root with no default", async () => {
  const siblings = [snapshot, { ...snapshot, snapshotId: "2".repeat(64), title: "Concurrent result", defaultVisible: false },
    { ...snapshot, snapshotId: "3".repeat(64), rootId: "3".repeat(64), title: "Independent root", archived: true, defaultVisible: false }]
    .map((s) => ({ ...s, conflict: true }));
  const h = await setup({ "snapshot.preferences": () => ({ showArchived: true }) }, siblings);
  expect(h.root.textContent).toContain("Local Drafts");
  expect(h.root.textContent).toContain("Shared Snapshots");
  expect(h.root.querySelectorAll(".exhibits-root")).toHaveLength(2);
  expect(h.root.textContent).toContain("Identity conflict");
  expect(h.root.textContent).toContain("No unarchived default");
  expect(h.root.textContent).toContain("Concurrent result");
  expect(h.root.textContent).toContain("Independent root");
  await h.click("Shared demo");
  expect(h.root.textContent).toContain(`Person signing key: ${snapshot.author}`);
  expect(h.root.textContent).toContain("former members");
  expect(h.root.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/shared/");
});

it("requires explicit Restore before removed open or continuation, then distinguishes unavailable from failure", async () => {
  const removed = { ...snapshot, locallyRemoved: true, archived: true };
  let restored = false;
  const status = () => ({ snapshotId: snapshot.snapshotId, ready: false, locallyRemoved: !restored,
    states: restored ? [{ state: "unavailable", reason: "no_peer", count: 1 }] : [] });
  const h = await setup({
    "snapshot.status": status,
    "snapshot.restore": () => { restored = true; return status(); },
  }, [removed]);
  await h.click("Shared demo");
  expect(h.calls("snapshot.open")).toEqual([]);
  expect(h.root.textContent).toContain("Restore before opening or continuing");
  expect(h.root.querySelector<HTMLButtonElement>('[data-action="continue"]')?.disabled).toBe(true);
  await h.click("Restore on this Installation");
  expect(h.calls("snapshot.restore")).toHaveLength(1);
  expect(h.calls("snapshot.open")).toEqual([]);
  expect(h.root.textContent).toContain("Unavailable from current peers");
  expect(h.root.textContent).toContain("not content availability");
  await h.click("Open Snapshot");
  expect(h.calls("snapshot.open")).toHaveLength(1);
});

it("persists the viewer-local archive filter and passively refreshes without reopening a pinned Snapshot", async () => {
  let archived = false;
  const h = await setup({ "snapshot.preferences": (p) => {
    const value = (p as { showArchived?: boolean }).showArchived;
    if (value !== undefined) archived = value;
    return { showArchived: archived };
  } });
  await h.click("Shared demo");
  const filter = h.root.querySelector<HTMLInputElement>('[aria-label="Show archived"]')!;
  filter.checked = true; filter.dispatchEvent(new Event("change")); await settle();
  expect(h.calls("snapshot.preferences")).toContainEqual({ showArchived: true });
  await h.fake.emit("snapshots.changed", {}); await settle();
  expect(h.calls("snapshot.open")).toHaveLength(1);
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/shared/");
  expect(h.root.querySelector<HTMLInputElement>('[aria-label="Show archived"]')?.checked).toBe(true);
});

it("guards restore and confirmed full-history deletion and retries the same failed command", async () => {
  let fail = true;
  const h = await setup({ "draft.restore": () => { if (fail) throw { packageError: { code: "exhibits.revision_conflict" } }; return { revision: 5 }; },
    "draft.delete": () => ({ deleted: true }) });
  await h.click("Private demo"); await h.click("View revision 3");
  await h.click("Restore selected revision as new head");
  expect(h.root.textContent).toContain("exhibits.revision_conflict");
  fail = false; await h.click("Retry exact action");
  expect(h.calls("draft.restore")[0]).toEqual(h.calls("draft.restore")[1]);
  expect(h.calls("draft.restore")[0]).toMatchObject({ incarnation: history.incarnation, expectedRevision: 4, sourceRevision: 3 });
  await h.click("Delete local Draft and all history…");
  expect(h.calls("draft.delete")).toEqual([]);
  expect(h.root.textContent).toContain("24-hour cleanup grace");
  await h.click("Confirm full-history deletion");
  expect(h.calls("draft.delete")[0]).toMatchObject({ incarnation: history.incarnation, expectedRevision: 4 });
  expect(h.root.querySelector("iframe")).toBeNull();
});

it("discovers durable admitted publication after remount, disables sharing/deletion and never offers unsafe cancellation", async () => {
  const pending = { operationId: "c".repeat(32), state: "admitted" };
  const h = await setup({ "snapshot.publication.pending": () => ({ publication: pending }),
    "snapshot.publication.status": () => ({ ...pending, state: "complete" }) });
  await h.click("Private demo");
  expect(h.root.textContent).toContain("Publication admitted");
  expect([...h.root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Share selected revision")?.disabled).toBe(true);
  expect(h.root.textContent).not.toContain("Cancel before admission");
  await h.click("Check publication");
  expect(h.root.textContent).toContain("Committed locally");
  expect(h.calls("snapshot.publish")).toEqual([]);
});

it("continues archived retained content with an explicit guarded replacement, without unarchiving or publishing", async () => {
  const h = await setup({ "snapshot.continue": () => ({ revision: 5 }) }, [{ ...snapshot, archived: true }]);
  await h.click("Shared demo");
  const target = h.root.querySelector<HTMLInputElement>('[aria-label="Continuation Exhibit ID"]')!;
  target.value = "renamed"; target.dispatchEvent(new Event("input"));
  const replace = h.root.querySelector<HTMLInputElement>('[aria-label="Replace existing Draft"]')!;
  replace.checked = true; replace.dispatchEvent(new Event("change"));
  await h.fake.emit("snapshots.changed", {}); await settle();
  expect(h.root.querySelector<HTMLInputElement>('[aria-label="Continuation Exhibit ID"]')?.value).toBe("renamed");
  h.root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await settle();
  expect(h.calls("snapshot.continue")).toEqual([{ exhibitId: "renamed", snapshotId: snapshot.snapshotId,
    expectedRevision: 4, incarnation: history.incarnation, operationId: expect.stringMatching(/^[a-f0-9]{32}$/) }]);
  expect(h.calls("snapshot.archive")).toEqual([]);
  expect(h.calls("snapshot.publish")).toEqual([]);
});

it("cancels captured publication only with its existing identity", async () => {
  const operationId = "d".repeat(32);
  const h = await setup({ "snapshot.publication.pending": () => ({ publication: { operationId, state: "captured" } }),
    "snapshot.publication.cancel": () => ({ operationId, state: "cancelled" }) });
  await h.click("Private demo"); await h.click("Cancel before admission");
  expect(h.calls("snapshot.publication.cancel")).toEqual([{ operationId }]);
  expect(h.calls("snapshot.publish")).toEqual([]);
  expect(h.root.textContent).toContain("Publication cancelled");
});

it("never replaces a newer selection with late historical or Snapshot replies, including after unmount", async () => {
  let release: ((value: PackageValue) => void) | undefined;
  const h = await setup({ "draft.revision.open": () => new Promise((resolve) => { release = resolve; }) });
  await h.click("Private demo"); await h.click("View revision 3");
  await h.click("Shared demo");
  release?.({ revision: 3, url: "teamarness-content://localhost/stale/index.html" }); await settle();
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/shared/");
  await h.cleanup();
  const count = h.fake.calls.length;
  await h.fake.emit("snapshots.changed", {}); await settle();
  expect(h.fake.calls).toHaveLength(count);
  expect(h.root.childElementCount).toBe(0);
});

it("reports integrity failure separately and retries uncertain archive using the identical operation", async () => {
  let fail = true;
  const h = await setup({ "snapshot.open": () => ({ snapshotId: snapshot.snapshotId, locallyRemoved: false, ready: false,
    states: [{ state: "failed", reason: "integrity", count: 1 }] }),
    "snapshot.archive": () => { if (fail) throw { code: "outcome_unknown" }; return { operationId: "d".repeat(32), state: "complete" }; } });
  await h.click("Shared demo");
  expect(h.root.textContent).toContain("Content failure — not peer unavailability");
  expect(h.root.textContent).toContain("integrity");
  expect(h.root.querySelector("iframe")).toBeNull();
  await h.click("Archive Snapshot"); fail = false; await h.click("Retry exact action");
  expect(h.calls("snapshot.archive")).toHaveLength(2);
  expect(h.calls("snapshot.archive")[0]).toEqual(h.calls("snapshot.archive")[1]);
});

it("removes only the selected Snapshot view and leaves private Draft listing and history accessible", async () => {
  let removed = false;
  const status = () => ({ snapshotId: snapshot.snapshotId, locallyRemoved: removed, ready: !removed, states: [] });
  const h = await setup({ "snapshot.remove": () => { removed = true; return status(); }, "snapshot.status": status });
  await h.click("Shared demo"); await h.click("Remove on this Installation");
  expect(h.root.querySelector("iframe")).toBeNull();
  expect(h.root.textContent).toContain("Restore before opening or continuing");
  expect(h.root.textContent).toContain("other Snapshot owners or read leases");
  await h.click("Private demo");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head/");
  expect(h.calls("snapshot.restore")).toEqual([]);
});

it("updates the selected archived badge even when the viewer filter hides its row, without refetching content", async () => {
  let archived = false;
  const h = await setup({
    "snapshot.list": () => ({ snapshots: archived ? [] : [snapshot], highWater: "water", showArchived: false }),
    "snapshot.read": () => ({ ...snapshot, archived, entry: "index.html", files: [], fileCount: 1 }),
    "snapshot.archive": () => { archived = true; return { state: "complete", operationId: "d".repeat(32) }; },
  });
  await h.click("Shared demo"); await h.click("Archive Snapshot");
  await h.fake.emit("snapshots.changed", {}); await settle();
  expect(h.root.textContent).toContain("Snapshot · Shared demo · Archived");
  expect(h.root.textContent).toContain("Unarchive Snapshot");
  expect(h.calls("snapshot.open")).toHaveLength(1);
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/shared/");
});

it("keeps an admitted archive operation retryable with its original identity rather than offering another action", async () => {
  let complete = false;
  const h = await setup({ "snapshot.archive": (p) => ({ operationId: (p as { operationId: string }).operationId, state: complete ? "complete" : "admitted" }) });
  await h.click("Shared demo"); await h.click("Archive Snapshot");
  expect(h.root.textContent).toContain("Archive operation admitted");
  complete = true; await h.click("Retry exact action");
  expect(h.calls("snapshot.archive")).toHaveLength(2);
  expect(h.calls("snapshot.archive")[1]).toEqual(h.calls("snapshot.archive")[0]);
});

it("cleans the DOM and both streams even if closing one subscription fails", async () => {
  const fake = createFakePackageClient({ requests: {
    "exhibit.list": () => ({ exhibits: [] }), "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots: [], highWater: "water", showArchived: false }),
  }, subscriptions: { "exhibits.changed": () => undefined, "snapshots.changed": () => undefined } });
  const subscribe = fake.client.subscribe.bind(fake.client);
  const closed: string[] = [];
  fake.client.subscribe = async (...args) => {
    const stream = await subscribe(...args);
    return { close: async () => { await stream.close(); closed.push(args[0]); if (args[0] === "snapshots.changed") throw new Error("close failed"); } };
  };
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const cleanup = await mount(createTestMountContext({ client: fake.client, root })); cleanups.push(cleanup);
  await expect(cleanup()).rejects.toThrow("close failed");
  expect(closed.sort()).toEqual(["exhibits.changed", "snapshots.changed"]);
  expect(root.childElementCount).toBe(0);
});

it("ignores a late Snapshot open after a new Draft selection and after disposal", async () => {
  let release: ((value: PackageValue) => void) | undefined;
  const h = await setup({ "snapshot.open": () => new Promise((resolve) => { release = resolve; }) });
  await h.click("Shared demo"); await h.click("Private demo");
  release?.({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [], url: "teamarness-content://localhost/late-shared/index.html" });
  await settle();
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head/");
  await h.click("Shared demo"); await h.cleanup();
  release?.({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [], url: "teamarness-content://localhost/late-shared/index.html" });
  await settle(); expect(h.root.childElementCount).toBe(0);
});

it("loads bounded older history pages and refuses a stale cursor without replacing selected content", async () => {
  let fail = false;
  const h = await setup({ "draft.history": (p) => {
    if ((p as { before?: string }).before) {
      if (fail) throw { packageError: { code: "exhibits.history_changed" } };
      return { ...history, revisions: [{ ...history.revisions[1]!, revision: 2 }] };
    }
    return { ...history, earliestRevision: 2, nextBefore: "cursor" };
  } });
  await h.click("Private demo"); await h.click("View revision 3"); await h.click("Older revisions");
  expect(h.root.textContent).toContain("View revision 2");
  expect(h.calls("draft.history")).toContainEqual({ exhibitId: "demo", before: "cursor" });
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
  fail = true; await h.click("Older revisions");
  expect(h.root.textContent).toContain("exhibits.history_changed");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/old/");
});

it("does not hide a failed archive-preference read behind a successful list refresh", async () => {
  let fail = true;
  const h = await setup({ "snapshot.preferences": () => { if (fail) throw { code: "backend_unavailable" }; return { showArchived: true }; } });
  expect(h.root.textContent).toContain("Archive preference could not be read");
  fail = false; await h.click("Retry archive preference");
  expect(h.root.querySelector<HTMLInputElement>('[aria-label="Show archived"]')?.checked).toBe(true);
  expect(h.root.textContent).not.toContain("Archive preference could not be read");
});

it("does not replace a newer saved archive filter with an older delayed save reply", async () => {
  let release: ((value: PackageValue) => void) | undefined;
  const h = await setup({ "snapshot.preferences": (p) => {
    const desired = (p as { showArchived?: boolean }).showArchived;
    if (desired === true) return new Promise((resolve) => { release = resolve; });
    return { showArchived: false };
  } });
  let filter = h.root.querySelector<HTMLInputElement>('[aria-label="Show archived"]')!;
  filter.checked = true; filter.dispatchEvent(new Event("change")); await settle();
  await h.fake.emit("snapshots.changed", {}); await settle();
  filter = h.root.querySelector<HTMLInputElement>('[aria-label="Show archived"]')!;
  filter.checked = false; filter.dispatchEvent(new Event("change")); await settle();
  release?.({ showArchived: true }); await settle();
  expect(h.root.querySelector<HTMLInputElement>('[aria-label="Show archived"]')?.checked).toBe(false);
});

function deferred() {
  let resolve!: (value: PackageValue) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<PackageValue>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const headHistory = (head: number): HistoryPage => ({ ...history, head, highWater: head,
  revisions: [{ ...history.revisions[0]!, revision: head }, history.revisions[1]!] });
function control(root: ShadowRoot, label: string) {
  const result = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}

for (const fifoHistory of [false, true]) {
  for (const pinned of [false, true]) {
    it(`keeps latest same-Draft history and Share aligned with the viewer (FIFO history=${fifoHistory}, pinned=${pinned})`, async () => {
      const reads = [deferred(), deferred()]; const pending = [deferred(), deferred()];
      let head = 4; let histories = 0; let publications = 0;
      const h = await setup({
        "draft.history": () => histories++ === 0 ? history : fifoHistory ? headHistory(head) : reads[histories - 2]!.promise,
        "snapshot.publication.pending": () => publications++ === 0 ? { publication: null } : pending[publications - 2]!.promise,
        "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
        "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
        "draft.restore": () => { throw { code: "revision_conflict" }; },
      });
      await h.click("Private demo"); if (pinned) await h.click("View revision 3");
      head = 5; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
      head = 6; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
      reads[1]!.resolve(headHistory(6)); pending[1]!.resolve({ publication: null }); await settle();
      reads[0]!.resolve(headHistory(5)); pending[0]!.resolve({ publication: null }); await settle();
      expect(h.root.textContent).toContain(`Local Draft · revision ${pinned ? 3 : 6}`);
      expect(h.root.textContent).toContain("View revision 6");
      expect(h.root.textContent).not.toContain("View revision 5");
      expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain(pinned ? "/old/" : "/head6/");
      await h.click("Share selected revision");
      expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: pinned ? 3 : 6 });
      await h.click("Restore selected revision as new head"); await h.click("Retry exact action");
      expect(h.calls("draft.restore")[0]).toMatchObject({ expectedRevision: 6, sourceRevision: pinned ? 3 : 6 });
      expect(h.calls("draft.restore")[1]).toEqual(h.calls("draft.restore")[0]);
    });
  }
}

it("does not regress latest pending controls or surface an obsolete refresh error", async () => {
  const reads = [deferred(), deferred(), deferred(), deferred()]; let count = 0;
  const operationId = "b".repeat(32);
  const h = await setup({ "draft.history": () => count++ === 0 ? history : reads[count - 2]!.promise,
    "snapshot.publication.pending": () => ({ publication: count >= 3 ? { operationId, state: "admitted" } : null }) });
  await h.click("Private demo");
  const change = async () => { await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 6, deleted: false }); await settle(); };
  await change(); await change(); reads[1]!.resolve(headHistory(6)); await settle();
  reads[0]!.resolve(headHistory(5)); await settle();
  expect(h.root.textContent).toContain("Publication admitted");
  expect(control(h.root, "Share selected revision").disabled).toBe(true);
  expect(control(h.root, "Delete local Draft and all history…").disabled).toBe(true);
  await change(); await change(); reads[3]!.resolve(headHistory(7)); await settle();
  reads[2]!.reject({ code: "obsolete" }); await settle();
  expect(h.root.textContent).not.toContain("obsolete");
  expect(h.root.textContent).toContain("Local Draft · revision 7");
});

for (const action of ["Share selected revision", "Check publication", "Cancel before admission", "Restore selected revision as new head", "Confirm full-history deletion"]) {
  for (const staleError of [false, true]) {
    it(`retires older refresh ${staleError ? "errors" : "replies"} when ${action} completes`, async () => {
      const stale = deferred(); let reads = 0;
      const operationId = "b".repeat(32);
      const status = { operationId, state: "captured" };
      const h = await setup({
        "draft.history": () => reads++ === 0 ? history : reads === 2 ? stale.promise : headHistory(7),
        "snapshot.publication.pending": () => ({ publication: ["Check publication", "Cancel before admission"].includes(action) ? status : null }),
        "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
        "snapshot.publication.status": () => ({ operationId, state: "complete" }),
        "snapshot.publication.cancel": () => ({ operationId, state: "cancelled" }),
        "draft.restore": () => ({ revision: 7 }), "draft.delete": () => ({ deleted: true }),
      });
      await h.click("Private demo");
      await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
      if (action === "Confirm full-history deletion") await h.click("Delete local Draft and all history…");
      await h.click(action);
      if (staleError) stale.reject({ code: "obsolete" }); else stale.resolve(headHistory(5)); await settle();
      expect(h.root.textContent).not.toContain("obsolete");
      expect(h.root.textContent).not.toContain("Local Draft · revision 5");
      if (action === "Share selected revision" || action === "Check publication") expect(h.root.textContent).toContain("Committed locally");
      if (action === "Cancel before admission") expect(h.root.textContent).toContain("Publication cancelled");
      if (action === "Restore selected revision as new head") expect(h.root.textContent).toContain("Local Draft · revision 7");
      if (action === "Confirm full-history deletion") expect(h.root.textContent).toContain("Local Draft and history deleted");
    });
  }
}

for (const retire of ["selection", "deletion", "disposal"]) {
  it(`retires same-Draft refreshes on ${retire}`, async () => {
    const stale = deferred(); let reads = 0;
    const h = await setup({ "draft.history": () => reads++ === 0 ? history : stale.promise });
    await h.click("Private demo");
    await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
    if (retire === "selection") await h.click("Shared demo");
    if (retire === "deletion") await h.fake.emit("exhibits.changed", { exhibitId: "demo", deleted: true });
    if (retire === "disposal") await h.cleanup();
    stale.resolve(headHistory(5)); await settle();
    expect(h.root.textContent).not.toContain("Local Draft · revision 5");
    if (retire === "disposal") expect(h.root.childElementCount).toBe(0);
  });
}

for (const failed of [false, true]) {
  it(`retires refreshes admitted during an action before its ${failed ? "uncertain error" : "successful result"}`, async () => {
    const result = deferred(); const stale = deferred(); let reads = 0;
    const h = await setup({
      "draft.history": () => reads++ === 0 ? history : stale.promise,
      "snapshot.publish": () => result.promise,
    });
    await h.click("Private demo"); await h.click("Share selected revision");
    await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
    if (failed) result.reject({ code: "outcome_unknown" });
    else result.resolve({ operationId: "b".repeat(32), state: "complete" });
    await settle(); stale.resolve(headHistory(5)); await settle();
    expect(h.root.textContent).toContain("Local Draft · revision 4");
    expect(h.root.textContent).toContain(failed ? "outcome_unknown" : "Committed locally");
    expect(control(h.root, "Share selected revision").disabled).toBe(failed);
    if (failed) {
      await h.click("Retry exact action");
      expect(h.calls("snapshot.publish")[1]).toEqual(h.calls("snapshot.publish")[0]);
    }
  });
}

for (const staleError of [false, true]) {
  it(`does not let an older history page ${staleError ? "error hide" : "undo"} a newer same-Draft refresh`, async () => {
    const page = deferred(); let reads = 0;
    const h = await setup({ "draft.history": (p) => (p as { before?: string }).before ? page.promise : reads++ === 0 ? { ...history, nextBefore: "cursor" } : headHistory(6) });
    await h.click("Private demo"); await h.click("View revision 3"); await h.click("Older revisions");
    await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 6, deleted: false }); await settle();
    if (staleError) page.reject({ code: "obsolete" });
    else page.resolve({ ...history, revisions: [{ ...history.revisions[1]!, revision: 2 }] });
    await settle();
    expect(h.root.textContent).not.toContain("obsolete");
    expect(h.root.textContent).toContain("View revision 6");
    expect(h.root.textContent).not.toContain("View revision 2");
    expect(h.root.textContent).toContain("Local Draft · revision 3");
  });
}

it("keeps a refresh newer than the post-restore read alive after the action finishes", async () => {
  const restored = deferred(); const latest = deferred(); let reads = 0;
  const h = await setup({
    "draft.history": () => reads++ === 0 ? history : reads === 2 ? restored.promise : latest.promise,
    "draft.restore": () => ({ revision: 5 }),
  });
  await h.click("Private demo"); await h.click("Restore selected revision as new head");
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 6, deleted: false }); await settle();
  restored.resolve(headHistory(5)); await settle();
  latest.resolve(headHistory(6)); await settle();
  expect(h.root.textContent).toContain("Local Draft · revision 6");
});
