// @vitest-environment happy-dom
// TEAM.SYS.PKG-R22, TEAM.SYS.PKG-R23, TEAM.SYS.PKG-R24: mounted Person workflows.
import { createFakePackageClient, createTestMountContext } from "@teamarness/package-ui-sdk/testing";
import uiContract from "../../ui-contract.json";
import type { PackageUnmount, PackageValue, PackageLinks, LinkTarget, CurrentResource } from "@teamarness/package-ui-sdk";
import { afterEach, expect, it } from "vitest";
import { mount } from "./index";
import type { HistoryPage, SnapshotManifest, SnapshotSummary } from "./contract.generated";

const cleanups: PackageUnmount[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function settle() { for (let n = 0; n < 30; n++) await Promise.resolve(); }
const history: HistoryPage = {
  incarnation: "a".repeat(32), head: 4, highWater: 4, earliestRevision: 3,
  revisions: [4, 3].map((revision) => ({ revision, title: `Revision ${revision}`, operation: revision === 3 ? "migration" : "update",
    updatedAt: "2026-11-28T00:00:00Z", updatedBy: { kind: "agent", identity: "f".repeat(64) } })),
};
const snapshot: SnapshotSummary = { snapshotId: "1".repeat(64), rootId: "1".repeat(64), exhibitId: "shared-demo", title: "Shared demo",
  author: "e".repeat(64), orderKey: "0".repeat(80) + "01", archived: false, locallyRemoved: false, conflict: false, defaultVisible: true, historicalNewest: true };
/** `snapshot.read` answers with the full manifest: the summary plus its entry and files. */
const manifest = (summary: SnapshotSummary): SnapshotManifest => ({ ...summary, entry: "index.html", fileCount: 1,
  files: [{ path: "index.html", size: 20, blobId: "b".repeat(64), sha256: "c".repeat(64) }] });
/** A projection high-water value is an opaque 64-hex digest; its content does not matter to the UI. */
const HIGH_WATER = "0".repeat(64);
type Handler = (payload: PackageValue) => PackageValue | Promise<PackageValue>;
async function setup(overrides: Record<string, Handler> = {}, snapshots = [snapshot], links?: PackageLinks) {
  const fake = createFakePackageClient({ contract: uiContract, requests: {
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: 4, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: 4, url: "teamarness-content://localhost/head/index.html" }),
    "draft.history": () => history,
    "draft.revision.open": (p) => ({ revision: (p as { revision: number }).revision, url: "teamarness-content://localhost/old/index.html" }),
    "snapshot.publication.pending": () => ({ publication: null }),
    "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots, highWater: HIGH_WATER, showArchived: false }),
    "snapshot.read": (p) => manifest(snapshots.find((s) => s.snapshotId === (p as { snapshotId: string }).snapshotId) ?? snapshot),
    "snapshot.status": () => ({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [] }),
    "snapshot.open": () => ({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [], url: "teamarness-content://localhost/shared/index.html" }),
    ...overrides,
  }, subscriptions: { "exhibits.changed": () => undefined, "snapshots.changed": () => undefined } });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const cleanup = await mount(createTestMountContext({ client: fake.client, root, links })); cleanups.push(cleanup);
  await settle();
  const click = async (label: string, scope?: string) => {
    const button = control(root, label, scope);
    expect(button.disabled, `Enabled button: ${label}`).toBe(false);
    button.click(); await settle();
  };
  return { root, fake, click, cleanup, calls: (name: string) => fake.calls.filter((c) => c.operation === name).map((c) => c.payload) };
}

/** The details pane (header, notices, action Retry) and the sidebar (list, filter Retry). */
const DETAILS = ".exhibits-details";
const SIDEBAR = ".exhibits-sidebar";
/** A button by its text, accessible name or Exhibit title; "View revision N" is that revision's row. */
function find(root: ShadowRoot, label: string, scope?: string): HTMLButtonElement | undefined {
  const view = /^View revision (\d+)$/.exec(label);
  const within = scope ? root.querySelector(scope) : root;
  return [...within?.querySelectorAll<HTMLButtonElement>("button") ?? []].find((b) =>
    view ? b.querySelector(".exhibits-revision-label")?.textContent === `Revision ${view[1]}`
      : b.textContent === label || b.getAttribute("aria-label") === label || b.querySelector(".exhibits-item-title")?.textContent === label);
}
function control(root: ShadowRoot, label: string, scope?: string) {
  let result = find(root, label, scope);
  const more = root.querySelector<HTMLButtonElement>('[aria-label="More actions"]');
  if (!result && more && more.getAttribute("aria-expanded") !== "true") { more.click(); result = find(root, label, scope); }
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}
const heading = (root: ShadowRoot) => root.querySelector(".exhibits-details")?.textContent ?? "";
const revisionLabels = (root: ShadowRoot) => [...root.querySelectorAll(".exhibits-revision-label")].map((e) => e.textContent);


it("browses exact private history, pins old revisions during updates, and shares only the selected revision", async () => {
  const h = await setup({ "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete", recordId: snapshot.snapshotId }) });
  await h.click("Private demo");
  expect(revisionLabels(h.root)).toEqual(["Revision 4", "Revision 3"]);
  await h.click("View revision 3");
  expect(h.calls("draft.revision.open")).toEqual([{ exhibitId: "demo", incarnation: history.incarnation, revision: 3 }]);
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/old/");
  expect(h.calls("exhibit.open")).toHaveLength(1);
  await h.click("Share this revision");
  expect(h.calls("snapshot.publish")).toEqual([{ exhibitId: "demo", incarnation: history.incarnation, revision: 3, operationId: expect.stringMatching(/^[a-f0-9]{32}$/) }]);
  expect(h.root.textContent).toContain("Shared. It reaches teammates as they sync.");
});

it("clears the sharing notice when sharing finishes before the reply to Share arrives", async () => {
  let finished = false;
  const hooks: { emit?: () => Promise<void> } = {};
  const h = await setup({
    "snapshot.publish": async (p) => {
      // The backend finishes in the background and sends its change notice before replying.
      finished = true; await hooks.emit?.();
      return { operationId: (p as { operationId: string }).operationId, state: "committed", recordId: snapshot.snapshotId };
    },
    "snapshot.publication.pending": () => ({ publication: null }),
    "draft.history": () => finished ? { ...history, revisions: [{ ...history.revisions[0]!, shared: "shared", snapshotId: snapshot.snapshotId }, history.revisions[1]!] } : history,
  });
  hooks.emit = () => h.fake.emit("snapshots.changed", {});
  await h.click("Private demo");
  await h.click("Share this revision"); await settle();
  expect(h.root.textContent).not.toContain("Sharing… This continues in the background");
  expect(h.calls("snapshot.publication.pending").length).toBeGreaterThanOrEqual(2);
});

it("clears the sharing notice when sharing finishes after the reply to Share arrives", async () => {
  let published = false; let finished = false;
  const operationId = "f".repeat(32);
  const h = await setup({
    "snapshot.publish": () => { published = true; return { operationId, state: "captured" }; },
    "snapshot.publication.pending": () => ({ publication: published && !finished ? { operationId, state: "captured" } : null }),
    "draft.history": () => finished ? { ...history, revisions: [{ ...history.revisions[0]!, shared: "shared", snapshotId: snapshot.snapshotId }, history.revisions[1]!] } : history,
  });
  await h.click("Private demo");
  await h.click("Share this revision");
  expect(h.root.textContent).toContain("Sharing… This continues in the background");
  // The background work finishes after the reply and sends its change notice.
  finished = true; await h.fake.emit("snapshots.changed", {}); await settle();
  expect(h.root.textContent).not.toContain("Sharing… This continues in the background");
  expect(h.root.querySelector(".exhibits-revision .exhibits-status--shared")).not.toBeNull();
  expect(h.calls("snapshot.publication.status")).toEqual([]);
});

it("clears the sharing notice when sharing finishes while another action is in flight", async () => {
  let published = false; let finished = false;
  const operationId = "f".repeat(32);
  const opening = deferred();
  const h = await setup({
    "snapshot.publish": () => { published = true; return { operationId, state: "captured" }; },
    "snapshot.publication.pending": () => ({ publication: published && !finished ? { operationId, state: "captured" } : null }),
    "draft.revision.open": () => opening.promise,
    "draft.history": () => finished ? { ...history, revisions: [{ ...history.revisions[0]!, shared: "shared", snapshotId: snapshot.snapshotId }, history.revisions[1]!] } : history,
  });
  await h.click("Private demo");
  await h.click("Share this revision");
  expect(h.root.textContent).toContain("Sharing… This continues in the background");
  await h.click("View revision 3"); // Its open stays in flight.
  // The background work finishes while that action is busy and sends its change notice.
  finished = true; await h.fake.emit("snapshots.changed", {}); await settle();
  opening.resolve({ revision: 3, url: "teamarness-content://localhost/old/index.html" }); await settle();
  expect(h.root.textContent).not.toContain("Sharing… This continues in the background");
  expect(h.calls("snapshot.publication.status")).toEqual([]);
});

