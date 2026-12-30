// @vitest-environment happy-dom

import { createTestMountContext } from "@cloudless/package-ui-sdk/testing";
import { typedPackageClient, type LinkTarget } from "@cloudless/package-ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BacklogContract, Draft, RememberedState, Ticket } from "./contract.generated";
import { BacklogController } from "./controller";
import { mount } from "./index";
import { MAX_DRAFTS, REMEMBER_DELAY_MS, REMEMBERED_BUDGET, RememberedStateSync, boundState, draftOf, restoreEdit } from "./remembered";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";
import { backlogMounts, scrolledTickets, settle, tick } from "./test-support/mount-backlog";
import type { MountedBacklog } from "./test-support/mount-backlog";

const ALPHA = recordId(1);
const BETA = recordId(2);

function seed() {
  return {
    epics: [
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
      { epicId: BETA, title: "Beta", archived: false, createdOrder: order(2) },
    ],
    tickets: [
      { epicId: ALPHA, title: "Write the guide", body: "Old body", priority: "high" as const, status: "ready" as const },
      { epicId: ALPHA, title: "Fix the build", body: "Build body", priority: "high" as const, status: "ready" as const },
      { epicId: BETA, title: "Beta work", body: "", priority: "low" as const },
    ],
  };
}

const ALICE = "a".repeat(64);

const { mounting, mounted } = backlogMounts();

/** Held `backlog.draft.get` answers, released after each test so no mount waits forever. */
let releases: (() => void)[] = [];
/** Mounts a test made itself, unmounted after it. */
let unmounts: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const release of releases) release();
  releases = [];
  for (const unmount of unmounts) await unmount();
  unmounts = [];
});

function ticketId(backlog: FakeBacklog, title: string): string {
  return [...backlog.tickets.values()].find((ticket) => ticket.title === title)!.ticketId;
}

/** A remembered state with nothing chosen: the defaults. */
function emptyState(changes: Partial<RememberedState> = {}): RememberedState {
  return {
    view: "board", lanes: "none", filters: { epicId: null, priority: null, assignee: null, status: "not_done", text: "" },
    showArchived: false, drafts: {}, ...changes,
  };
}

const viewButton = (view: MountedBacklog, label: string) => view.all<HTMLButtonElement>(".backlog-view-button").find((b) => b.textContent === label)!;

describe("remembered state across a Package switch", () => {
  // Verifies: TEAM.SYS.BACKLOG-R07 — the new shape round-trips through a Package switch
  it("restores the view, filters, show-archived, selection, edit mode, draft text and the panel layout", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    viewButton(first, "List").click();
    first.choose("Priority filter", "High");
    first.choose("Status filter", "Ready");
    first.chooseEpic("Alpha");
    first.type(first.labelled<HTMLInputElement>("Find Tickets"), "guide");
    first.labelled("Show archived").click();
    await first.select("Write the guide");
    first.detailButton("Edit Ticket")!.click();
    first.type(first.area(), "Half-written body");
    first.q('.cloudless-panel-handle[data-panel-id="list"]')
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    // Unmounting before the debounce elapses still sends the state.
    await first.unmount();

    const id = ticketId(backlog, "Write the guide");
    const old = backlog.tickets.get(id)!;
    expect(backlog.remembered).toEqual({
      view: "list",
      lanes: "none",
      filters: { epicId: ALPHA, priority: "high", assignee: null, status: "ready", text: "guide" },
      showArchived: true,
      selectedTicketId: id,
      shownTickets: { list: id },
      layout: { list: { width: 356, collapsed: false } },
      drafts: { [id]: { body: "Half-written body", baseVersion: old.version } },
    });

    const second = await mounted(backlog);
    expect(viewButton(second, "List").getAttribute("aria-pressed")).toBe("true");
    expect(second.labelled("Priority filter").textContent).toBe("High");
    expect(second.labelled("Status filter").textContent).toBe("Ready");
    expect(second.labelled("Epic filter").textContent).toBe("Alpha");
    expect(second.labelled<HTMLInputElement>("Find Tickets").value).toBe("guide");
    expect(second.labelled("Hide archived").getAttribute("aria-pressed")).toBe("true");
    expect(second.panel("list").dataset.collapsed).toBe("false");
    expect(second.panel("list").style.getPropertyValue("--cloudless-panel-width")).toBe("356px");
    expect(second.current()).toContain("Write the guide");
    expect(second.q<HTMLInputElement>(".ticket-title-input").value).toBe("Write the guide");
    expect(second.area().value).toBe("Half-written body");
    expect(second.detailButton("Save")?.hidden).toBe(false);
    expect(second.q(".ticket-stale").hidden).toBe(true);
    // Save sends only the remembered change, against the version the draft started from.
    second.detailButton("Save")!.click();
    await settle();
    expect(backlog.tickets.get(id)!.body).toBe("Half-written body");
    expect(backlog.tickets.get(id)!.title).toBe("Write the guide");
  });

  it("restores view mode with a remembered selection and no draft", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    await first.select("Fix the build");
    await first.unmount();
    const second = await mounted(backlog);
    expect(second.current()).toContain("Fix the build");
    expect(second.area()).toBeNull();
    expect(second.q(".ticket-body").textContent).toContain("Build body");
  });

  it("shows the stale notice when the Ticket changed while the Person was away, keeping the draft", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    await first.select("Write the guide");
    first.detailButton("Edit Ticket")!.click();
    first.type(first.area(), "My body");
    await first.unmount();

    const id = ticketId(backlog, "Write the guide");
    backlog.remoteChange(id, { title: "Renamed elsewhere", status: "done" });
    const second = await mounted(backlog);
    expect(second.area().value).toBe("My body");
    expect(second.q(".ticket-stale").hidden).toBe(false);
    second.detailButton("Use latest")!.click();
    await settle();
    expect(second.q(".ticket-stale").hidden).toBe(true);
    expect(second.area().value).toBe("My body");
    second.detailButton("Save")!.click();
    await settle();
    // The other change stays; only the Person's body is written.
    expect(backlog.tickets.get(id)).toMatchObject({ title: "Renamed elsewhere", status: "done", body: "My body" });
  });

  it("keeps a draft per Ticket when the Person switches Tickets", async () => {
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    await view.select("Write the guide");
    view.detailButton("Edit Ticket")!.click();
    view.type(view.area(), "Guide draft");
    await view.select("Fix the build");
    expect(view.area()).toBeNull();
    await view.select("Write the guide");
    expect(view.area().value).toBe("Guide draft");
  });
});

