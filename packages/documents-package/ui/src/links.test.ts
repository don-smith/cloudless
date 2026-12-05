import { createFakePackageClient } from "@teamarness/package-ui-sdk/testing";
import uiContract from "../../ui-contract.json";
import { describe, expect, it } from "vitest";
import { DocumentsController } from "./controller";

const id = "a".repeat(64);
const other = "b".repeat(64);
const collectionId = "c".repeat(64);
const snapshot = { availability: "current" as const, collections: [{ id: collectionId, name: "Plans", archived: false }],
  documents: [{ id, collectionId, title: "Plan", folder: "One/Two", archived: false }] };
const target = (documentId = id, fragment?: string) => ({ segments: ["documents", documentId], ...(fragment ? { fragment } : {}) });
function setup() {
  const opened: string[] = [];
  let placeReads = 0;
  const fake = createFakePackageClient({ contract: uiContract, requests: {
    "documents.snapshot": () => snapshot,
    "documents.place.get": () => {
      placeReads++;
      return { documentId: id, scrollTop: 123, layout: { comments: { width: 320, collapsed: true } } };
    },
    "documents.comments": () => ({ comments: [] }),
  }, subscriptions: { "documents.document.session": (payload) => { opened.push(String((payload as { documentId: string }).documentId)); } } });
  const controller = new DocumentsController(fake.client, () => undefined);
  return { controller, fake, opened, placeReads: () => placeReads };
}

describe("Document link navigation", () => {
  it("restores only the remembered layout for explicit initial targets", async () => {
    const { controller, opened, placeReads } = setup();
    await controller.initialize(true);
    // The place is read for its layout; its Document and scroll position are not restored.
    expect(placeReads()).toBe(1);
    expect(controller.rememberedLayout).toEqual({ comments: { width: 320, collapsed: true } });
    expect(opened).toEqual([]);
    expect(controller.state.openDocumentId).toBeNull();
    await controller.navigate(target(), new AbortController().signal);
    expect(controller.state.openDocumentId).toBe(id);
    expect(controller.takeRestoredScroll(id)).toBeUndefined();
    controller.dispose();
  });
  it("reuses an open session for heading and top jumps without waiting for body", async () => {
    const { controller, opened } = setup();
    controller.applySnapshot(snapshot);
    await controller.navigate(target(id, "heading"), new AbortController().signal);
    const session = controller.editorSession;
    expect(controller.takeLinkLocation(id)).toEqual({ fragment: "heading" });
    await controller.navigate(target(), new AbortController().signal);
    expect(controller.editorSession).toBe(session);
    expect(opened).toEqual([id]);
    expect(controller.takeLinkLocation(id)).toEqual({});
    controller.dispose();
  });
  it("keeps missing and unsupported selections explicit through snapshot refresh", async () => {
    const { controller, opened } = setup();
    controller.applySnapshot(snapshot);
    await controller.navigate(target(other), new AbortController().signal);
    controller.applySnapshot(snapshot);
    expect(controller.state.openDocumentId).toBe(other);
    expect(controller.state.linkError).toBe("Document not found");
    expect(opened).toEqual([]);
    await controller.navigate({ segments: ["documents", "short"] }, new AbortController().signal);
    expect(controller.state.linkError).toBe("Unsupported Document link");
    expect(controller.state.openDocumentId).toBeNull();
    controller.dispose();
  });
  it("cancels a deferred heading jump on abort or local navigation", async () => {
    const { controller } = setup();
    controller.applySnapshot(snapshot);
    const abort = new AbortController();
    await controller.navigate(target(id, "later"), abort.signal);
    abort.abort();
    expect(controller.takeLinkLocation(id)).toBeNull();
    await controller.navigate(target(id, "later"), new AbortController().signal);
    await controller.closeDocument();
    expect(controller.takeLinkLocation(id)).toBeNull();
    controller.dispose();
  });
  it("opens archived Documents without changing filters and retains identity on rename/move", async () => {
    const { controller } = setup();
    controller.applySnapshot({ ...snapshot, documents: [{ ...snapshot.documents[0]!, archived: true }] });
    await controller.navigate(target(), new AbortController().signal);
    expect(controller.state.showArchived).toBe(false);
    expect(controller.openDocument?.id).toBe(id);
    const session = controller.editorSession;
    controller.applySnapshot({ ...snapshot, documents: [{ ...snapshot.documents[0]!, title: "Renamed", folder: "Elsewhere" }] });
    expect(controller.editorSession).toBe(session);
    expect(controller.openDocument?.title).toBe("Renamed");
    controller.dispose();
  });
  it("a delayed remembered place cannot replace explicit navigation", async () => {
    let release!: (value: { documentId: string }) => void;
    const fake = createFakePackageClient({ contract: uiContract, requests: {
      "documents.snapshot": () => snapshot,
      "documents.place.get": () => new Promise((resolve) => { release = resolve; }),
      "documents.comments": () => ({ comments: [] }),
    }, subscriptions: { "documents.document.session": () => undefined } });
    const controller = new DocumentsController(fake.client, () => undefined);
    const initializing = controller.initialize();
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.applySnapshot(snapshot);
    await controller.navigate(target(other), new AbortController().signal);
    release({ documentId: id });
    await initializing;
    expect(controller.state.openDocumentId).toBe(other);
    expect(controller.state.linkError).toBe("Document not found");
    controller.dispose();
  });
  it("local same-Document selection cancels a pending link-open continuation", async () => {
    let release!: () => void;
    const fake = createFakePackageClient({ contract: uiContract, requests: { "documents.comments": () => ({ comments: [] }) },
      subscriptions: { "documents.document.session": () => new Promise<void>((resolve) => { release = resolve; }) } });
    const controller = new DocumentsController(fake.client, () => undefined);
    controller.applySnapshot(snapshot);
    const navigating = controller.navigate(target(id, "obsolete"), new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await controller.openDocumentById(id);
    release();
    await navigating;
    expect(controller.takeLinkLocation(id)).toBeNull();
    controller.dispose();
  });
  it("rapid A then B openings cannot commit A after B", async () => {
    const { controller } = setup();
    controller.applySnapshot({ ...snapshot, documents: [...snapshot.documents, { ...snapshot.documents[0]!, id: other }] });
    const first = controller.navigate(target(id, "old"), new AbortController().signal);
    const second = controller.navigate(target(other, "new"), new AbortController().signal);
    await Promise.all([first, second]);
    expect(controller.state.openDocumentId).toBe(other);
    expect(controller.takeLinkLocation(other)).toEqual({ fragment: "new" });
    expect(controller.takeLinkLocation(id)).toBeNull();
    controller.dispose();
  });

});

it("opens the Provider guide's literal Document and heading examples using a full existing Port ID", async () => {
  const source = (await import("../../backend/src/guide.rs?raw")).default.split("#[cfg(test)]")[0]!;
  const hrefs = [...source.matchAll(/teamarness:\/\/dev\.teamarness\.documents\.team\/documents\/[0-9a-f]{64}(?:#[a-z-]+)?/g)].map(m => m[0]);
  expect(hrefs).toHaveLength(2);
  const { parseInternalLink } = await import("@teamarness/package-ui-sdk");
  const { controller } = setup(); await controller.initialize(true);
  for (const href of hrefs) { await controller.navigate(parseInternalLink(href)!, new AbortController().signal); expect(controller.state.openDocumentId).toBe(id); }
  expect(controller.takeLinkLocation(id)).toEqual({ fragment: "release-notes" }); controller.dispose();
});