it("keeps the owed re-read when an older action finishes during Share", async () => {
  const operationId = "f".repeat(32);
  const older = deferred();
  const hooks: { emit?: () => Promise<void> } = {};
  const h = await setup({
    "draft.revision.open": () => older.promise,
    "snapshot.publish": async () => {
      // The publication finishes and notifies, then the older action replies, then Share replies.
      await hooks.emit?.();
      older.resolve({ revision: 3, url: "teamarness-content://localhost/old/index.html" }); await settle();
      return { operationId, state: "captured" };
    },
  });
  hooks.emit = () => h.fake.emit("snapshots.changed", {});
  await h.click("Private demo");
  await h.click("View revision 3"); // Its open stays in flight.
  await h.click("View revision 4"); // Selecting the head again starts a new selection.
  await h.click("Share this revision"); await settle();
  expect(h.root.textContent).not.toContain("Sharing… This continues in the background");
});

it("keeps conflicting roots and concurrent results visible as named versions of one Exhibit, without keys", async () => {
  const siblings = [{ ...snapshot, authorName: "Dana" }, { ...snapshot, snapshotId: "2".repeat(64), title: "Concurrent result", defaultVisible: false, authorName: "Dana" },
    { ...snapshot, snapshotId: "3".repeat(64), rootId: "3".repeat(64), title: "Independent root", archived: true, defaultVisible: false, authorName: "Priya" }]
    .map((s) => ({ ...s, conflict: true }));
  const h = await setup({ "snapshot.preferences": () => ({ showArchived: true }) }, siblings);
  expect([...h.root.querySelectorAll(".exhibits-item-title")].map((e) => e.textContent)).toEqual(["Private demo", "Shared demo"]);
  await h.click("Shared demo");
  expect([...h.root.querySelectorAll(".exhibits-version")].map((e) => e.textContent)).toEqual(["Dana's version", "Priya's version"]);
  expect(h.root.querySelectorAll('.exhibits-revision[title="Concurrent result"], .exhibits-revision[title="Independent root"]')).toHaveLength(2);
  expect(h.root.querySelector(".exhibits-badge--warning")).not.toBeNull();
  expect(heading(h.root)).toContain("Two people created and shared this Exhibit separately");
  expect(heading(h.root)).toContain("Shared by Dana");
  expect(h.root.textContent).not.toContain(snapshot.author);
  expect(h.root.textContent).not.toContain(snapshot.snapshotId);
  expect(h.root.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/shared/");
});

it("requires explicit Download before removed open or continuation, then distinguishes unavailable from failure", async () => {
  const removed = { ...snapshot, locallyRemoved: true, archived: true };
  let restored = false; let ready = false;
  const status = () => ({ snapshotId: snapshot.snapshotId, ready, locallyRemoved: !restored,
    states: restored && !ready ? [{ state: "unavailable", reason: "no_peer", count: 1 }] : [] });
  const h = await setup({
    "snapshot.status": status,
    "snapshot.restore": () => { restored = true; return status(); },
    "snapshot.preferences": () => ({ showArchived: true }),
  }, [removed]);
  await h.click("Shared demo");
  expect(h.calls("snapshot.open")).toEqual([]);
  expect(heading(h.root)).toContain("Download it to view it again");
  expect(find(h.root, "Create Draft from share")).toBeUndefined();
  await h.click("Download to this device");
  expect(h.calls("snapshot.restore")).toHaveLength(1);
  expect(h.calls("snapshot.open")).toEqual([]);
  expect(heading(h.root)).toContain("Not available from anyone online right now");
  ready = true; await h.fake.emit("snapshots.changed", {}); await settle();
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
  await h.click("Show archived");
  expect(h.calls("snapshot.preferences")).toContainEqual({ showArchived: true });
  await h.fake.emit("snapshots.changed", {}); await settle();
  expect(h.calls("snapshot.open")).toHaveLength(1);
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/shared/");
  expect(find(h.root, "Hide archived")?.getAttribute("aria-pressed")).toBe("true");
});

it("guards restore and confirmed full-history deletion and retries the same failed command", async () => {
  let fail = true;
  const h = await setup({ "draft.restore": () => { if (fail) throw { packageError: { code: "exhibits.revision_conflict" } }; return { revision: 5 }; },
    "draft.delete": () => ({ deleted: true }) });
  await h.click("Private demo"); await h.click("View revision 3");
  await h.click("Restore as latest revision (keeps history)");
  expect(h.root.textContent).toContain("exhibits.revision_conflict");
  fail = false; await h.click("Retry", DETAILS);
  expect(h.calls("draft.restore")[0]).toEqual(h.calls("draft.restore")[1]);
  expect(h.calls("draft.restore")[0]).toMatchObject({ incarnation: history.incarnation, expectedRevision: 4, sourceRevision: 3 });
  await h.click("Delete Draft and its history…");
  expect(h.calls("draft.delete")).toEqual([]);
  expect(heading(h.root)).toContain("Delete this Draft and all its revisions?");
  await h.click("Delete");
  expect(h.calls("draft.delete")[0]).toMatchObject({ incarnation: history.incarnation, expectedRevision: 4 });
  expect(h.root.querySelector("iframe")).toBeNull();
});

it("discovers durable admitted publication after remount, disables sharing/deletion and never offers unsafe cancellation", async () => {
  const pending = { operationId: "c".repeat(32), state: "admitted" };
  const h = await setup({ "snapshot.publication.pending": () => ({ publication: pending }),
    "snapshot.publication.status": () => ({ ...pending, state: "complete" }) });
  await h.click("Private demo");
  expect(h.root.textContent).toContain("Sharing… This continues");
  expect(control(h.root, "Share this revision").disabled).toBe(true);
  expect(find(h.root, "Cancel sharing")).toBeUndefined();
  await h.click("Check again");
  expect(h.root.textContent).toContain("Shared. It reaches teammates as they sync.");
  expect(h.calls("snapshot.publish")).toEqual([]);
});

it("continues archived retained content into the same Exhibit as a guarded replacement, without unarchiving or publishing", async () => {
  const h = await setup({ "snapshot.continue": () => ({ revision: 5 }), "snapshot.preferences": () => ({ showArchived: true }) }, [{ ...snapshot, archived: true }]);
  await h.click("Shared demo");
  await h.click("Create Draft from share");
  expect(h.calls("draft.history")[0]).toEqual({ exhibitId: "shared-demo" });
  expect(h.calls("snapshot.continue")).toEqual([{ exhibitId: "shared-demo", snapshotId: snapshot.snapshotId,
    expectedRevision: 4, incarnation: history.incarnation, operationId: expect.stringMatching(/^[a-f0-9]{32}$/) }]);
  expect(h.calls("snapshot.archive")).toEqual([]);
  expect(h.calls("snapshot.publish")).toEqual([]);
});

it("continues into a new Exhibit when there is no local Draft, and names a conflicting copy", async () => {
  const h = await setup({ "snapshot.continue": () => ({ revision: 1 }),
    "draft.history": (p) => { if ((p as { exhibitId: string }).exhibitId !== "demo") throw { packageError: { code: "exhibits.not_found" } }; return history; } },
  [snapshot, { ...snapshot, snapshotId: "4".repeat(64), rootId: "4".repeat(64), exhibitId: "launch", title: "Launch", conflict: true }]);
  await h.click("Shared demo"); await h.click("Create Draft from share");
  expect(h.calls("snapshot.continue")[0]).toEqual({ exhibitId: "shared-demo", snapshotId: snapshot.snapshotId, expectedRevision: 0, operationId: expect.stringMatching(/^[a-f0-9]{32}$/) });
  await h.click("Launch"); await h.click("Continue under a new name");
  const name = h.root.querySelector<HTMLInputElement>(".exhibits-popover input")!;
  name.value = "Launch — Q1 plan"; name.dispatchEvent(new Event("input"));
  h.root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await settle();
  expect(h.calls("snapshot.continue")[1]).toEqual({ exhibitId: "launch-q1-plan", snapshotId: "4".repeat(64), expectedRevision: 0, title: "Launch — Q1 plan", operationId: expect.stringMatching(/^[a-f0-9]{32}$/) });
});

it("continues under a new name without ASCII letters, and refuses a name already in use without a futile Retry", async () => {
  let taken = false;
  const h = await setup({
    "snapshot.continue": () => { if (taken) throw { packageError: { code: "exhibits.revision_conflict" } }; return { revision: 1 }; },
    "draft.history": (p) => { if ((p as { exhibitId: string }).exhibitId !== "demo") throw { packageError: { code: "exhibits.not_found" } }; return history; },
  }, [{ ...snapshot, snapshotId: "4".repeat(64), rootId: "4".repeat(64), exhibitId: "launch", title: "Launch", conflict: true }]);
  const rename = async (value: string) => {
    await h.click("Launch"); if (!h.root.querySelector(".exhibits-popover input")) await h.click("Continue under a new name");
    const name = h.root.querySelector<HTMLInputElement>(".exhibits-popover input")!;
    name.value = value; name.dispatchEvent(new Event("input"));
    h.root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await settle();
  };
  await rename("計画");
  expect(h.calls("snapshot.continue")[0]).toMatchObject({ exhibitId: expect.stringMatching(/^exhibit-[a-f0-9]{8}$/), title: "計画", expectedRevision: 0 });
  // A name whose ID is already listed is refused before anything is copied.
  await rename("Demo");
  expect(h.calls("snapshot.continue")).toHaveLength(1);
  expect(heading(h.root)).toContain("already uses that name");
  // A name taken by an Exhibit not listed yet is refused by the Backend.
  taken = true; await rename("Elsewhere");
  expect(h.calls("snapshot.continue")).toHaveLength(2);
  expect(heading(h.root)).toContain("already uses that name");
  expect(find(h.root, "Retry")).toBeUndefined();
});

it("labels both versions of a conflict and explains it for the Person who has the local Draft", async () => {
  // Dana created "demo" and shared revision 3; Priya separately created and shared "demo".
  const own = { ...snapshot, snapshotId: "5".repeat(64), rootId: "5".repeat(64), exhibitId: "demo", title: "Private demo", authorName: "Dana", conflict: true, defaultVisible: false };
  const other = { ...snapshot, snapshotId: "6".repeat(64), rootId: "6".repeat(64), exhibitId: "demo", title: "Private demo", authorName: "Priya", conflict: true };
  const shared: HistoryPage = { ...history, revisions: [history.revisions[0]!, { ...history.revisions[1]!, shared: "shared", snapshotId: own.snapshotId }] };
  const h = await setup({ "draft.history": () => shared, "snapshot.publish": () => { throw { packageError: { code: "exhibits.identity_conflict" } }; } }, [own, other]);
  await h.click("Private demo");
  expect([...h.root.querySelectorAll(".exhibits-version")].map((e) => e.textContent)).toEqual(["Your version", "Priya's version"]);
  expect(revisionLabels(h.root)).toEqual(["Revision 4", "Revision 3", "Shared by Priya"]);
  expect(heading(h.root)).toContain("Two people created and shared this Exhibit separately");
  const share = control(h.root, "Share this revision");
  expect(share.disabled).toBe(true);
  expect(share.title).toContain("Continue under a new name");
});

it("does not offer a Retry that cannot succeed after an identity conflict", async () => {
  const h = await setup({ "snapshot.publish": () => { throw { packageError: { code: "exhibits.identity_conflict" } }; } });
  await h.click("Private demo"); await h.click("Share this revision");
  expect(heading(h.root)).toContain("Continue under a new name");
  expect(find(h.root, "Retry")).toBeUndefined();
  expect(control(h.root, "Share this revision").disabled).toBe(false);
});

it("cancels captured publication only with its existing identity", async () => {
  const operationId = "d".repeat(32);
  const h = await setup({ "snapshot.publication.pending": () => ({ publication: { operationId, state: "captured" } }),
    "snapshot.publication.cancel": () => ({ operationId, state: "cancelled" }) });
  await h.click("Private demo"); await h.click("Cancel sharing");
  expect(h.calls("snapshot.publication.cancel")).toEqual([{ operationId }]);
  expect(h.calls("snapshot.publish")).toEqual([]);
  expect(h.root.textContent).toContain("Sharing cancelled.");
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
  expect(heading(h.root)).toContain("This content couldn't be verified.");
  expect(h.root.textContent).toContain("integrity");
  expect(h.root.querySelector("iframe")).toBeNull();
  await h.click("Archive for everyone"); fail = false; await h.click("Retry", DETAILS);
  expect(h.calls("snapshot.archive")).toHaveLength(2);
  expect(h.calls("snapshot.archive")[0]).toEqual(h.calls("snapshot.archive")[1]);
});

it("removes only the selected Snapshot view and leaves private Draft listing and history accessible", async () => {
  let removed = false;
  const status = () => ({ snapshotId: snapshot.snapshotId, locallyRemoved: removed, ready: !removed, states: [] });
  const h = await setup({ "snapshot.remove": () => { removed = true; return status(); }, "snapshot.status": status });
  await h.click("Shared demo"); await h.click("Remove from this device");
  expect(h.root.querySelector("iframe")).toBeNull();
  expect(heading(h.root)).toContain("Download it to view it again");
  expect(heading(h.root)).toContain("The team still has it.");
  await h.click("Private demo");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head/");
  expect(h.calls("snapshot.restore")).toEqual([]);
});

it("updates the selected archived badge even when the viewer filter hides its row, without refetching content", async () => {
  let archived = false;
  const h = await setup({
    "snapshot.list": () => ({ snapshots: archived ? [] : [snapshot], highWater: HIGH_WATER, showArchived: false }),
    "snapshot.read": () => manifest({ ...snapshot, archived }),
    "snapshot.archive": () => { archived = true; return { state: "complete", operationId: "d".repeat(32) }; },
  });
  await h.click("Shared demo"); await h.click("Archive for everyone");
  await h.fake.emit("snapshots.changed", {}); await settle();
  expect(heading(h.root)).toContain("Shared · Archived");
  expect(control(h.root, "Unarchive for everyone")).toBeDefined();
  expect(h.calls("snapshot.open")).toHaveLength(1);
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/shared/");
});

it("keeps an admitted archive operation retryable with its original identity rather than offering another action", async () => {
  let complete = false;
  const h = await setup({ "snapshot.archive": (p) => ({ operationId: (p as { operationId: string }).operationId, state: complete ? "complete" : "admitted" }) });
  await h.click("Shared demo"); await h.click("Archive for everyone");
  expect(heading(h.root)).toContain("Archiving is admitted.");
  complete = true; await h.click("Retry", DETAILS);
  expect(h.calls("snapshot.archive")).toHaveLength(2);
  expect(h.calls("snapshot.archive")[1]).toEqual(h.calls("snapshot.archive")[0]);
});

it("cleans the DOM and both streams even if closing one subscription fails", async () => {
  const fake = createFakePackageClient({ contract: uiContract, requests: {
    "exhibit.list": () => ({ exhibits: [] }), "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots: [], highWater: HIGH_WATER, showArchived: false }),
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
    return { ...headHistory(5), earliestRevision: 2, nextBefore: "cursor" };
  } });
  await h.click("Private demo"); await h.click("View revision 3"); await h.click("Show older revisions");
  expect(revisionLabels(h.root)).toContain("Revision 2");
  expect(h.calls("draft.history")).toContainEqual({ exhibitId: "demo", before: "cursor" });
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
  fail = true; await h.click("Show older revisions");
  expect(h.root.textContent).toContain("exhibits.history_changed");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/old/");
});

it("does not hide a failed archive-preference read behind a successful list refresh", async () => {
  let fail = true;
  const h = await setup({ "snapshot.preferences": () => { if (fail) throw { code: "backend_unavailable" }; return { showArchived: true }; } });
  expect(h.root.textContent).toContain("Couldn't read your archive filter.");
  fail = false; await h.click("Retry", SIDEBAR);
  expect(find(h.root, "Hide archived")?.getAttribute("aria-pressed")).toBe("true");
  expect(h.root.textContent).not.toContain("Couldn't read your archive filter.");
});

it("does not replace a newer saved archive filter with an older delayed save reply", async () => {
  let release: ((value: PackageValue) => void) | undefined;
  const h = await setup({ "snapshot.preferences": (p) => {
    const desired = (p as { showArchived?: boolean }).showArchived;
    if (desired === true) return new Promise((resolve) => { release = resolve; });
    return { showArchived: false };
  } });
  await h.click("Show archived");
  await h.fake.emit("snapshots.changed", {}); await settle();
  await h.click("Hide archived");
  release?.({ showArchived: true }); await settle();
  expect(h.root.querySelector('[aria-pressed]')?.getAttribute("aria-pressed")).toBe("false");
});

function deferred() {
  let resolve!: (value: PackageValue) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<PackageValue>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const headHistory = (head: number): HistoryPage => ({ ...history, head, highWater: head,
  revisions: [{ ...history.revisions[0]!, revision: head }, history.revisions[1]!] });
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
      expect(heading(h.root)).toContain(`Revision ${pinned ? 3 : 6} · `);
      expect(revisionLabels(h.root)).toContain("Revision 6");
      expect(revisionLabels(h.root)).not.toContain("Revision 5");
      expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain(pinned ? "/old/" : "/head6/");
      await h.click("Share this revision");
      expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: pinned ? 3 : 6 });
      if (pinned) {
        // Restore is offered only for an earlier revision.
        await h.click("Restore as latest revision (keeps history)"); await h.click("Retry", DETAILS);
        expect(h.calls("draft.restore")[0]).toMatchObject({ expectedRevision: 6, sourceRevision: 3 });
        expect(h.calls("draft.restore")[1]).toEqual(h.calls("draft.restore")[0]);
      } else expect(find(h.root, "Restore as latest revision (keeps history)")).toBeUndefined();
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
  expect(h.root.textContent).toContain("Sharing… This continues");
  expect(control(h.root, "Share this revision").disabled).toBe(true);
  expect(control(h.root, "Delete Draft and its history…").disabled).toBe(true);
  await change(); await change(); reads[3]!.resolve(headHistory(7)); await settle();
  reads[2]!.reject({ code: "obsolete" }); await settle();
  expect(h.root.textContent).not.toContain("obsolete");
  expect(heading(h.root)).toContain("Revision 7 · ");
});

