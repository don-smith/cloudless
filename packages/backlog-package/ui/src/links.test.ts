// @vitest-environment happy-dom
import { typedPackageClient, type CurrentResource, type LinkTarget, type PackageLinks } from "@cloudless/package-ui-sdk";
import { createTestMountContext, createFakePackageClient, createPackageRequestError } from "@cloudless/package-ui-sdk/testing";
import uiContract from "../../ui-contract.json";
import { describe, expect, it, vi } from "vitest";
import type { BacklogContract, Ticket } from "./contract.generated";
import { BacklogController } from "./controller";
import { mount } from "./index";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";

const epicId = recordId(1);
const ticketId = recordId(2);
const otherId = recordId(3);
const target = { segments: ["tickets", ticketId] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
function setup() {
  const backend = createFakeBacklog({
    epics: [{ epicId, title: "Epic", archived: false, createdOrder: order(1) }],
    tickets: [{ ticketId, epicId, title: "Ticket", body: "[go](cloudless:bad)" },
      { ticketId: otherId, epicId, title: "Archived", archived: true }],
  });
  const controller = new BacklogController(typedPackageClient<BacklogContract>(backend.client), () => undefined);
  controller.applySnapshot(backend.snapshot());
  return { backend, controller };
}

describe("Backlog Ticket links", () => {
  // Verifies: TEAM.SYS.BACKLOG-R13 — a linked Ticket opens and the filters stay as they are
  it("opens full IDs, keeps the filters and copies current titles", async () => {
    const { backend, controller } = setup();
    expect(controller.currentResource).toBeNull();
    const filters = controller.state.filters;
    controller.navigate(target, new AbortController().signal);
    expect(controller.currentResource).toBeNull();
    await tick();
    expect(controller.currentResource).toEqual({ target, label: "Ticket" });
    expect(controller.state.filters).toBe(filters);
    controller.navigate({ segments: ["tickets", otherId] }, new AbortController().signal);
    await tick();
    expect(controller.state.detail?.ticket?.title).toBe("Archived");
    expect(controller.state.showArchived).toBe(false);
    controller.navigate(target, new AbortController().signal);
    await tick();
    backend.remoteChange(ticketId, { title: "Renamed", epicId: otherId });
    backend.epics.set(otherId, { epicId: otherId, title: "Moved", archived: false, createdOrder: order(3) });
    controller.applySnapshot(backend.snapshot());
    await tick();
    expect(controller.currentResource).toEqual({ target, label: "Renamed" });
    expect(controller.state.filters).toBe(filters);
    controller.selectTicket(null);
    expect(controller.currentResource).toBeNull();
  });

  // Verifies: TEAM.SYS.BACKLOG-R13 — whatever the filters, the linked Ticket opens
  it("opens a filtered-out Ticket without changing filters or selecting a different visible row", async () => {
    const { backend, controller } = setup();
    backend.epics.set(otherId, { epicId: otherId, title: "Other", archived: false, createdOrder: order(3) });
    controller.applySnapshot(backend.snapshot());
    controller.setFilter({ epicId: otherId, priority: "high", assignee: "unassigned", status: "done", text: "nothing" });
    controller.setView("list");
    const filters = controller.state.filters;
    controller.navigate(target, new AbortController().signal);
    await tick();
    expect(controller.state.detail?.ticket?.ticketId).toBe(ticketId);
    expect(controller.currentResource).toEqual({ target, label: "Ticket" });
    expect(controller.state.filters).toBe(filters);
    expect(controller.state.view).toBe("list");
    expect(controller.visibleTickets()).toEqual([]);
    expect(controller.state.selectedTicketId).toBe(ticketId);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08, TEAM.SYS.BACKLOG-R13 — a link opens in the current view only while the views are unlinked
  it("opens a link in the current view only while the views are unlinked", async () => {
    const { controller } = setup();
    controller.selectTicket(otherId);
    await tick();
    controller.toggleLinked();
    controller.setView("list");
    controller.navigate(target, new AbortController().signal);
    await tick();
    expect(controller.currentResource).toEqual({ target, label: "Ticket" });
    controller.setView("board");
    expect(controller.state.selectedTicketId).toBe(otherId);
    await tick();
    expect(controller.currentResource?.label).toBe("Archived");
    controller.setView("list");
    await tick();
    expect(controller.currentResource).toEqual({ target, label: "Ticket" });
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — leaving a view while its link still loads leaves nothing of the link behind
  it("fences a loading link when the view change also changes the Ticket", async () => {
    const reads: { id: string; resolve: (ticket: Ticket) => void }[] = [];
    const fake = createFakePackageClient({ contract: uiContract, requests: { "backlog.ticket.get": (payload) => new Promise<Ticket>((resolve) => {
      reads.push({ id: (payload as { ticketId: string }).ticketId, resolve });
    }) } });
    const { backend } = setup();
    const linked = await backend.client.request("backlog.ticket.get", { ticketId }) as unknown as Ticket;
    const own = { ...linked, ticketId: otherId, title: "Own" };
    const controller = new BacklogController(typedPackageClient<BacklogContract>(fake.client), () => undefined);
    controller.selectTicket(otherId);
    controller.toggleLinked();
    controller.setView("list");
    const abort = new AbortController();
    controller.navigate(target, abort.signal);
    controller.setView("board");
    // The link's signal no longer matters to what the Board shows.
    abort.abort();
    await tick();
    expect(reads.map((read) => read.id)).toEqual([otherId, ticketId, otherId]);
    reads[2]!.resolve(own);
    reads[1]!.resolve(linked);
    await tick();
    expect(controller.state.detail?.ticket?.title).toBe("Own");
    expect(controller.currentResource?.label).toBe("Own");
  });

  // Verifies: TEAM.SYS.BACKLOG-R13 — an initial link shows in the restored view; the other views restore their own Tickets
  it.each([
    { when: "before", initial: true }, { when: "after", initial: true }, { when: "before", initial: false },
  ])("opens a link $when restore in the restored view only (initial: $initial)", async ({ when, initial }) => {
    const { controller } = setup();
    const third = recordId(4);
    const open = () => controller.navigate(target, new AbortController().signal);
    if (when === "before") open();
    controller.restore({
      view: "list", lanes: "none", selectedTicketId: third, viewSelections: { board: otherId, ticket: third, list: third },
      filters: { epicId: null, priority: null, assignee: null, status: null, text: "" }, showArchived: false, drafts: {},
    }, !initial);
    // The restored view waits for the link, and does not show its own Ticket first.
    expect(controller.state.selectedTicketId).toBe(when === "after" ? null : ticketId);
    if (when === "after") open();
    await tick();
    expect(controller.state.view).toBe("list");
    expect(controller.currentResource).toEqual({ target, label: "Ticket" });
    expect(controller.rememberedState().state.viewSelections).toEqual({ board: otherId, ticket: third, list: ticketId });
  });

  it("stashes edits, keeps missing selection through refresh, and retries an unchanged target", async () => {
    const { backend, controller } = setup();
    controller.navigate(target, new AbortController().signal);
    await tick();
    controller.editDraft({ body: "unsaved" });
    const missing = { segments: ["tickets", recordId(99)] };
    controller.navigate(missing, new AbortController().signal);
    await tick();
    expect(controller.state.error).toBe("Ticket not found.");
    expect(controller.currentResource).toBeNull();
    controller.applySnapshot(backend.snapshot());
    expect(controller.state.selectedTicketId).toBe(recordId(99));
    controller.navigate(target, new AbortController().signal);
    await tick();
    expect(controller.state.detail?.edit?.draft.body).toBe("unsaved");
    controller.navigate(missing, new AbortController().signal);
    await tick();
    backend.tickets.set(recordId(99), { ...backend.tickets.get(ticketId)!, ticketId: recordId(99), title: "Now present" });
    controller.navigate(missing, new AbortController().signal);
    await tick();
    expect(controller.currentResource?.label).toBe("Now present");
  });

  it("replaces a missing presentation when later metadata makes that exact Ticket available", async () => {
    const { backend, controller } = setup();
    const missing = recordId(99);
    controller.navigate({ segments: ["tickets", missing] }, new AbortController().signal);
    await tick();
    expect(controller.state.error).toBe("Ticket not found.");
    backend.tickets.set(missing, { ...backend.tickets.get(ticketId)!, ticketId: missing, title: "Arrived" });
    controller.applySnapshot(backend.snapshot());
    await tick();
    expect(controller.currentResource?.label).toBe("Arrived");
    expect(controller.state.error).toBeNull();
  });

  it.each([
    { segments: ["tickets", "ABCD"] }, { segments: ["tickets", ticketId], fragment: "no" },
    { segments: ["epics", epicId] }, { segments: ["tickets", ticketId, "extra"] },
  ])("rejects unsupported targets locally: %j", (invalid) => {
    const { backend, controller } = setup();
    controller.navigate(invalid, new AbortController().signal);
    expect(backend.reads()).toEqual([]);
    expect(controller.currentResource).toBeNull();
    expect(controller.state.error).toBe("Unsupported Backlog link.");
  });

  it("fences aborted and out-of-order reads, including local navigation", async () => {
    const reads: { id: string; resolve: (ticket: Ticket) => void }[] = [];
    const fake = createFakePackageClient({ contract: uiContract, requests: { "backlog.ticket.get": (payload) => new Promise<Ticket>((resolve) => {
      reads.push({ id: (payload as { ticketId: string }).ticketId, resolve });
    }) } });
    const controller = new BacklogController(typedPackageClient<BacklogContract>(fake.client), () => undefined);
    const abort = new AbortController();
    controller.navigate(target, abort.signal);
    await tick();
    abort.abort();
    controller.selectTicket(otherId);
    await tick();
    const { backend } = setup();
    const first = await backend.client.request("backlog.ticket.get", { ticketId }) as unknown as Ticket;
    reads[1]!.resolve({ ...first, ticketId: otherId, title: "Second" });
    await tick();
    reads[0]!.resolve(first);
    await tick();
    expect(controller.currentResource?.label).toBe("Second");
    const cancelled = new AbortController();
    controller.navigate(target, cancelled.signal);
    await tick();
    cancelled.abort();
    reads[2]!.resolve(first);
    await tick();
    expect(controller.currentResource).toBeNull();
    controller.selectTicket(ticketId);
    await tick();
    expect(reads).toHaveLength(4);
    reads[3]!.resolve(first);
    await tick();
    expect(controller.currentResource?.label).toBe("Ticket");
    controller.dispose();
  });

  it("does not describe operational failure as a missing Ticket", async () => {
    const fake = createFakePackageClient({ contract: uiContract, requests: { "backlog.ticket.get": () => {
      throw createPackageRequestError({ packageError: { code: "backlog.unavailable", details: {} } });
    } } });
    const controller = new BacklogController(typedPackageClient<BacklogContract>(fake.client), () => undefined);
    controller.navigate(target, new AbortController().signal);
    await tick();
    expect(controller.state.error).toBe("The Backlog is unavailable right now. Try again.");
    expect(controller.currentResource).toBeNull();
  });

  it("mount registers the sole opener, suppresses remembered selection, reports and cleans up links", async () => {
    const { backend } = setup();
    await backend.client.request("backlog.draft.put", { state: {
      view: "list", lanes: "none", selectedTicketId: otherId,
      filters: { epicId: null, priority: null, assignee: null, status: null, text: "" }, showArchived: false, drafts: {},
    } });
    let handler: ((target: LinkTarget, signal: AbortSignal) => void | Promise<void>) | undefined;
    const resources: (CurrentResource | null)[] = [];
    const follow = vi.fn();
    const unregister = vi.fn();
    const links: PackageLinks = { initialTarget: target, onNavigate: (registered) => { handler = registered; return unregister; },
      setCurrentResource: (resource) => resources.push(resource), follow, copyLink: async () => ({ ok: true }) };
    const root = document.createElement("div").attachShadow({ mode: "open" });
    const unmount = await mount(createTestMountContext({ root, client: backend.client, links }));
    await backend.publish();
    expect(backend.reads()).toEqual([]);
    expect(handler).toBeDefined();
    await handler!(target, new AbortController().signal);
    await tick();
    expect(resources.at(-1)).toEqual({ target, label: "Ticket" });
    expect(follow).not.toHaveBeenCalled();
    const anchor = root.querySelector<HTMLAnchorElement>(".ticket-body a")!;
    const click = new MouseEvent("click", { cancelable: true });
    anchor.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(follow).toHaveBeenCalledExactlyOnceWith("cloudless:bad");
    await handler!({ segments: ["tickets", recordId(99)] }, new AbortController().signal);
    expect(resources.at(-1)).toBeNull();
    await tick();
    expect(root.querySelector(".ticket-detail-placeholder")?.textContent).toBe("Ticket not found.");
    await backend.publish();
    expect(root.querySelector(".ticket-detail-placeholder")?.textContent).toBe("Ticket not found.");
    await handler!({ segments: ["epics", epicId] }, new AbortController().signal);
    expect(root.querySelector(".ticket-detail-placeholder")?.textContent).toBe("Unsupported Backlog link.");
    await unmount();
    expect(unregister).toHaveBeenCalledOnce();
    expect(resources.at(-1)).toBeNull();
    anchor.dispatchEvent(new MouseEvent("click"));
    expect(follow).toHaveBeenCalledTimes(1);
  });
});

it("opens the Provider guide's literal Ticket example using a full existing Port ID", async () => {
  const source = (await import("../../backend/src/guide.rs?raw")).default.split("#[cfg(test)]")[0]!;
  const href = source.match(/cloudless:\/\/team\.cloudless\.backlog\.team\/tickets\/[0-9a-f]{64}/)?.[0];
  expect(href).toBeDefined();
  const { parseInternalLink } = await import("@cloudless/package-ui-sdk");
  const { controller } = setup(); controller.navigate(parseInternalLink(href!)!, new AbortController().signal);
  await tick(); expect(controller.currentResource?.target).toEqual(target);
});
