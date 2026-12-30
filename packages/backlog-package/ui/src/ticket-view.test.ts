// @vitest-environment happy-dom

import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import backlogCss from "./styles.css?raw";
import type { BacklogContract } from "./contract.generated";
import { BacklogController } from "./controller";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";
import { backlogMounts, scrolledTickets, settle } from "./test-support/mount-backlog";
import type { MountedBacklog } from "./test-support/mount-backlog";
import { TicketView } from "./ticket-view";
import { BacklogPage } from "./view";

const ALPHA = recordId(1);
const COLUMNS = ["col-not-ready", "col-ready", "col-in-progress", "col-done", "col-cancelled"];

function seed() {
  return {
    epics: [{ epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) }],
    tickets: [
      { epicId: ALPHA, title: "Low ready", priority: "low" as const, status: "ready" as const },
      { epicId: ALPHA, title: "High ready", priority: "high" as const, status: "ready" as const },
      { epicId: ALPHA, title: "Started", priority: "medium" as const, status: "in_progress" as const },
      { epicId: ALPHA, title: "Finished", priority: "medium" as const, status: "done" as const },
      { epicId: ALPHA, title: "Waiting", priority: "medium" as const, status: "not_ready" as const },
    ],
  };
}

/** A ResizeObserver stand-in the test drives by hand, counting the layouts disposed. */
class StubResizeObserver {
  static instances: StubResizeObserver[] = [];
  disconnected = false;
  constructor(private readonly callback: ResizeObserverCallback) {
    StubResizeObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    this.disconnected = true;
  }
  resize(width: number): void {
    this.callback([{ contentRect: { width, height: 600 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
}

beforeEach(() => {
  StubResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const { mounted } = backlogMounts({ view: "ticket" });

async function ticketView(backlog: FakeBacklog = createFakeBacklog(seed())) {
  vi.useFakeTimers();
  return mounted(backlog);
}

/** The column Panels that are open. */
const open = (view: MountedBacklog) => COLUMNS.filter((id) => view.panel(id).dataset.collapsed === "false");
const strip = (view: MountedBacklog, id: string) => view.panel(id).querySelector<HTMLButtonElement>(".cloudless-panel-strip")!;
const chevron = (view: MountedBacklog, id: string) => view.panel(id).querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!;
const handle = (view: MountedBacklog, id: string) => view.q(`.cloudless-panel-handle[data-panel-id="${id}"]`);
const viewButton = (view: MountedBacklog, label: string) => view.all<HTMLButtonElement>(".backlog-view-button").find((b) => b.textContent === label)!;
const titles = (view: MountedBacklog, id: string) => [...view.panel(id).querySelectorAll(".card-title")].map((title) => title.textContent);

describe("Ticket view", () => {
  // Verifies: TEAM.SYS.BACKLOG-R08 — each status column is a left Panel with its cards; the Ticket is the main view
  it("shows each status column as a left Panel with its cards, Ready open, and the Ticket as the main view", async () => {
    const view = await ticketView();
    expect(viewButton(view, "Ticket").disabled).toBe(false);
    expect(viewButton(view, "Ticket").getAttribute("aria-pressed")).toBe("true");
    expect(view.all(".cloudless-panel-side").map((side) => [side.dataset.panelId, side.dataset.side, side.dataset.status])).toEqual([
      ["col-not-ready", "left", "not_ready"], ["col-ready", "left", "ready"], ["col-in-progress", "left", "in_progress"],
      ["col-done", "left", "done"], ["col-cancelled", "left", "cancelled"],
    ]);
    expect(view.all(".cloudless-panel-side__title").map((title) => title.textContent))
      .toEqual(["Not ready", "Ready", "In progress", "Done", "Cancelled"]);
    expect(view.all(".ticket-column-count").map((count) => count.textContent)).toEqual(["1", "2", "1", "1", "0"]);
    // Each strip is a drop target named by its status.
    expect(COLUMNS.map((id) => strip(view, id).dataset.status)).toEqual(["not_ready", "ready", "in_progress", "done", "cancelled"]);
    expect(open(view)).toEqual(["col-ready"]);
    expect(titles(view, "col-ready")).toEqual(["High ready", "Low ready"]);
    expect(view.q(".cloudless-panels__main").classList.contains("ticket-view-ticket")).toBe(true);
    expect(view.q(".ticket-detail-placeholder").textContent).toBe("Select a Ticket to see it here.");
    // The Status filter is the List's only.
    expect(view.labelled("Status filter").closest<HTMLElement>(".backlog-filter")!.hidden).toBe(true);
    expect(view.labelled("Lanes").closest<HTMLElement>(".backlog-filter")!.hidden).toBe(true);
    await view.select("Low ready");
    expect(view.q(".ticket-detail-title").textContent).toBe("Low ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a column with more cards than fit scrolls, so every card is reachable
  it("scrolls each column on its own, inside a Panel body that does not scroll", async () => {
    const view = await ticketView();
    const column = view.q('.cloudless-panel-side[data-panel-id="col-ready"] .cloudless-panel-side__body > .ticket-column');
    expect(column).not.toBeNull();
    // The Panel body clips; the column fills it and scrolls vertically.
    expect(backlogCss).toMatch(/\.backlog-shell \.cloudless-panel-side__body \{[^}]*overflow: hidden;/);
    const rule = /\.ticket-column \{([^}]*)\}/.exec(backlogCss)?.[1] ?? "";
    expect(rule).toMatch(/flex: 1;/);
    expect(rule).toMatch(/min-height: 0;/);
    expect(rule).toMatch(/overflow-y: auto;/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — exactly one column Panel is open after every strip click and collapse
  it("keeps exactly one column open after every strip click and collapse, and keeps the Ticket", async () => {
    const view = await ticketView();
    await view.select("High ready");
    for (const id of ["col-done", "col-not-ready", "col-cancelled", "col-in-progress", "col-ready"]) {
      strip(view, id).click();
      await settle();
      expect(open(view)).toEqual([id]);
      expect(view.q(".ticket-detail-title").textContent).toBe("High ready");
    }
    // Collapsing the only open column opens it again, with the focus on its header.
    chevron(view, "col-ready").click();
    await settle();
    expect(open(view)).toEqual(["col-ready"]);
    expect(view.root.activeElement).toBe(chevron(view, "col-ready"));
    expect(view.q(".ticket-detail-title").textContent).toBe("High ready");
    await view.select("Started");
    // Selecting a card leaves the columns alone.
    expect(open(view)).toEqual(["col-ready"]);
    await view.unmount();
    const remembered = view.backlog.remembered!.layout;
    expect(COLUMNS.filter((id) => remembered?.[id]?.collapsed === false)).toEqual(["col-ready"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — each column's width round-trips through the remembered layout
  it("remembers each column's own width and which column is open", async () => {
    const view = await ticketView();
    const key = (id: string, keyName: string, times: number) => {
      for (let i = 0; i < times; i += 1) handle(view, id).dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true }));
    };
    key("col-ready", "ArrowRight", 2);
    strip(view, "col-done").click();
    key("col-done", "ArrowLeft", 3);
    await settle();
    await view.unmount();
    expect(view.backlog.remembered!.layout).toMatchObject({
      "col-ready": { width: 352, collapsed: true },
      "col-done": { width: 272, collapsed: false },
      "col-not-ready": { width: 320, collapsed: true },
    });

    const again = await ticketView(view.backlog);
    expect(open(again)).toEqual(["col-done"]);
    expect(again.panel("col-done").style.getPropertyValue("--cloudless-panel-width")).toBe("272px");
    expect(again.panel("col-ready").style.getPropertyValue("--cloudless-panel-width")).toBe("352px");
    strip(again, "col-ready").click();
    expect(open(again)).toEqual(["col-ready"]);
    expect(handle(again, "col-ready").getAttribute("aria-valuenow")).toBe("352");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — with no remembered layout, the selected Ticket's column opens
  it("opens the selected Ticket's column when no layout is remembered", async () => {
    const backlog = createFakeBacklog(seed());
    const board = await mounted(backlog);
    // Start on the Board with a Ticket selected, then switch to the Ticket view.
    viewButton(board, "Board").click();
    await settle();
    await board.select("Finished");
    expect(Object.keys(board.backlog.remembered?.layout ?? {}).some((id) => id.startsWith("col-"))).toBe(false);
    viewButton(board, "Ticket").click();
    await settle();
    expect(open(board)).toEqual(["col-done"]);
    expect(board.q(".ticket-detail-title").textContent).toBe("Finished");
  });

  // Verifies: TEAM.SYS.BACKLOG-R13 — a linked Ticket opens in the Ticket view's main view, without a view switch
  it("opens a linked Ticket in the main view and keeps the open column", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    let view: TicketView | null = null;
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => view?.render());
    controller.applySnapshot(backlog.snapshot());
    const host = document.createElement("div");
    document.body.append(host);
    view = new TicketView(host, controller, () => undefined);
    view.render();
    const linked = [...backlog.tickets.values()].find((ticket) => ticket.title === "Finished")!.ticketId;
    controller.navigate({ segments: ["tickets", linked] }, new AbortController().signal);
    await settle();
    expect(host.querySelector(".ticket-detail-title")!.textContent).toBe("Finished");
    expect(host.querySelector('.cloudless-panel-side[data-collapsed="false"]')!.getAttribute("data-panel-id")).toBe("col-ready");
    view.dispose();
    expect(host.querySelector(".cloudless-panels")).toBeNull();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — in a narrow frame the open column may collapse to show the Ticket
  it("lets the column collapse in a narrow frame, collapses it on a selection, and reopens it when wide", async () => {
    const view = await ticketView();
    const observer = StubResizeObserver.instances.at(-1)!;
    observer.resize(600);
    chevron(view, "col-ready").click();
    await settle();
    expect(open(view)).toEqual([]);
    strip(view, "col-done").click();
    strip(view, "col-ready").click();
    expect(open(view)).toEqual(["col-ready"]);
    await view.select("Low ready");
    expect(open(view)).toEqual([]);
    expect(view.q(".ticket-detail-title").textContent).toBe("Low ready");
    observer.resize(1200);
    await view.backlog.publish();
    await settle();
    expect(open(view)).toEqual(["col-ready"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — switching views disposes each layout, with no listener left behind
  it("disposes each view's layout when switching views, leaving no listeners behind", async () => {
    const view = await ticketView();
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    const before = StubResizeObserver.instances.length;
    for (const label of ["Board", "Ticket", "List", "Ticket", "List", "Board", "Ticket"]) {
      viewButton(view, label).click();
      await settle();
      expect(view.all(".cloudless-panels")).toHaveLength(1);
    }
    const layouts = StubResizeObserver.instances;
    expect(layouts.length - before).toBe(7);
    // Every layout but the one shown was disposed; the shown one is the Ticket view's.
    expect(layouts.filter((layout) => !layout.disconnected)).toHaveLength(1);
    expect(open(view)).toHaveLength(1);
    // Any document listener a view added came off when it was disposed.
    const count = (spy: typeof added, type: string) => spy.mock.calls.filter(([name]) => name === type).length;
    expect(count(removed, "click")).toBe(count(added, "click"));
    await view.unmount();
    expect(layouts.every((layout) => layout.disconnected)).toBe(true);
  });
});

describe("arriving at a Ticket chosen in another view", () => {
  const show = async (view: MountedBacklog, label: string) => {
    viewButton(view, label).click();
    await settle();
  };
  const rememberedOpen = (backlog: FakeBacklog) => COLUMNS.filter((id) => backlog.remembered?.layout?.[id]?.collapsed === false);
  const idOf = (backlog: FakeBacklog, title: string) => [...backlog.tickets.values()].find((ticket) => ticket.title === title)!.ticketId;
  /** Gives every element this width, as a frame would; there is no layout in the tests. */
  const frame = (width: number) => vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Ticket's column opens on arrival, and TEAM.SYS.BACKLOG-R07 — it is remembered
  it.each(["linked", "unlinked", "linked again"])("opens the Ticket's column over the one left open, and remembers it, while %s", async (how) => {
    const view = await ticketView();
    strip(view, "col-not-ready").click();
    await show(view, "Board");
    if (how === "linked again") view.labelled("Link views").click();
    await view.select("Started");
    // Unlinking gives the Ticket view this Ticket too, which it has not shown.
    if (how !== "linked") view.labelled("Link views").click();
    expect(view.labelled("Link views").getAttribute("aria-pressed")).toBe(String(how !== "unlinked"));
    const scrolled = scrolledTickets();
    await show(view, "Ticket");
    expect(open(view)).toEqual(["col-in-progress"]);
    expect(scrolled()).toEqual([idOf(view.backlog, "Started")]);
    // Opening a view leaves the focus where the Person had it.
    expect(view.panel("col-in-progress").contains(view.root.activeElement)).toBe(false);
    await view.unmount();
    expect(rememberedOpen(view.backlog)).toEqual(["col-in-progress"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — coming back to an unchanged Ticket leaves the open column and the scroll alone
  it("leaves the open column alone on a return to the same Ticket, even when its status changed meanwhile", async () => {
    const view = await ticketView();
    await view.select("High ready");
    strip(view, "col-done").click();
    await show(view, "List");
    const scrolled = scrolledTickets();
    await show(view, "Ticket");
    expect(open(view)).toEqual(["col-done"]);
    expect(scrolled()).toEqual([]);
    await show(view, "Board");
    scrolled();
    view.backlog.remoteChange(idOf(view.backlog, "High ready"), { status: "in_progress" });
    await view.backlog.publish();
    await show(view, "Ticket");
    expect(open(view)).toEqual(["col-done"]);
    expect(scrolled()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — unlinked, a view returns to its own Ticket, so nothing arrives
  it("leaves the open column alone when an unlinked view returns to its own Ticket", async () => {
    const view = await ticketView();
    await view.select("High ready");
    view.labelled("Link views").click();
    strip(view, "col-done").click();
    await show(view, "Board");
    await view.select("Started");
    await show(view, "Ticket");
    expect(view.q(".ticket-detail-title").textContent).toBe("High ready");
    expect(open(view)).toEqual(["col-done"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — choosing a Ticket within the view, or no Ticket, opens no column and scrolls nothing
  it("does not move for a Ticket chosen within the view, or for none", async () => {
    const view = await ticketView();
    const scrolled = scrolledTickets();
    await view.select("Started");
    await view.backlog.publish();
    await settle();
    expect(open(view)).toEqual(["col-ready"]);
    expect(scrolled()).toEqual([]);
    await show(view, "Board");
    scrolled();
    // Ready was open only by default, and is still the column the Person left open.
    await show(view, "Ticket");
    expect(open(view)).toEqual(["col-ready"]);
    expect(scrolled()).toEqual([]);

    const none = await ticketView();
    strip(none, "col-done").click();
    await show(none, "Board");
    await show(none, "Ticket");
    expect(open(none)).toEqual(["col-done"]);
    expect(scrolled()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — filters stay: a hidden Ticket's column opens, with no card to scroll to
  it("opens the column of a Ticket the filters hide, and keeps the filters", async () => {
    const view = await ticketView();
    await show(view, "Board");
    await view.select("Finished");
    view.type(view.labelled<HTMLInputElement>("Find Tickets"), "ready");
    const scrolled = scrolledTickets();
    await show(view, "Ticket");
    expect(open(view)).toEqual(["col-done"]);
    expect(titles(view, "col-done")).toEqual([]);
    expect(view.labelled<HTMLInputElement>("Find Tickets").value).toBe("ready");
    // Clearing the filter later shows the card without moving to it.
    view.type(view.labelled<HTMLInputElement>("Find Tickets"), "");
    expect(titles(view, "col-done")).toEqual(["Finished"]);
    expect(scrolled()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — in a narrow frame the column stays collapsed, so it never covers the Ticket
  it("keeps every column collapsed in a narrow frame, and opens the Ticket's once the frame is wide", async () => {
    const view = await ticketView();
    await show(view, "Board");
    await view.select("Finished");
    const width = frame(600);
    const scrolled = scrolledTickets();
    await show(view, "Ticket");
    expect(open(view)).toEqual([]);
    expect(scrolled()).toEqual([]);
    // The Panels learn the frame's width after the view first renders.
    StubResizeObserver.instances.at(-1)!.resize(600);
    await view.backlog.publish();
    await settle();
    expect(open(view)).toEqual([]);
    // Coming back finds it as it was left: collapsed, or open once the Person opened one.
    await show(view, "Board");
    await show(view, "Ticket");
    expect(open(view)).toEqual([]);
    StubResizeObserver.instances.at(-1)!.resize(600);
    strip(view, "col-ready").click();
    await show(view, "Board");
    await show(view, "Ticket");
    expect(open(view)).toEqual(["col-ready"]);
    await show(view, "Board");
    await view.select("Started");
    await show(view, "Ticket");
    expect(open(view)).toEqual([]);
    // A Ticket chosen here collapses the column too, and a return does not cover it again.
    strip(view, "col-in-progress").click();
    await view.select("Started");
    expect(open(view)).toEqual(["col-in-progress"]);
    strip(view, "col-ready").click();
    await view.select("High ready");
    expect(open(view)).toEqual([]);
    await show(view, "Board");
    await show(view, "Ticket");
    expect(open(view)).toEqual([]);
    width.mockReturnValue(1200);
    await view.backlog.publish();
    await settle();
    expect(open(view)).toEqual(["col-ready"]);
    // The wide frame's column is what a Package switch brings back.
    await view.unmount();
    expect(rememberedOpen(view.backlog)).toEqual(["col-ready"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a Package switch back to the same view and Ticket keeps the remembered column
  it.each(["linked", "unlinked"])("keeps the remembered column and does not scroll after a Package switch, while %s", async (how) => {
    const first = await ticketView();
    await first.select("High ready");
    if (how === "unlinked") first.labelled("Link views").click();
    strip(first, "col-done").click();
    // Unlinked, every view restores its own Ticket, so the Ticket view need not be the one shown.
    if (how === "unlinked") await show(first, "Board");
    await first.unmount();
    const scrolled = scrolledTickets();
    const again = await ticketView(first.backlog);
    expect(again.q(".ticket-detail-title").textContent).toBe("High ready");
    expect(open(again)).toEqual(["col-done"]);
    expect(scrolled()).toEqual([]);
    await again.unmount();
    expect(rememberedOpen(again.backlog)).toEqual(["col-done"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the column left open survives a Package switch made from another view
  it("keeps the column left open when the Package switch was made from the Board", async () => {
    const first = await ticketView();
    await first.select("High ready");
    strip(first, "col-done").click();
    await show(first, "Board");
    await first.unmount();
    const scrolled = scrolledTickets();
    // Mounts on the Board, then opens the Ticket view.
    const again = await ticketView(first.backlog);
    expect(again.q(".ticket-detail-title").textContent).toBe("High ready");
    expect(open(again)).toEqual(["col-done"]);
    expect(scrolled()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a Ticket the view never showed still arrives after a Package switch, once
  it.each(["linked", "unlinked"])("opens the column of a Ticket the view had not shown before a Package switch, while %s", async (how) => {
    const first = await ticketView();
    strip(first, "col-not-ready").click();
    await show(first, "Board");
    await first.select("Started");
    if (how === "unlinked") first.labelled("Link views").click();
    await first.unmount();
    const scrolled = scrolledTickets();
    const again = await ticketView(first.backlog);
    expect(open(again)).toEqual(["col-in-progress"]);
    expect(scrolled()).toEqual([idOf(again.backlog, "Started")]);
    strip(again, "col-done").click();
    await show(again, "Board");
    await show(again, "Ticket");
    expect(open(again)).toEqual(["col-done"]);
    expect(scrolled()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a state that does not say what each view showed keeps the open view's column
  it.each(["linked", "unlinked"])("does not arrive in the view that was open when the state has no shown Tickets, while %s", async (how) => {
    const first = await ticketView();
    await first.select("High ready");
    if (how === "unlinked") first.labelled("Link views").click();
    strip(first, "col-done").click();
    await first.unmount();
    const { shownTickets, ...without } = first.backlog.remembered!;
    expect(shownTickets).toEqual({ ticket: idOf(first.backlog, "High ready") });
    first.backlog.remembered = without;
    const scrolled = scrolledTickets();
    const again = await ticketView(first.backlog);
    expect(open(again)).toEqual(["col-done"]);
    expect(scrolled()).toEqual([]);
  });
});

describe("a Ticket not listed yet when the view opens", () => {
  function opened() {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const root = document.createElement("div");
    document.body.append(root);
    let page: BacklogPage | null = null;
    let depth = 0;
    let deepest = 0;
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => {
      deepest = Math.max(deepest, ++depth);
      page?.render();
      depth--;
    });
    page = new BacklogPage(root, controller, "Backlog");
    page.render();
    const finished = [...backlog.tickets.values()].find((ticket) => ticket.title === "Finished")!.ticketId;
    controller.navigate({ segments: ["tickets", finished] }, new AbortController().signal);
    controller.setView("ticket");
    const close = () => {
      controller.dispose();
      page?.dispose();
    };
    const openColumns = () => [...root.querySelectorAll<HTMLElement>('.cloudless-panel-side[data-collapsed="false"]')].map((side) => side.dataset.panelId);
    return { backlog, controller, root, finished, openColumns, close, deepest: () => deepest };
  }

  // Verifies: TEAM.SYS.BACKLOG-R08 — the column opens and scrolls once the Ticket is listed, once only
  it("opens its column when the listing arrives, in one render", async () => {
    const { backlog, controller, finished, openColumns, close, deepest } = opened();
    const scrolled = scrolledTickets();
    expect(openColumns()).toEqual(["col-ready"]);
    controller.applySnapshot(backlog.snapshot());
    expect(openColumns()).toEqual(["col-done"]);
    expect(controller.state.layout?.["col-done"]?.collapsed).toBe(false);
    controller.applySnapshot(backlog.snapshot());
    await settle();
    expect(scrolled()).toEqual([finished]);
    // Saving the layout never renders the page inside its own render.
    expect(deepest()).toBe(1);
    close();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — what the Person does before the listing arrives wins
  it("leaves the column the Person opened meanwhile", () => {
    const { backlog, controller, root, openColumns, close } = opened();
    root.querySelector<HTMLButtonElement>('[data-panel-id="col-cancelled"] .cloudless-panel-strip')!.click();
    controller.applySnapshot(backlog.snapshot());
    expect(openColumns()).toEqual(["col-cancelled"]);
    close();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a view left before its Ticket was listed still has to arrive at it
  it("opens the column and scrolls on the next visit when the view was left before the listing arrived", () => {
    const { backlog, controller, finished, openColumns, close } = opened();
    controller.setView("list");
    controller.applySnapshot(backlog.snapshot());
    const scrolled = scrolledTickets();
    controller.setView("ticket");
    expect(openColumns()).toEqual(["col-done"]);
    expect(scrolled()).toEqual([finished]);
    close();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a Ticket opened in the view itself is no arrival, even when another was awaited
  it("leaves the columns alone when a link opens another Ticket meanwhile", () => {
    const { backlog, controller, openColumns, close } = opened();
    const started = [...backlog.tickets.values()].find((ticket) => ticket.title === "Started")!.ticketId;
    const scrolled = scrolledTickets();
    controller.navigate({ segments: ["tickets", started] }, new AbortController().signal);
    controller.applySnapshot(backlog.snapshot());
    expect(openColumns()).toEqual(["col-ready"]);
    expect(scrolled()).toEqual([]);
    close();
  });
});

describe("New Ticket in a Ticket-view column", () => {
  // Verifies: TEAM.SYS.BACKLOG-R08 — a column's + creates a Ticket with that status, opened as the main view
  it("creates a Ticket with the column's status from its +, and opens it as the main view", async () => {
    const view = await ticketView();
    const add = view.panel("col-ready").querySelector<HTMLButtonElement>('[aria-label="New Ticket in Ready"]')!;
    expect(add.closest(".cloudless-panel-side__header, .cloudless-panel-side")).not.toBeNull();
    add.click();
    // A single Epic exists, but All Epics is chosen: the form asks for it.
    const form = view.panel("col-ready").querySelector<HTMLFormElement>(".ticket-column-create .ticket-create")!;
    expect(form).not.toBeNull();
    expect(view.root.activeElement).toBe(view.labelled("Epic for the new Ticket"));
    view.choose("Epic for the new Ticket", "Alpha");
    view.type(view.labelled<HTMLInputElement>("New Ticket title"), "Ready to go");
    form.requestSubmit();
    await settle();
    expect(view.backlog.requests().at(-1)).toMatchObject({ operation: "backlog.ticket.create",
      payload: { epicId: ALPHA, title: "Ready to go", status: "ready" } });
    expect(view.q(".ticket-create")).toBeNull();
    expect(view.q(".ticket-view-ticket .ticket-detail-title").textContent).toBe("Ready to go");
    expect(titles(view, "col-ready")).toContain("Ready to go");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a column's New Ticket opens empty after a Ticket was created
  it("opens a column's New Ticket empty after a create, so Enter creates no second Ticket", async () => {
    const view = await ticketView();
    view.chooseEpic("Alpha");
    const add = () => view.panel("col-ready").querySelector<HTMLButtonElement>('[aria-label="New Ticket in Ready"]')!;
    add().click();
    view.type(view.labelled<HTMLInputElement>("New Ticket title in Alpha"), "Only once");
    view.q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    add().click();
    expect(view.labelled<HTMLInputElement>("New Ticket title in Alpha").value).toBe("");
    view.q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(view.backlog.requests().filter((request) => request.operation === "backlog.ticket.create")).toHaveLength(1);
  });
});