for (const action of ["Share this revision", "Check again", "Cancel sharing", "Restore as latest revision (keeps history)", "Delete"]) {
  for (const staleError of [false, true]) {
    it(`protects ${action} from an older publication ${staleError ? "error" : "reply"} without retiring independent history`, async () => {
      const stale = deferred(); let reads = 0;
      const operationId = "b".repeat(32);
      const status = { operationId, state: "captured" };
      const h = await setup({
        "draft.history": () => reads++ === 0 ? history : reads === 2 ? stale.promise : headHistory(7),
        "snapshot.publication.pending": () => ({ publication: ["Check again", "Cancel sharing"].includes(action) ? status : null }),
        "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
        "snapshot.publication.status": () => ({ operationId, state: "complete" }),
        "snapshot.publication.cancel": () => ({ operationId, state: "cancelled" }),
        "draft.restore": () => ({ revision: 7 }), "draft.delete": () => ({ deleted: true }),
      });
      await h.click("Private demo");
      await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 4, deleted: false }); await settle();
      if (action === "Delete") await h.click("Delete Draft and its history…");
      if (action === "Restore as latest revision (keeps history)") await h.click("View revision 3");
      await h.click(action);
      if (staleError) stale.reject({ code: "obsolete" }); else stale.resolve(history); await settle();
      expect(h.root.textContent).not.toContain("obsolete");
      if (!["Restore as latest revision (keeps history)", "Delete"].includes(action)) expect(heading(h.root)).toContain("Revision 4 · ");
      if (action === "Share this revision" || action === "Check again") expect(h.root.textContent).toContain("Shared. It reaches teammates as they sync.");
      if (action === "Cancel sharing") expect(h.root.textContent).toContain("Sharing cancelled.");
      if (action === "Restore as latest revision (keeps history)") { expect(heading(h.root)).toContain("Revision 3 · "); expect(revisionLabels(h.root)).toContain("Revision 7"); }
      if (action === "Delete") expect(h.root.textContent).toContain("Draft deleted.");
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
    if (retire === "deletion") await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 0, deleted: true });
    if (retire === "disposal") await h.cleanup();
    stale.resolve(headHistory(5)); await settle();
    expect(heading(h.root)).not.toContain("Revision 5 · ");
    if (retire === "disposal") expect(h.root.childElementCount).toBe(0);
  });
}