describe("linking across a Package switch", () => {
  // Verifies: TEAM.SYS.BACKLOG-R07 — linking and each view's Ticket survive a Package switch
  it("restores unlinked views, each with its own Ticket", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    await first.select("Write the guide");
    first.labelled("Link views").click();
    viewButton(first, "List").click();
    await settle();
    await first.select("Beta work");
    await first.unmount();
    const guide = ticketId(backlog, "Write the guide");
    const beta = ticketId(backlog, "Beta work");
    expect(backlog.remembered).toMatchObject({
      view: "list", selectedTicketId: beta, viewSelections: { board: guide, ticket: guide, list: beta },
    });

    const second = await mounted(backlog);
    expect(second.labelled("Link views").getAttribute("aria-pressed")).toBe("false");
    expect(second.current()).toContain("Beta work");
    viewButton(second, "Board").click();
    await settle();
    expect(second.current()).toContain("Write the guide");
    second.labelled("Link views").click();
    await second.unmount();
    // Without the field, the views are linked.
    expect(backlog.remembered).not.toHaveProperty("viewSelections");
    const third = await mounted(backlog);
    expect(third.labelled("Link views").getAttribute("aria-pressed")).toBe("true");
    viewButton(third, "List").click();
    await settle();
    expect(third.current()).toContain("Write the guide");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — unlinked with nothing selected is still remembered as unlinked
  it("remembers unlinked views with no Ticket selected", () => {
    const backlog = createFakeBacklog(seed());
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.toggleLinked();
    expect(controller.rememberedState().state.viewSelections).toEqual({});
    const restored = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    restored.restore(controller.rememberedState().state);
    expect(restored.linked).toBe(false);
    expect(restored.state.selectedTicketId).toBeNull();
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — what a view last showed is saved when nothing else changed
  it("saves that the view showed its Ticket once the listing arrives, when nothing else changed", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    backlog.remembered = emptyState({ selectedTicketId: guide, shownTickets: {} });
    const view = mounting(backlog);
    await view.ready;
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(backlog.remembered.shownTickets).toEqual({});
    await backlog.publish();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(backlog.remembered.shownTickets).toEqual({ board: guide });
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a Ticket selected only in another view is remembered too
  it("saves a created Ticket selected in a view the Person has left", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const changed = vi.fn();
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined,
      { changed, clear: () => undefined, release: () => undefined });
    controller.applySnapshot(backlog.snapshot());
    controller.toggleLinked();
    await controller.createTicket(ALPHA, "New");
    controller.setView("list");
    await settle();
    changed.mockClear();
    controller.applySnapshot(backlog.snapshot());
    expect(controller.rememberedState().state.viewSelections).toEqual({ board: ticketId(backlog, "New") });
    expect(changed).toHaveBeenCalled();
    // A listing that changes no selection sends nothing.
    changed.mockClear();
    controller.applySnapshot(backlog.snapshot());
    expect(changed).not.toHaveBeenCalled();
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — an unsaved title and body survive view changes
  it.each(["linked", "unlinked"])("keeps an unsaved title and body through view changes while %s", async (how) => {
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    await view.select("Write the guide");
    if (how === "unlinked") {
      view.labelled("Link views").click();
      viewButton(view, "List").click();
      await settle();
      await view.select("Fix the build");
      viewButton(view, "Board").click();
      await settle();
    }
    view.detailButton("Edit Ticket")!.click();
    view.type(view.q<HTMLInputElement>(".ticket-title-input"), "Unsaved title");
    view.type(view.area(), "Unsaved body");
    for (const name of ["List", "Ticket", "Board"]) {
      viewButton(view, name).click();
      await settle();
      if (how === "unlinked" && name === "List") {
        expect(view.area()).toBeNull();
        continue;
      }
      expect(view.q<HTMLInputElement>(".ticket-title-input").value).toBe("Unsaved title");
      expect(view.area().value).toBe("Unsaved body");
    }
    viewButton(view, "List").click();
    await view.unmount();
    expect(backlog.remembered!.drafts[ticketId(backlog, "Write the guide")]).toMatchObject({ title: "Unsaved title", body: "Unsaved body" });
  });

  describe("changed before the remembered state loads", () => {
    function restoring() {
      const backlog = createFakeBacklog(seed());
      const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
      controller.applySnapshot(backlog.snapshot());
      const [guide, build, beta] = ["Write the guide", "Fix the build", "Beta work"].map((title) => ticketId(backlog, title)) as [string, string, string];
      const unlinked = emptyState({ selectedTicketId: guide, viewSelections: { board: guide, ticket: build, list: beta } });
      const linked = emptyState({ selectedTicketId: guide });
      const selections = () => controller.rememberedState().state.viewSelections;
      return { controller, guide, build, beta, unlinked, linked, selections };
    }

    // Verifies: TEAM.SYS.BACKLOG-R07 — a view changed before restore shows its own remembered Ticket
    it("shows the remembered Ticket of the view the Person chose", () => {
      const { controller, beta, unlinked } = restoring();
      controller.setView("list");
      controller.restore(unlinked);
      expect(controller.state).toMatchObject({ view: "list", selectedTicketId: beta, detail: { ticketId: beta } });
    });

    // Verifies: TEAM.SYS.BACKLOG-R07 — a Ticket chosen before restore wins in its view; the others restore
    it("keeps the Ticket chosen in one view and restores the others", () => {
      const { controller, build, beta, unlinked, selections } = restoring();
      controller.selectTicket(build);
      controller.restore({ ...unlinked, view: "list" });
      expect(controller.state).toMatchObject({ view: "list", selectedTicketId: beta });
      expect(selections()).toEqual({ board: build, ticket: build, list: beta });
    });

    // Verifies: TEAM.SYS.BACKLOG-R07 — linking changed before restore wins
    it("keeps the views linked or unlinked as the Person set them", () => {
      const unlinks = restoring();
      unlinks.controller.toggleLinked();
      unlinks.controller.restore(unlinks.linked);
      const { guide } = unlinks;
      expect(unlinks.selections()).toEqual({ board: guide, ticket: guide, list: guide });

      const links = restoring();
      links.controller.toggleLinked();
      links.controller.toggleLinked();
      links.controller.restore({ ...links.unlinked, view: "list" });
      expect(links.controller.linked).toBe(true);
      expect(links.controller.state.selectedTicketId).toBe(links.beta);
    });

    // Verifies: TEAM.SYS.BACKLOG-R07 — unlinking after a choice gives every view that Ticket, whatever was remembered
    it("keeps the chosen Ticket in every view when the Person then unlinked them", () => {
      const { controller, beta, unlinked, selections } = restoring();
      controller.selectTicket(beta);
      controller.toggleLinked();
      controller.restore(unlinked);
      expect(selections()).toEqual({ board: beta, ticket: beta, list: beta });
    });

    // Verifies: TEAM.SYS.BACKLOG-R07 — a Ticket chosen while linked still wins over a linked remembered one
    it("keeps a Ticket chosen before a linked state restores, in every view", () => {
      const { controller, build, linked } = restoring();
      controller.selectTicket(build);
      controller.setView("list");
      controller.restore(linked);
      expect(controller.linked).toBe(true);
      expect(controller.state).toMatchObject({ view: "list", selectedTicketId: build });
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — a link opened before restore is no arrival where it opened, and still arrives in the next view
    it("brings a linked Ticket into view only in a view it did not open in", () => {
      const link = (controller: BacklogController, id: string) => controller.navigate({ segments: ["tickets", id] }, new AbortController().signal);
      const stays = restoring();
      link(stays.controller, stays.build);
      stays.controller.restore(stays.linked, false);
      expect(stays.controller.state).toMatchObject({ view: "board", selectedTicketId: stays.build, arriving: false });

      const moves = restoring();
      link(moves.controller, moves.build);
      moves.controller.setView("list");
      moves.controller.restore({ ...moves.linked, shownTickets: { board: moves.guide, list: moves.build } }, false);
      expect(moves.controller.state).toMatchObject({ view: "list", selectedTicketId: moves.build, arriving: true });
      moves.controller.arrived();
      // The Board showed the link before restore, whatever it is remembered to have shown.
      moves.controller.setView("board");
      expect(moves.controller.state).toMatchObject({ selectedTicketId: moves.build, arriving: false });
    });
  });
});

describe("remembered state is sent debounced", () => {
  it("coalesces rapid typing into one put and flushes a pending put on unmount", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    await view.select("Write the guide");
    // Let the selection's own put go out first.
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    const puts = () => view.operations().filter((operation) => operation === "backlog.draft.put").length;
    const before = puts();
    view.detailButton("Edit Ticket")!.click();
    for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
      view.type(view.area(), text);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(puts()).toBe(before);
    await vi.advanceTimersByTimeAsync(300);
    expect(puts()).toBe(before + 1);
    expect(Object.values(backlog.remembered!.drafts)[0]?.body).toBe("Hello");

    view.type(view.area(), "Hello there");
    expect(puts()).toBe(before + 1);
    vi.useRealTimers();
    await view.unmount();
    expect(puts()).toBe(before + 2);
    expect(Object.values(backlog.remembered!.drafts)[0]?.body).toBe("Hello there");
  });
});

describe("changes the Person makes before the remembered state loads", () => {
  const puts = (backlog: FakeBacklog) => backlog.fake.calls.filter((call) => call.operation === "backlog.draft.put");

  function staleState(backlog: FakeBacklog): RememberedState {
    const guide = ticketId(backlog, "Write the guide");
    return {
      view: "board", lanes: "epic", selectedTicketId: guide,
      filters: { epicId: BETA, priority: "low", assignee: "unassigned", status: "ready", text: "" }, showArchived: true,
      layout: { list: { width: 300, collapsed: true }, "board-ticket": { width: 420, collapsed: false } },
      drafts: { [guide]: { baseVersion: backlog.tickets.get(guide)!.version, body: "Remembered body" } },
    };
  }

  // Verifies: TEAM.SYS.BACKLOG-R07 — a layout, view or filter changed before restore is kept
  it("keeps the Person's layout, view and filter, restores the rest, and sends one put after restore", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    backlog.remembered = staleState(backlog);
    releases.push(backlog.holdRemembered());
    const view = mounting(backlog);
    await tick();
    viewButton(view, "List").click();
    view.panel("list").querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    view.choose("Priority filter", "High");
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(puts(backlog)).toEqual([]);

    // The remembered state, now stale, arrives after the Person's changes.
    releases.shift()!();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.panel("list").dataset.collapsed).toBe("true");
    expect(view.panel("list").style.getPropertyValue("--cloudless-panel-width")).toBe("340px");
    expect(viewButton(view, "List").getAttribute("aria-pressed")).toBe("true");
    expect(view.labelled("Priority filter").textContent).toBe("High");
    expect(view.labelled("Status filter").textContent).toBe("Ready");
    expect(view.labelled("Assignee filter").textContent).toBe("Unassigned");
    expect(view.labelled("Epic filter").textContent).toBe("Beta");
    expect(view.labelled("Hide archived").getAttribute("aria-pressed")).toBe("true");
    expect(view.area().value).toBe("Remembered body");

    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(puts(backlog)).toHaveLength(1);
    expect(backlog.remembered).toEqual({
      // The Person's view, and the remembered lanes they did not change.
      view: "list", lanes: "epic", selectedTicketId: guide, shownTickets: { board: guide, list: guide },
      filters: { epicId: BETA, priority: "high", assignee: "unassigned", status: "ready", text: "" }, showArchived: true,
      // The Person's Panel wins; other views' remembered Panels are kept.
      layout: { list: { width: 340, collapsed: true }, "board-ticket": { width: 420, collapsed: false } },
      drafts: { [guide]: { baseVersion: backlog.tickets.get(guide)!.version, body: "Remembered body" } },
    });
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(puts(backlog)).toHaveLength(1);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a Panel changed before restore keeps the other views' remembered Panels
  it("keeps the remembered List width when the Person collapses the Board's Ticket Panel before restore", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    backlog.remembered = { ...staleState(backlog), view: "board", layout: { list: { width: 300, collapsed: false } } };
    releases.push(backlog.holdRemembered());
    const view = mounting(backlog);
    await tick();
    const ticketPanel = view.panel("board-ticket");
    ticketPanel.querySelector<HTMLButtonElement>(".cloudless-panel-strip")!.click();
    ticketPanel.querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    expect(ticketPanel.dataset.collapsed).toBe("true");

    releases.shift()!();
    await view.ready;
    await backlog.publish();
    await settle();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(backlog.remembered!.layout).toEqual({
      list: { width: 300, collapsed: false }, "board-ticket": { width: 440, collapsed: true },
    });
    viewButton(view, "List").click();
    await settle();
    expect(view.panel("list").style.getPropertyValue("--cloudless-panel-width")).toBe("300px");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the column the Ticket view opens by default is not the Person's change
  it("restores the Ticket view's open column when the Person opened the view before restore", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    backlog.remembered = emptyState({ selectedTicketId: guide, shownTickets: { board: guide, ticket: guide },
      layout: { "col-done": { width: 320, collapsed: false } } });
    releases.push(backlog.holdRemembered());
    const view = mounting(backlog);
    await tick();
    viewButton(view, "Ticket").click();
    expect(view.panel("col-ready").dataset.collapsed).toBe("false");
    const scrolled = scrolledTickets();
    releases.shift()!();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.panel("col-done").dataset.collapsed).toBe("false");
    expect(view.panel("col-ready").dataset.collapsed).toBe("true");
    expect(scrolled()).toEqual([]);
    vi.restoreAllMocks();
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a Board column collapsed before restore stays collapsed; remembered columns are restored
  it("keeps a Board column the Person collapsed before restore, and restores the other remembered columns", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    backlog.remembered = { ...staleState(backlog), lanes: "none", selectedTicketId: undefined,
      layout: { "board-col-ready": { width: 0, collapsed: true }, "board-col-done": { width: 0, collapsed: false } } };
    releases.push(backlog.holdRemembered());
    const view = mounting(backlog);
    await tick();
    view.labelled("Collapse Done").click();
    expect(view.labelled("Open Done").hidden).toBe(false);

    releases.shift()!();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.labelled("Open Done").hidden).toBe(false);
    expect(view.labelled("Open Ready").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(backlog.remembered!.layout).toMatchObject({
      "board-col-ready": { width: 0, collapsed: true }, "board-col-done": { width: 0, collapsed: true },
    });
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — every remembered part the Person changed before restore is kept
  it("keeps the view, the lanes and each filter the Person changed, and restores the others", () => {
    const backlog = createFakeBacklog(seed());
    const stale = staleState(backlog);
    const fresh = () => {
      const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
      controller.applySnapshot(backlog.snapshot());
      return controller;
    };
    const untouched = fresh();
    untouched.restore(stale);
    expect(untouched.state).toMatchObject({ view: "board", lanes: "epic", filters: stale.filters, showArchived: true, layout: stale.layout });

    const changed = fresh();
    changed.setView("list");
    changed.setLanes("priority");
    changed.setFilter({ assignee: ALICE, text: "guide" });
    changed.restore(stale);
    expect(changed.state).toMatchObject({
      view: "list", lanes: "priority", showArchived: true, layout: stale.layout,
      filters: { epicId: BETA, priority: "low", assignee: ALICE, status: "ready", text: "guide" },
    });

    // Clear changed nothing away from the defaults, so everything restores.
    const cleared = fresh();
    cleared.clearFilters();
    cleared.restore(stale);
    expect(cleared.state.filters).toEqual(stale.filters);
    expect(cleared.state.showArchived).toBe(true);

    // Show archived turned on and off again was still changed by the Person.
    const chosen = fresh();
    chosen.setFilter({ epicId: ALPHA, status: null });
    chosen.toggleArchived();
    chosen.toggleArchived();
    chosen.restore(stale);
    expect(chosen.state.filters).toEqual({ ...stale.filters, epicId: ALPHA, status: null });
    expect(chosen.state.showArchived).toBe(false);
    expect(chosen.state.view).toBe("board");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — an untouched layout still restores
  it("restores an untouched layout and filter beside a filter the Person changed", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    backlog.remembered = { ...staleState(backlog), view: "list" };
    releases.push(backlog.holdRemembered());
    const view = mounting(backlog);
    await tick();
    view.choose("Status filter", "Done");
    releases.shift()!();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.panel("list").dataset.collapsed).toBe("true");
    expect(view.panel("list").style.getPropertyValue("--cloudless-panel-width")).toBe("300px");
    expect(view.labelled("Status filter").textContent).toBe("Done");
    expect(view.labelled("Priority filter").textContent).toBe("Low");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a failed read still settles restore and lets puts go out
  it("settles restore when the read fails, then sends the Person's changes once", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    backlog.remembered = staleState(backlog);
    releases.push(backlog.holdRemembered());
    backlog.refuseNext("backlog.draft.get", "backlog.unavailable");
    const view = mounting(backlog);
    await tick();
    // A fresh Backlog opens on the Board; the Person opens its Ticket Panel.
    view.panel("board-ticket").querySelector<HTMLButtonElement>(".cloudless-panel-strip")!.click();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(puts(backlog)).toEqual([]);
    releases.shift()!();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.panel("board-ticket").dataset.collapsed).toBe("false");
    expect(view.labelled("Priority filter").textContent).not.toBe("Low");
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(puts(backlog)).toHaveLength(1);
    expect(backlog.remembered).toMatchObject({ view: "board", layout: { "board-ticket": { collapsed: false } }, showArchived: false, drafts: {} });
    view.labelled("Show archived").click();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(puts(backlog)).toHaveLength(2);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the Person's open edit and forgotten drafts win over remembered drafts
  it("keeps the Person's open edit and does not bring back a draft they cancelled", async () => {
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    const build = ticketId(backlog, "Fix the build");
    const cleared: string[] = [];
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined,
      { changed: () => undefined, clear: (key) => cleared.push(key), release: () => undefined });
    controller.applySnapshot(backlog.snapshot());
    controller.selectTicket(build);
    await settle();
    controller.editDraft({ body: "Build, cancelled" });
    controller.cancelEdit();
    controller.selectTicket(guide);
    await settle();
    controller.editDraft({ body: "Mine" });
    const version = (id: string) => backlog.tickets.get(id)!.version;
    controller.restore({ ...staleState(backlog), selectedTicketId: build, drafts: {
      [guide]: { baseVersion: version(guide), body: "Remembered" },
      [build]: { baseVersion: version(build), body: "Build remembered" },
    } });
    expect(cleared).toEqual([build]);
    expect(controller.state.selectedTicketId).toBe(guide);
    expect(controller.state.detail?.edit?.draft.body).toBe("Mine");
    controller.selectTicket(build);
    await settle();
    expect(controller.state.detail?.edit).toBeNull();
    expect(controller.rememberedState().state.drafts).toEqual({ [guide]: { baseVersion: version(guide), body: "Mine" } });
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the selected Ticket's draft restores even when the Person chose that Ticket first
  it("reopens the remembered draft of a Ticket the Person selected before restore", async () => {
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.applySnapshot(backlog.snapshot());
    controller.selectTicket(guide);
    await settle();
    controller.restore({ ...staleState(backlog), selectedTicketId: ticketId(backlog, "Beta work") });
    expect(controller.state.selectedTicketId).toBe(guide);
    expect(controller.state.detail?.edit?.draft.body).toBe("Remembered body");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a held sync sends nothing until released, then clears in order and one put
  it("holds puts and clears until released, and a sync closed while held sends no put", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const state = emptyState({ showArchived: true });
    const client = typedPackageClient<BacklogContract>(backlog.client);
    const sync = new RememberedStateSync(client, () => ({ state, keep: null }));
    sync.hold();
    sync.changed();
    sync.clear(recordId(1));
    sync.changed();
    await sync.flush();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(backlog.fake.calls).toEqual([]);
    sync.release();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    await sync.flush();
    expect(backlog.fake.calls.map((call) => call.operation)).toEqual(["backlog.draft.clear", "backlog.draft.put"]);
    sync.release();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(backlog.fake.calls).toHaveLength(2);

    const held = new RememberedStateSync(client, () => ({ state, keep: null }));
    held.hold();
    held.changed();
    held.clear(recordId(2));
    await held.close();
    expect(backlog.fake.calls.slice(2).map((call) => call.operation)).toEqual(["backlog.draft.clear"]);
  });
});

describe("Save and Cancel clear the Ticket's draft only", () => {
  async function twoDrafts() {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    const guide = ticketId(backlog, "Write the guide");
    const build = ticketId(backlog, "Fix the build");
    await view.select("Fix the build");
    view.detailButton("Edit Ticket")!.click();
    view.type(view.area(), "Build draft");
    await view.select("Write the guide");
    view.detailButton("Edit Ticket")!.click();
    view.type(view.area(), "Guide draft");
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(Object.keys(backlog.remembered!.drafts).sort()).toEqual([guide, build].sort());
    return { backlog, view, guide, build };
  }

  it("Cancel clears the open Ticket's draft and keeps the other", async () => {
    const { backlog, view, guide, build } = await twoDrafts();
    view.detailButton("Cancel")!.click();
    await settle();
    const clears = backlog.fake.calls.filter((call) => call.operation === "backlog.draft.clear");
    expect(clears.map((call) => call.payload)).toEqual([{ key: guide }]);
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
    await view.unmount();
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
  });

  it("Save clears the saved Ticket's draft and keeps the other", async () => {
    const { backlog, view, guide, build } = await twoDrafts();
    view.detailButton("Save")!.click();
    await settle();
    const clears = backlog.fake.calls.filter((call) => call.operation === "backlog.draft.clear");
    expect(clears.map((call) => call.payload)).toEqual([{ key: guide }]);
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
    expect(backlog.tickets.get(guide)!.body).toBe("Guide draft");
    await view.unmount();
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
  });

  it("a stale refusal keeps the draft remembered", async () => {
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    const guide = ticketId(backlog, "Write the guide");
    await view.select("Write the guide");
    view.detailButton("Edit Ticket")!.click();
    view.type(view.area(), "Mine");
    backlog.remoteChange(guide, { status: "done" });
    view.detailButton("Save")!.click();
    await settle();
    expect(backlog.fake.calls.some((call) => call.operation === "backlog.draft.clear")).toBe(false);
    await view.unmount();
    expect(backlog.remembered!.drafts[guide]?.body).toBe("Mine");
  });
});

describe("remembered helpers", () => {
  const ticket: Ticket = {
    ticketId: recordId(9), ref: recordId(9), epicId: ALPHA, title: "T", body: "B", status: "ready", priority: "high", assignee: null,
    archived: false, version: order(9), creator: "c", createdAt: 1, lastEditor: "c", lastAt: 1,
  };

  // Verifies: TEAM.SYS.BACKLOG-R05 — a draft holds only the title and body; other fields save at once
  it("remembers only the changed title and body", () => {
    expect(draftOf({ base: ticket, draft: { title: "T", body: "New" }, stale: null })).toEqual({ baseVersion: order(9), body: "New" });
    expect(draftOf({ base: ticket, draft: { title: "T2", body: "B" }, stale: null })).toEqual({ baseVersion: order(9), title: "T2" });
  });

  it("restores onto the current Ticket, stale only when it changed and the draft has changes", () => {
    const stored: Draft = { baseVersion: order(9), body: "Mine" };
    expect(restoreEdit(stored, ticket)).toEqual({ base: ticket, draft: { title: "T", body: "Mine" }, stale: null });
    const latest = { ...ticket, title: "Other", version: order(10) };
    const restored = restoreEdit(stored, latest);
    expect(restored.stale).toBe(latest);
    expect(restored.base.version).toBe(order(9));
    expect(restored.draft).toMatchObject({ title: "Other", body: "Mine" });
    expect(restoreEdit({ baseVersion: order(9) }, latest).stale).toBeNull();
  });

  it("drops the oldest drafts first to stay within the count and size bounds, keeping the open one", () => {
    const drafts: Record<string, Draft> = {};
    for (let n = 1; n <= MAX_DRAFTS + 2; n += 1) drafts[recordId(n)] = { baseVersion: order(n), body: "x" };
    const state = emptyState({ drafts });
    const counted = boundState(state, recordId(1));
    expect(Object.keys(counted.drafts)).toHaveLength(MAX_DRAFTS);
    expect(counted.drafts[recordId(1)]).toBeDefined();
    expect(counted.drafts[recordId(2)]).toBeUndefined();
    expect(counted.drafts[recordId(3)]).toBeUndefined();

    const big = "é".repeat(30_000);
    const large: Record<string, Draft> = {};
    for (let n = 1; n <= 8; n += 1) large[recordId(n)] = { baseVersion: order(n), body: big, title: "t".repeat(300) };
    const sized = boundState({ ...state, drafts: large }, recordId(8));
    expect(new TextEncoder().encode(JSON.stringify(sized)).length).toBeLessThanOrEqual(REMEMBERED_BUDGET);
    expect(sized.drafts[recordId(8)]).toBeDefined();
    expect(sized.drafts[recordId(1)]).toBeUndefined();
    expect([...sized.drafts[recordId(8)]!.title!]).toHaveLength(256);
  });

  it("keeps the open Ticket's draft when trimming the state the controller remembers", async () => {
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.applySnapshot(backlog.snapshot());
    const drafts: Record<string, Draft> = {};
    for (let n = 100; n < 100 + MAX_DRAFTS; n += 1) drafts[recordId(n)] = { baseVersion: order(n), body: "older" };
    controller.restore(emptyState({ drafts }));
    controller.selectTicket(guide);
    await settle();
    controller.editDraft({ body: "Open draft" });
    const { state, keep } = controller.rememberedState();
    expect(keep).toBe(guide);
    expect(Object.keys(state.drafts)).toHaveLength(MAX_DRAFTS + 1);
    const bounded = boundState(state, keep);
    expect(Object.keys(bounded.drafts)).toHaveLength(MAX_DRAFTS);
    expect(bounded.drafts[guide]?.body).toBe("Open draft");
    expect(bounded.drafts[recordId(100)]).toBeUndefined();
  });

  it("bounds remembered find text to 256 characters", () => {
    const bounded = boundState(emptyState({ filters: { ...emptyState().filters, text: "x".repeat(300) } }), null);
    expect(bounded.filters.text).toHaveLength(256);
  });

  it("restoring before the first listing keeps the remembered Epic filter", () => {
    const backlog = createFakeBacklog(seed());
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.restore(emptyState({ filters: { ...emptyState().filters, epicId: BETA } }));
    expect(controller.chosenEpic).toBeNull();
    controller.applySnapshot(backlog.snapshot());
    expect(controller.chosenEpic?.epicId).toBe(BETA);
  });

  // Verifies: TEAM.SYS.BACKLOG-R13 — a link wins over the remembered Ticket; the filters and layout restore
  it("a link the mount opens wins over the remembered Ticket, but not the filters or the layout", async () => {
    const backlog = createFakeBacklog(seed());
    const linked = ticketId(backlog, "Write the guide");
    await backlog.client.request("backlog.draft.put", { state: emptyState({
      view: "list", selectedTicketId: ticketId(backlog, "Beta work"), filters: { ...emptyState().filters, epicId: BETA },
      layout: { list: { width: 300, collapsed: true } },
    }) });
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const target = { segments: ["tickets", linked] };
    let navigate: ((target: LinkTarget, signal: AbortSignal) => void | Promise<void>) | undefined;
    const links = { initialTarget: target, onNavigate: (handler: typeof navigate) => { navigate = handler; return () => undefined; },
      setCurrentResource: () => undefined, follow: () => undefined, copyLink: async () => ({ ok: true as const }) };
    const unmount = await mount(createTestMountContext({ client: backlog.client, root, links }));
    unmounts.push(async () => { await unmount(); host.remove(); });
    await backlog.publish();
    await navigate!(target, new AbortController().signal);
    await settle();
    const list = root.querySelector<HTMLElement>('.cloudless-panel-side[data-panel-id="list"]')!;
    expect(list.dataset.collapsed).toBe("true");
    expect(list.style.getPropertyValue("--cloudless-panel-width")).toBe("300px");
    expect(root.querySelector(".ticket-detail-title")?.textContent).toBe("Write the guide");
    // The linked Ticket opens whatever the filters, and the filters stay.
    expect(root.querySelector('[aria-label="Epic filter"]')?.textContent).toBe("Beta");
    expect(root.querySelector('.ticket-title[aria-current="true"]')).toBeNull();
  });

  it("a closed sync sends nothing more", async () => {
    const backlog = createFakeBacklog(seed());
    const state = emptyState({ showArchived: true });
    const sync = new RememberedStateSync(typedPackageClient<BacklogContract>(backlog.client), () => ({ state, keep: null }));
    await sync.close();
    sync.changed();
    sync.clear(recordId(1));
    await sync.flush();
    expect(backlog.fake.calls).toEqual([]);
  });
});