// Verifies: TEAM.SYS.PKG-R18, TEAM.SYS.PKG-R23. Captured actions and current selection are independent.
for (const action of ["publish", "status", "cancel"] as const) {
  for (const failed of [false, true]) for (const historyFirst of [false, true]) for (const pinned of [false, true]) {
    it(`reconciles current history independently of ${action} (${failed ? "error/retry" : "result"}, historyFirst=${historyFirst}, pinned=${pinned})`, async () => {
      const result = deferred(); const current = deferred(); let reads = 0; let head = 4; let actionCalls = 0;
      const operation = action === "publish" ? "snapshot.publish" : `snapshot.publication.${action}`;
      const terminal = action === "cancel" ? "cancelled" : action === "status" ? "complete" : "captured";
      const h = await setup({
        "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
        "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
        "draft.history": () => reads++ === 0 ? history : current.promise,
        "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "captured" }),
        "snapshot.publication.status": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
        [operation]: (p) => ++actionCalls === 1 ? result.promise : { operationId: (p as { operationId: string }).operationId, state: terminal },
      });
      await h.click("Private demo"); if (pinned) await h.click("View revision 3");
      await h.click("Share this revision");
      if (action !== "publish") await h.click(action === "status" ? "Check again" : "Cancel sharing");
      const original = h.calls("snapshot.publish")[0]!;
      expect(original).toMatchObject({ revision: pinned ? 3 : 4, incarnation: history.incarnation });
      head = 5; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
      if (historyFirst) { current.resolve(headHistory(5)); await settle(); }
      if (failed) result.reject({ code: "outcome_unknown" });
      else result.resolve({ operationId: (original as { operationId: string }).operationId, state: terminal });
      await settle(); if (!historyFirst) { current.resolve(headHistory(5)); await settle(); }
      expect(heading(h.root)).toContain(`Revision ${pinned ? 3 : 5} · `);
      expect(revisionLabels(h.root)).toContain("Revision 5");
      expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain(pinned ? "/old/" : "/head5/");
      if (failed) {
        expect(h.root.textContent).toContain("outcome_unknown");
        expect(control(h.root, "Share this revision").disabled).toBe(true);
        await h.click("Retry", DETAILS);
        expect(h.calls(operation)[1]).toEqual(h.calls(operation)[0]);
      }
      if (action === "publish") {
        expect(control(h.root, "Share this revision").disabled).toBe(true);
        expect(control(h.root, "Delete Draft and its history…").disabled).toBe(true);
        await h.click("Check again");
        expect(h.calls("snapshot.publication.status")[0]).toEqual({ operationId: (original as { operationId: string }).operationId });
      }
      expect(h.root.textContent).toContain(action === "cancel" ? "Sharing cancelled." : "Shared. It reaches teammates as they sync.");
      expect(control(h.root, "Share this revision").disabled).toBe(false);
      await h.click("Share this revision");
      expect(h.calls("snapshot.publish").at(-1)).toMatchObject({ revision: pinned ? 3 : 5 });
      expect((h.calls("snapshot.publish").at(-1) as { operationId: string }).operationId).not.toBe((original as { operationId: string }).operationId);
    });
  }
}

// Verifies: TEAM.SYS.PKG-R18, TEAM.SYS.PKG-R22, TEAM.SYS.PKG-R23.
for (const delayed of ["history", "pending"] as const) for (const latestFirst of [false, true]) {
  it(`retains changes during initial binding (${delayed} delayed, latestFirst=${latestFirst})`, async () => {
    const initial = deferred(); const five = deferred(); const six = deferred(); let reads = 0; let pendingReads = 0; let head = 4;
    const h = await setup({
      "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
      "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
      "draft.history": () => ++reads === 1 ? delayed === "history" ? initial.promise : history : reads === 2 ? five.promise : six.promise,
      "snapshot.publication.pending": () => ++pendingReads === 1 && delayed === "pending" ? initial.promise : { publication: null },
      "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "captured" }),
      "snapshot.publication.status": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
      "draft.restore": () => { throw { code: "revision_conflict" }; },
    });
    await h.click("Private demo");
    for (const revision of [5, 6]) { head = revision; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision, deleted: false }); await settle(); }
    const finishInitial = async () => { initial.resolve(delayed === "history" ? history : { publication: null }); five.resolve(headHistory(5)); await settle(); };
    if (!latestFirst) await finishInitial();
    six.resolve(headHistory(6)); await settle(); if (latestFirst) await finishInitial();
    expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head6/");
    expect(heading(h.root)).toContain("Revision 6 · ");
    expect(revisionLabels(h.root)).toContain("Revision 6");
    await h.click("Share this revision"); await h.click("Check again"); await h.click("Share this revision");
    expect(h.calls("snapshot.publish")).toHaveLength(2);
    expect(h.calls("snapshot.publish").every((p) => (p as { revision: number }).revision === 6)).toBe(true);
    await h.click("Check again"); await h.click("View revision 3"); await h.click("Restore as latest revision (keeps history)");
    expect(h.calls("draft.restore")[0]).toMatchObject({ expectedRevision: 6, sourceRevision: 3 });
  });
}

for (const staleError of [false, true]) {
  it(`does not let an older history page ${staleError ? "error hide" : "undo"} a newer same-Draft refresh`, async () => {
    const page = deferred(); let reads = 0;
    const h = await setup({ "draft.history": (p) => (p as { before?: string }).before ? page.promise : reads++ === 0 ? { ...history, nextBefore: "cursor" } : headHistory(6) });
    await h.click("Private demo"); await h.click("View revision 3"); await h.click("Show older revisions");
    await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 6, deleted: false }); await settle();
    if (staleError) page.reject({ code: "obsolete" });
    else page.resolve({ ...history, revisions: [{ ...history.revisions[1]!, revision: 2 }] });
    await settle();
    expect(h.root.textContent).not.toContain("obsolete");
    expect(revisionLabels(h.root)).toContain("Revision 6");
    expect(revisionLabels(h.root)).not.toContain("Revision 2");
    expect(heading(h.root)).toContain("Revision 3 · ");
  });
}

it("keeps a refresh newer than the post-restore read alive after the action finishes", async () => {
  const restored = deferred(); const latest = deferred(); let reads = 0;
  const h = await setup({
    "draft.history": () => reads++ === 0 ? history : reads === 2 ? restored.promise : latest.promise,
    "draft.restore": () => ({ revision: 5 }),
  });
  await h.click("Private demo"); await h.click("View revision 3"); await h.click("Restore as latest revision (keeps history)");
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 6, deleted: false }); await settle();
  restored.resolve(headHistory(5)); await settle();
  latest.resolve(headHistory(6)); await settle();
  expect(revisionLabels(h.root)).toContain("Revision 6");
  expect(revisionLabels(h.root)).not.toContain("Revision 5");
});

for (const delayed of ["history", "viewer"] as const) {
  it(`does not enable a new Share until current viewer and history agree (${delayed} delayed)`, async () => {
    const response = deferred(); let head = 4; let reads = 0; let opens = 0;
    const h = await setup({
      "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
      "exhibit.open": () => ++opens === 1 || delayed !== "viewer" ? { revision: head, url: `teamarness-content://localhost/head${head}/index.html` } : response.promise,
      "draft.history": () => ++reads === 1 ? history : delayed === "history" ? response.promise : headHistory(head),
      "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
    });
    await h.click("Private demo"); head = 5;
    await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
    expect(control(h.root, "Share this revision").disabled).toBe(true);
    response.resolve(delayed === "history" ? headHistory(5) : { revision: 5, url: "teamarness-content://localhost/head5/index.html" }); await settle();
    expect(control(h.root, "Share this revision").disabled).toBe(false);
    expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head5/");
    expect(heading(h.root)).toContain("Revision 5 · "); await h.click("Share this revision");
    expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: 5 });
  });
}

it("reconciles a newer initial viewer even without a second Draft notification", async () => {
  const initial = deferred(); let reads = 0;
  const h = await setup({
    "exhibit.open": () => ({ revision: 5, url: "teamarness-content://localhost/head5/index.html" }),
    "draft.history": () => ++reads === 1 ? initial.promise : headHistory(5),
    "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
  });
  await h.click("Private demo"); initial.resolve(history); await settle();
  expect(heading(h.root)).toContain("Revision 5 · ");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head5/");
  await h.click("Share this revision"); expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: 5 });
});

for (const retire of ["selection", "deletion", "recreation", "disposal"] as const) for (const failed of [false, true]) {
  it(`retires initial binding on ${retire} (${failed ? "error" : "reply"})`, async () => {
    const initial = deferred(); let reads = 0;
    const h = await setup({ "draft.history": () => ++reads === 1 ? initial.promise : { ...headHistory(6), incarnation: "c".repeat(32) } });
    await h.click("Private demo");
    if (retire === "selection") await h.click("Shared demo");
    if (retire === "deletion" || retire === "recreation") { await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 0, deleted: true }); await settle(); }
    if (retire === "recreation") await h.click("Private demo");
    if (retire === "disposal") await h.cleanup();
    if (failed) initial.reject({ code: "obsolete" }); else initial.resolve(history); await settle();
    expect(h.root.textContent).not.toContain("obsolete"); expect(heading(h.root)).not.toContain("Revision 4 · ");
    if (retire === "recreation") expect(heading(h.root)).toContain("Revision 6 · ");
    if (retire === "disposal") expect(h.root.childElementCount).toBe(0);
  });
}

it("does not let paging admitted during a current-head read retire that read", async () => {
  const current = deferred(); const page = deferred(); let head = 4; let reads = 0;
  const h = await setup({
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
    "draft.history": (p) => (p as { before?: string }).before ? page.promise : ++reads === 1 ? { ...history, nextBefore: "cursor" } : current.promise,
    "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
  });
  await h.click("Private demo"); head = 6;
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
  await h.click("Show older revisions"); current.resolve(headHistory(6)); await settle();
  page.resolve({ ...history, revisions: [{ ...history.revisions[1]!, revision: 2 }] }); await settle();
  expect(heading(h.root)).toContain("Revision 6 · "); expect(revisionLabels(h.root)).not.toContain("Revision 2");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head6/");
  expect(control(h.root, "Share this revision").disabled).toBe(false); await h.click("Share this revision");
  expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: 6 });
});

it("keeps valid head history when its independent pending-publication query fails", async () => {
  const pending = deferred(); let head = 4; let reads = 0;
  const h = await setup({
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
    "draft.history": () => headHistory(head),
    "snapshot.publication.pending": () => ++reads === 2 ? pending.promise : { publication: null },
    "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
  });
  await h.click("Private demo"); head = 5;
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
  pending.reject({ code: "storage" }); await settle();
  expect(heading(h.root)).toContain("Revision 5 · ");
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head5/");
  expect(h.root.textContent).toContain("storage"); expect(control(h.root, "Share this revision").disabled).toBe(true);
  await h.click("Refresh"); expect(control(h.root, "Share this revision").disabled).toBe(false);
  await h.click("Share this revision"); expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: 5 });
});

it("retains the highest established head across later lower notifications and replies", async () => {
  let head = 4; let reads = 0;
  const h = await setup({
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
    "draft.history": () => ++reads === 1 ? history : reads === 2 ? headHistory(7) : headHistory(6),
    "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
  });
  await h.click("Private demo");
  // History can observe a later commit than the notification; its open completes afterwards.
  head = 6; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
  expect(heading(h.root)).toContain("Revision 7 · ");
  expect(control(h.root, "Share this revision").disabled).toBe(true); // viewer6 must not Share7 yet
  head = 7; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head7/");
  expect(heading(h.root)).toContain("Revision 7 · ");
  await h.click("Share this revision"); expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: 7 });
});

// Restore is offered only for an earlier, pinned revision.
for (const newer of [false, true]) {
  it(`accepts post-restore current reads without unpinning history (newer=${newer})`, async () => {
    const restored = deferred(); const current = deferred(); let head = 4; let reads = 0;
    const h = await setup({
      "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
      "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
      "draft.history": () => ++reads === 1 ? history : reads === 2 ? restored.promise : current.promise,
      "draft.restore": () => ({ revision: 5 }),
      "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
      "draft.delete": () => ({ deleted: true }),
    });
    await h.click("Private demo"); await h.click("View revision 3");
    await h.click("Restore as latest revision (keeps history)");
    expect(h.calls("draft.restore")[0]).toMatchObject({ expectedRevision: 4, sourceRevision: 3 });
    if (newer) { head = 6; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle(); }
    restored.resolve(headHistory(5)); await settle();
    if (!newer) { head = 5; await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle(); }
    current.resolve(headHistory(head)); await settle();
    expect(heading(h.root)).toContain("Revision 3 · ");
    expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/old/");
    expect(control(h.root, "Share this revision").disabled).toBe(false); await h.click("Share this revision");
    expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: 3 });
    await h.click("Restore as latest revision (keeps history)");
    expect(h.calls("draft.restore")[1]).toMatchObject({ expectedRevision: head, sourceRevision: 3 });
    await h.click("Delete Draft and its history…"); await h.click("Delete");
    expect(h.calls("draft.delete")[0]).toMatchObject({ expectedRevision: head });
    expect(h.root.querySelector("iframe")).toBeNull();
  });
}

it("reopens current content when history observes a newer commit than the in-flight viewer", async () => {
  const oldView = deferred(); const currentHistory = deferred(); let opens = 0; let reads = 0;
  const h = await setup({
    "exhibit.open": () => ++opens === 1 ? { revision: 4, url: "teamarness-content://localhost/head4/index.html" } : opens === 2 ? oldView.promise : { revision: 6, url: "teamarness-content://localhost/head6/index.html" },
    "draft.history": () => ++reads === 1 ? history : currentHistory.promise,
    "snapshot.publish": (p) => ({ operationId: (p as { operationId: string }).operationId, state: "complete" }),
  });
  await h.click("Private demo"); await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: 5, deleted: false }); await settle();
  currentHistory.resolve(headHistory(6)); await settle();
  oldView.resolve({ revision: 5, url: "teamarness-content://localhost/head5/index.html" }); await settle();
  expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head6/");
  expect(heading(h.root)).toContain("Revision 6 · "); expect(control(h.root, "Share this revision").disabled).toBe(false);
  await h.click("Share this revision"); expect(h.calls("snapshot.publish")[0]).toMatchObject({ revision: 6 });
});

it("does not retire a valid pending-publication observation when an unrelated history page fails", async () => {
  const pending = deferred(); let head = 4; let pendingReads = 0; let pages = 0;
  const h = await setup({
    "exhibit.list": () => ({ exhibits: [{ id: "demo", title: "Private demo", revision: head, kind: "draft", updatedAt: "now" }] }),
    "exhibit.open": () => ({ revision: head, url: `teamarness-content://localhost/head${head}/index.html` }),
    "draft.history": (p) => {
      if ((p as { before?: string }).before) { if (++pages === 1) throw { code: "history_changed" }; return history; }
      return { ...headHistory(head), nextBefore: "cursor" };
    },
    "snapshot.publication.pending": () => ++pendingReads === 1 ? { publication: null } : pending.promise,
  });
  await h.click("Private demo"); head = 5;
  await h.fake.emit("exhibits.changed", { exhibitId: "demo", revision: head, deleted: false }); await settle();
  await h.click("Show older revisions");
  pending.resolve({ publication: { operationId: "b".repeat(32), state: "admitted" } }); await settle();
  expect(h.root.textContent).toContain("Sharing… This continues"); expect(h.root.textContent).toContain("history_changed");
  await h.click("Retry", DETAILS);
  expect(control(h.root, "Share this revision").disabled).toBe(true);
  expect(control(h.root, "Delete Draft and its history…").disabled).toBe(true);
  expect(h.root.textContent).toContain("Sharing… This continues");
});

it("lists each Exhibit once, marks own shared revisions, names authors and never shows keys", async () => {
  const own = { ...snapshot, snapshotId: "5".repeat(64), rootId: "5".repeat(64), exhibitId: "demo", title: "Private demo", authorName: "Dana", defaultVisible: false };
  const other = { ...snapshot, snapshotId: "6".repeat(64), rootId: "5".repeat(64), exhibitId: "demo", title: "Private demo (Priya)", authorName: "Priya" };
  const shared: HistoryPage = { ...history, revisions: [
    { ...history.revisions[0]!, updatedBy: { kind: "agent", identity: "a".repeat(64), name: "Archie" } },
    { ...history.revisions[1]!, updatedBy: { kind: "person", identity: "d".repeat(64), name: "Dana" }, shared: "shared", snapshotId: own.snapshotId },
  ] };
  const h = await setup({ "draft.history": () => shared }, [own, other]);
  expect([...h.root.querySelectorAll(".exhibits-item-title")].map((e) => e.textContent)).toEqual(["Private demo"]);
  await h.click("Private demo");
  // Revision 3 is the own Snapshot, listed once and marked shared; Priya's continuation follows.
  const rows = [...h.root.querySelectorAll(".exhibits-revision")];
  expect(rows.map((r) => r.querySelector(".exhibits-revision-label")?.textContent)).toEqual(["Revision 4", "Revision 3", "Shared by Priya"]);
  expect(rows[1]!.querySelector(".exhibits-status--shared")).not.toBeNull();
  expect(rows.map((r) => r.querySelector(".exhibits-tag")?.textContent ?? "")).toEqual(["Latest", "", ""]);
  expect(heading(h.root)).toContain("Edited by Archie (Agent)");
  await h.click("View revision 3");
  expect(heading(h.root)).toContain("Edited by Dana");
  await h.click("Open the shared copy");
  expect(h.calls("snapshot.open")).toEqual([{ snapshotId: own.snapshotId }]);
  expect(heading(h.root)).toContain("Shared by Dana");
  expect(h.root.querySelector('.exhibits-revision[aria-current="true"] .exhibits-revision-label')?.textContent).toBe("Revision 3");
  for (const hidden of ["a".repeat(64), "d".repeat(64), snapshot.author, own.snapshotId, history.incarnation]) expect(h.root.textContent).not.toContain(hidden);
});

it("marks a revision shared once its publication commits, without moving the selection", async () => {
  let committed = false;
  const operationId = "e".repeat(32);
  const h = await setup({
    "draft.history": () => committed ? { ...history, revisions: [{ ...history.revisions[0]!, shared: "shared", snapshotId: snapshot.snapshotId }, history.revisions[1]!] } : history,
    "snapshot.publish": () => ({ operationId, state: "captured" }),
    "snapshot.publication.status": () => { committed = true; return { operationId, state: "complete" }; },
  });
  await h.click("Private demo"); await h.click("Share this revision");
  expect(heading(h.root)).toContain("Sharing…");
  await h.click("Check again");
  expect(heading(h.root)).toContain("Shared. It reaches teammates as they sync.");
  expect(h.root.querySelector(".exhibits-revision .exhibits-status--shared")).not.toBeNull();
  expect(control(h.root, "Share this revision").disabled).toBe(true);
  expect(heading(h.root)).toContain("Revision 4 · ");
});

it("closes the More actions menu on a click elsewhere or Escape", async () => {
  const h = await setup();
  await h.click("Private demo");
  const more = () => h.root.querySelector<HTMLButtonElement>('[aria-label="More actions"]')!;
  more().click(); await settle();
  expect(h.root.querySelector(".exhibits-menu")).not.toBeNull();
  // A click inside the menu area does not close it.
  h.root.querySelector(".exhibits-menu")!.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true })); await settle();
  expect(h.root.querySelector(".exhibits-menu")).not.toBeNull();
  h.root.querySelector(".exhibits-sidebar")!.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true })); await settle();
  expect(h.root.querySelector(".exhibits-menu")).toBeNull();
  more().click(); await settle();
  more().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true })); await settle();
  expect(h.root.querySelector(".exhibits-menu")).toBeNull();
  more().click(); await settle();
  window.dispatchEvent(new Event("blur")); await settle();
  expect(h.root.querySelector(".exhibits-menu")).toBeNull();
});

it("delivers the click that closes the More actions menu to the control under the pointer", async () => {
  const h = await setup();
  await h.click("Private demo");
  h.root.querySelector<HTMLButtonElement>('[aria-label="More actions"]')!.click(); await settle();
  const row = find(h.root, "View revision 3")!;
  // A real click is pointerdown, then click on the same element, which must still be in place.
  row.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
  expect(h.root.contains(row)).toBe(true);
  expect(h.root.querySelector(".exhibits-menu")).toBeNull();
  expect(h.root.querySelector('[aria-label="More actions"]')?.getAttribute("aria-expanded")).toBe("false");
  row.click(); await settle();
  expect(h.calls("draft.revision.open")).toEqual([{ exhibitId: "demo", incarnation: history.incarnation, revision: 3 }]);
});

it("restores the expanded Exhibits and the pinned selection after a remount, and saves changes", async () => {
  const h = await setup({
    "view.state": (p) => (p as { set?: PackageValue }).set ?? { expanded: ["demo", "shared-demo"], selection: { kind: "draft", exhibitId: "demo", revision: 3 } },
  });
  expect([...h.root.querySelectorAll(".exhibits-group.is-open .exhibits-item-title")].map((e) => e.textContent)).toEqual(["Private demo", "Shared demo"]);
  expect(h.calls("draft.revision.open")).toEqual([{ exhibitId: "demo", incarnation: history.incarnation, revision: 3 }]);
  expect(h.root.querySelector('.exhibits-revision[aria-current="true"] .exhibits-revision-label')?.textContent).toBe("Revision 3");
  await h.click("Shared demo");
  const saved = h.calls("view.state").filter((c) => (c as { set?: unknown }).set).at(-1) as { set: { expanded: string[]; selection: unknown } };
  expect(saved.set).toEqual({ expanded: ["demo", "shared-demo"], layout: { exhibits: { width: 296, collapsed: false } },
    selection: { kind: "snapshot", snapshotId: snapshot.snapshotId } });
});

const panel = (root: ShadowRoot) => root.querySelector<HTMLElement>('.teamarness-panel-side[data-panel-id="exhibits"]')!;
const savedStates = (h: { calls: (name: string) => unknown[] }) =>
  h.calls("view.state").filter((c) => (c as { set?: unknown }).set).map((c) => (c as { set: Record<string, unknown> }).set);

it("keeps the Exhibits panel layout across a remount and saves it with the list and selection", async () => {
  let stored: PackageValue = { expanded: [] };
  const remembered = { "view.state": (p: PackageValue) => { const set = (p as { set?: PackageValue }).set; if (set) stored = set; return stored; } };
  const first = await setup(remembered);
  expect(panel(first.root).dataset.collapsed).toBe("false");
  const handle = first.root.querySelector<HTMLElement>('.teamarness-panel-handle[data-panel-id="exhibits"]')!;
  handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); await settle();
  first.root.querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!.click(); await settle();
  await first.click("Expand Exhibits"); await first.click("Private demo");
  first.root.querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!.click(); await settle();
  expect(savedStates(first).at(-1)).toEqual({ expanded: ["demo"], layout: { exhibits: { width: 312, collapsed: true } },
    selection: { kind: "draft", exhibitId: "demo" } });
  await first.cleanup(); cleanups.splice(cleanups.indexOf(first.cleanup), 1);

  const second = await setup(remembered);
  expect(panel(second.root).dataset.collapsed).toBe("true");
  expect(panel(second.root).style.getPropertyValue("--teamarness-panel-width")).toBe("312px");
  expect(second.calls("exhibit.open")).toEqual([{ exhibitId: "demo" }]);
});

it("restores the remembered layout but not the selection when the mount opens a link", async () => {
  const link = linking(snapshotTarget());
  const h = await setup({ "view.state": (p) => (p as { set?: PackageValue }).set
    ?? { expanded: ["demo"], layout: { exhibits: { width: 240, collapsed: true } }, selection: { kind: "draft", exhibitId: "demo" } } }, [snapshot], link.links);
  expect(panel(h.root).dataset.collapsed).toBe("true");
  expect(panel(h.root).style.getPropertyValue("--teamarness-panel-width")).toBe("240px");
  expect(h.calls("exhibit.open")).toEqual([]);
  expect(h.calls("draft.history")).toEqual([]);
});

it("keeps a layout change made before the remembered layout arrives", async () => {
  const saved = deferred();
  const fake = createFakePackageClient({ contract: uiContract, requests: {
    "exhibit.list": () => ({ exhibits: [] }), "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots: [], highWater: HIGH_WATER, showArchived: false }),
    "view.state": (p) => (p as { set?: PackageValue }).set ?? saved.promise,
  }, subscriptions: { "exhibits.changed": () => undefined, "snapshots.changed": () => undefined } });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const mounting = mount(createTestMountContext({ client: fake.client, root }));
  await settle();
  root.querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!.click(); await settle();
  saved.resolve({ expanded: [], layout: { exhibits: { width: 400, collapsed: false } } });
  cleanups.push(await mounting); await settle();
  expect(panel(root).dataset.collapsed).toBe("true");
});

it("skips a saved selection that no longer exists", async () => {
  const h = await setup({ "view.state": (p) => (p as { set?: PackageValue }).set ?? { expanded: [], selection: { kind: "draft", exhibitId: "gone" } } });
  expect(h.calls("draft.history")).toEqual([]);
  expect(h.root.querySelector(".exhibits-placeholder")?.textContent).toBe("Select an Exhibit to view it.");
});

it("interleaves local and shared revisions newest first by edit time", async () => {
  const timed: HistoryPage = { ...history, revisions: [
    { ...history.revisions[0]!, updatedAt: "2026-11-28T03:00:00Z" },
    { ...history.revisions[1]!, updatedAt: "2026-11-28T01:00:00Z" },
  ] };
  const shared = [
    { ...snapshot, exhibitId: "demo", authorName: "Bob", editedAt: "2026-11-28T02:00:00Z" },
    { ...snapshot, snapshotId: "2".repeat(64), exhibitId: "demo", authorName: "Carol" },
  ];
  const h = await setup({ "draft.history": () => timed }, shared);
  await h.click("Private demo");
  // A Snapshot without a recorded time (shared before times were kept) is listed last.
  expect(revisionLabels(h.root)).toEqual(["Revision 4", "Shared by Bob", "Revision 3", "Shared by Carol"]);
});

it("restores with the latest icon, offers no separate jump, and deletes only an earlier revision", async () => {
  const h = await setup({ "draft.revision.delete": () => ({ deleted: true }) });
  await h.click("Private demo");
  const deleteRevision = control(h.root, "Delete this revision…");
  expect(deleteRevision.disabled).toBe(true);
  expect(deleteRevision.title).toContain("latest revision can't be deleted");
  await h.click("View revision 3");
  expect(find(h.root, "Jump to latest revision")).toBeUndefined();
  expect(control(h.root, "Restore as latest revision (keeps history)").disabled).toBe(false);
  await h.click("Delete this revision…");
  expect(heading(h.root)).toContain("Delete revision 3?");
  await h.click("Delete");
  expect(h.calls("draft.revision.delete")).toEqual([{ exhibitId: "demo", incarnation: history.incarnation, revision: 3, expectedRevision: 4, operationId: expect.stringMatching(/^[a-f0-9]{32}$/) }]);
  expect(heading(h.root)).toContain("Revision 3 deleted.");
  expect(heading(h.root)).toContain("Revision 4");
});

function linking(initialTarget: LinkTarget | null = null) {
  let handler: ((target: LinkTarget, signal: AbortSignal) => void | Promise<void>) | undefined;
  const reports: Array<CurrentResource | null> = [];
  const links: PackageLinks = {
    initialTarget, onNavigate: (value) => { handler = value; return () => { handler = undefined; }; },
    setCurrentResource: (value) => reports.push(value), follow: () => undefined, copyLink: async () => ({ ok: true }),
  };
  return { links, reports, navigate: async (target: LinkTarget, signal = new AbortController().signal) => {
    expect(handler).toBeDefined(); await handler!(target, signal); await settle();
  } };
}
const snapshotTarget = (id = snapshot.snapshotId): LinkTarget => ({ segments: ["snapshots", id] });

it("opens only the exact archived linked Snapshot outside the list without restoring remembered Drafts or changing filters", async () => {
  const link = linking(snapshotTarget());
  const h = await setup({ "view.state": () => ({ expanded: [], selection: { kind: "draft", exhibitId: "demo" } }),
    "snapshot.read": () => manifest({ ...snapshot, archived: true, defaultVisible: false }),
  }, [], link.links);
  // Only the layout is read back: the remembered Draft is neither opened nor written over.
  expect(h.calls("view.state")).toEqual([{}]);
  expect(h.calls("draft.history")).toEqual([]);
  await link.navigate(snapshotTarget());
  expect(h.calls("snapshot.read")).toEqual([{ snapshotId: snapshot.snapshotId }]);
  expect(h.calls("snapshot.open")).toEqual([{ snapshotId: snapshot.snapshotId }]);
  expect(link.reports.at(-1)).toEqual({ target: snapshotTarget(), label: "Shared demo" });
  expect(h.calls("exhibit.open")).toEqual([]);
  expect(heading(h.root)).toContain("Archived");
  expect(h.calls("snapshot.preferences")).toEqual([{}]);
  for (const operation of ["snapshot.publish", "snapshot.continue", "snapshot.archive", "snapshot.restore"]) expect(h.calls(operation)).toEqual([]);
});

it("clears copy on replacement and ignores stale manifest/open replies and an aborted navigation", async () => {
  const read = deferred(); const opened = deferred(); const link = linking();
  const second = "2".repeat(64);
  const h = await setup({ "snapshot.read": (p) => (p as {snapshotId: string}).snapshotId !== snapshot.snapshotId ? read.promise : manifest(snapshot),
    "snapshot.open": () => opened.promise }, [], link.links);
  await link.navigate(snapshotTarget());
  await link.navigate(snapshotTarget(second));
  expect(link.reports.at(-1)).toBeNull();
  opened.resolve({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [], url: "teamarness-content://localhost/stale/index.html" });
  const abort = new AbortController();
  await link.navigate({ segments: ["snapshots", "3".repeat(64)] }, abort.signal);
  abort.abort();
  read.resolve(manifest({ ...snapshot, snapshotId: second })); await settle();
  expect(h.root.querySelector("iframe")).toBeNull();
  expect(h.calls("snapshot.open")).toHaveLength(1);
  expect(link.reports.at(-1)).toBeNull();
});

it.each(["exhibits.not_found", "exhibits.content_pending", "exhibits.storage_failed"])("keeps manifest failure %s explicit without a default", async (code) => {
  const link = linking();
  const h = await setup({ "snapshot.read": () => { throw { code }; } }, [], link.links);
  await link.navigate(snapshotTarget());
  expect(heading(h.root)).toContain(code === "exhibits.not_found" ? "Snapshot not found" : code);
  expect(link.reports.at(-1)).toBeNull();
  expect(h.calls("snapshot.open")).toEqual([]);
  await h.fake.emit("snapshots.changed", {}); await settle();
  expect(link.reports.at(-1)).toBeNull();
  await link.navigate({ ...snapshotTarget(), fragment: "invalid" });
  expect(heading(h.root)).toContain("Unsupported Exhibits link");
});

it("reports removed exact Snapshots without restoring or opening their bytes", async () => {
  const link = linking(); const h = await setup({ "snapshot.read": () => manifest({ ...snapshot, locallyRemoved: true }) }, [], link.links);
  await link.navigate(snapshotTarget());
  expect(link.reports.at(-1)?.target).toEqual(snapshotTarget());
  expect(heading(h.root)).toContain("Removed from this device");
  expect(h.calls("snapshot.open")).toEqual([]); expect(h.calls("snapshot.restore")).toEqual([]);
});

it("copies only the confirmed displayed local revision, never an older publication for a new head", async () => {
  const link = linking();
  const shared = { ...history, revisions: history.revisions.map(r => ({ ...r, ...(r.revision === 3 ? {shared: "shared", snapshotId: snapshot.snapshotId} : {}) })) };
  const h = await setup({ "draft.history": () => shared }, [], link.links);
  await h.click("Private demo"); expect(link.reports.at(-1)).toBeNull();
  await h.click("View revision 3");
  expect(link.reports.at(-1)).toEqual({ target: snapshotTarget(), label: "Revision 3" });
  await h.click("View revision 4"); expect(link.reports.at(-1)).toBeNull();
});

it("keeps A current after newer shares and independent roots arrive, expanding only its visible row", async () => {
  const link = linking();
  const newer = { ...snapshot, snapshotId: "2".repeat(64), historicalNewest: true };
  const independent = { ...snapshot, snapshotId: "3".repeat(64), rootId: "3".repeat(64), conflict: true };
  let rows = [snapshot];
  const h = await setup({ "snapshot.list": () => ({ snapshots: rows, highWater: HIGH_WATER, showArchived: false }) }, [snapshot], link.links);
  await link.navigate(snapshotTarget());
  expect(h.root.querySelector('.exhibits-row[aria-expanded="true"]')).not.toBeNull();
  rows = [newer, independent]; await h.fake.emit("snapshots.changed", {}); await settle();
  expect(link.reports.at(-1)?.target).toEqual(snapshotTarget());
  expect(h.calls("snapshot.open")).toEqual([{ snapshotId: snapshot.snapshotId }]);
  expect(h.root.querySelector('.exhibits-revision[aria-current="true"]')).toBeNull();
});

it.each(["absent", "unavailable", "failed"] as const)("keeps known Snapshot identity with %s bytes, not a deletion or implicit restore", async (state) => {
  const link = linking();
  const reason = ({ absent: "none", unavailable: "no_peer", failed: "integrity" } as const)[state];
  const h = await setup({ "snapshot.open": () => ({ snapshotId: snapshot.snapshotId, ready: false, locallyRemoved: false,
    states: [{ state, reason, count: 1 }] }) }, [], link.links);
  await link.navigate(snapshotTarget());
  expect(link.reports.at(-1)?.target).toEqual(snapshotTarget());
  expect(heading(h.root)).toContain(state === "failed" ? "verified" : state === "unavailable" ? "online" : "Not on this device");
  expect(h.root.querySelector("iframe")).toBeNull(); expect(h.calls("snapshot.restore")).toEqual([]);
});

it.each(["pending", "uncertain", "no-id"])("does not copy a local revision with %s publication", async (kind) => {
  const link = linking();
  const h = await setup({
    "draft.history": () => ({ ...history, revisions: [{ ...history.revisions[0]!, shared: "shared", ...(kind === "no-id" ? {} : { snapshotId: snapshot.snapshotId }) }] }),
    "snapshot.publication.pending": () => {
      if (kind === "uncertain") throw { code: "outcome_unknown" };
      return { publication: kind === "pending" ? { operationId: "e".repeat(32), state: "admitted" } : null };
    },
  }, [], link.links);
  await h.click("Private demo"); expect(link.reports.at(-1)).toBeNull();
});

it("does not let delayed remembered Snapshot restoration replace a link, even when the link is missing", async () => {
  const saved = deferred(); const link = linking();
  const fake = createFakePackageClient({ contract: uiContract, requests: {
    "exhibit.list": () => ({ exhibits: [] }), "snapshot.preferences": () => ({ showArchived: false }),
    "snapshot.list": () => ({ snapshots: [], highWater: HIGH_WATER, showArchived: false }), "view.state": () => saved.promise,
    "snapshot.read": () => { throw { code: "exhibits.not_found" }; },
  }, subscriptions: { "exhibits.changed": () => undefined, "snapshots.changed": () => undefined } });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const mounting = mount(createTestMountContext({ client: fake.client, root, links: link.links }));
  await settle(); await link.navigate(snapshotTarget());
  saved.resolve({ expanded: [], selection: { kind: "snapshot", snapshotId: "2".repeat(64) } });
  cleanups.push(await mounting); await settle();
  expect(heading(root)).toContain("Snapshot not found");
  expect(fake.calls.filter(c => c.operation === "snapshot.read").map(c => c.payload)).toEqual([{ snapshotId: snapshot.snapshotId }]);
});

it("retires a linked content open when the Person selects a Draft", async () => {
  const opened = deferred(); const link = linking();
  const h = await setup({ "snapshot.open": () => opened.promise }, [], link.links);
  await link.navigate(snapshotTarget()); await h.click("Private demo");
  opened.resolve({ snapshotId: snapshot.snapshotId, ready: true, locallyRemoved: false, states: [], url: "teamarness-content://localhost/stale/index.html" });
  await settle(); expect(h.root.querySelector("iframe")?.getAttribute("src")).toContain("/head/");
  expect(link.reports.at(-1)).toBeNull();
});

it("accepts the Provider guide's literal full-ID Snapshot example through the adapter", async () => {
  const source = (await import("../../backend/src/guide.rs?raw")).default.split("#[cfg(test)]")[0]!;
  const href = source.match(/teamarness:\/\/dev\.teamarness\.exhibits\.team\/snapshots\/[0-9a-f]{64}/)?.[0];
  expect(href).toBeDefined();
  const { parseInternalLink } = await import("@teamarness/package-ui-sdk");
  const parsed = parseInternalLink(href!);
  const link = linking(); const h = await setup({}, [], link.links);
  expect(parsed).not.toBeNull();
  await link.navigate(parsed!);
  expect(h.calls("snapshot.read")).toEqual([{ snapshotId: "1".repeat(64) }]);
});

it("expands a visible confirmed local-history row for a linked Snapshot even outside the shared page", async () => {
  const link = linking();
  const h = await setup({ "draft.history": () => ({ ...history, revisions: [{ ...history.revisions[0]!, shared: "shared", snapshotId: snapshot.snapshotId }] }),
    "snapshot.read": () => manifest({ ...snapshot, exhibitId: "demo" }) }, [], link.links);
  await h.click("Private demo"); await h.click("Private demo");
  expect(h.root.querySelector('.exhibits-row[aria-expanded="true"]')).toBeNull();
  await link.navigate(snapshotTarget());
  expect(h.root.querySelector('.exhibits-revision[aria-current="true"]')?.textContent).toContain("Revision 4");
});
