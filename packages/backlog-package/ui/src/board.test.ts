// @vitest-environment happy-dom

import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import backlogCss from "./styles.css?raw";
import { BoardView } from "./board";
import type { BacklogContract } from "./contract.generated";
import { BacklogController } from "./controller";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";
import { backlogMounts, scrolledTickets, settle } from "./test-support/mount-backlog";
import type { MountedBacklog } from "./test-support/mount-backlog";
import { dragCard, key, pointAt, pointer } from "./test-support/pointer";

const ALPHA = recordId(1);
const BETA = recordId(2);
const ALICE = { principalId: "a".repeat(64), identity: "1".repeat(64), kind: "person" as const, name: "Alice", fingerprint: "111111111111" };
const ZED = { principalId: "b".repeat(64), identity: "2".repeat(64), kind: "person" as const, name: "Zed", fingerprint: "222222222222" };

function seed() {
  return {
    epics: [
      { epicId: BETA, title: "beta", archived: false, createdOrder: order(2) },
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
    ],
    tickets: [
      { epicId: ALPHA, title: "Alpha low ready", priority: "low" as const, status: "ready" as const, assignee: ZED.principalId },
      { epicId: ALPHA, title: "Alpha high ready", priority: "high" as const, status: "ready" as const },
      { epicId: ALPHA, title: "Alpha high done", priority: "high" as const, status: "done" as const, assignee: ALICE.principalId },
      { epicId: BETA, title: "Beta medium not ready", priority: "medium" as const, status: "not_ready" as const, assignee: ALICE.principalId },
      { epicId: BETA, title: "Beta high ready", priority: "high" as const, status: "ready" as const },
      { epicId: BETA, title: "Beta cancelled", priority: "medium" as const, status: "cancelled" as const },
      { epicId: BETA, title: "Beta in progress", priority: "low" as const, status: "in_progress" as const },
    ],
  };
}

const { mounted } = backlogMounts();

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function board(backlog: FakeBacklog = createFakeBacklog(seed())) {
  vi.useFakeTimers();
  const view = await mounted(backlog);
  await backlog.fake.emit("backlog.names", { available: true, cursor: "1", principals: [ALICE, ZED] });
  await settle();
  return view;
}

/** Each column's card titles, in order, over every lane. */
function columns(view: MountedBacklog): Record<string, string[]> {
  const shown: Record<string, string[]> = {};
  for (const cell of view.all(".board-cell")) {
    const status = cell.dataset.status!;
    shown[status] = [...shown[status] ?? [], ...[...cell.querySelectorAll(".card-title")].map((title) => title.textContent!)];
  }
  return shown;
}

/** Each lane's label, count and card titles, from its cells in status order. */
function lanes(view: MountedBacklog): [string, string, string[]][] {
  return view.all(".board-lane").map((lane) => [
    lane.querySelector(".board-lane-title")!.textContent!, lane.querySelector(".board-count")!.textContent!,
    view.all(`.board-cell[data-lane-key="${lane.dataset.laneKey}"]`).flatMap((cell) => [...cell.querySelectorAll(".card-title")].map((title) => title.textContent!)),
  ]);
}

const viewButton = (view: MountedBacklog, label: string) => view.all<HTMLButtonElement>(".backlog-view-button").find((b) => b.textContent === label)!;
const ticketId = (backlog: FakeBacklog, title: string) => [...backlog.tickets.values()].find((ticket) => ticket.title === title)!.ticketId;

describe("Board view", () => {
  // Verifies: TEAM.SYS.BACKLOG-R08 — the Board shows a column for each of the five statuses
  it("shows five status columns with icons and counts, whatever the List's Status filter", async () => {
    const view = await board();
    const headers = view.all(".board-column-header");
    expect(headers.map((header) => header.dataset.status)).toEqual(["not_ready", "ready", "in_progress", "done", "cancelled"]);
    expect(headers.map((header) => header.querySelector(".board-column-title")!.textContent))
      .toEqual(["Not ready", "Ready", "In progress", "Done", "Cancelled"]);
    expect(headers.map((header) => header.querySelector(".status-icon")!.getAttribute("data-status")))
      .toEqual(["not_ready", "ready", "in_progress", "done", "cancelled"]);
    expect(headers.map((header) => header.querySelector(".board-count")!.textContent)).toEqual(["1", "3", "1", "1", "1"]);
    // The column tracks are set by the Board alone.
    expect(view.q(".board").style.getPropertyValue("--board-columns")).toBe(Array(5).fill("minmax(11rem, 1fr)").join(" "));
    expect(backlogCss).not.toMatch(/minmax\(11rem/);
    expect(columns(view)).toEqual({
      not_ready: ["Beta medium not ready"],
      ready: ["Beta high ready", "Alpha high ready", "Alpha low ready"],
      in_progress: ["Beta in progress"],
      done: ["Alpha high done"],
      cancelled: ["Beta cancelled"],
    });
    // The Status filter is the List's; Lanes are the Board's.
    expect(view.labelled("Status filter").closest<HTMLElement>(".backlog-filter")!.hidden).toBe(true);
    expect(view.labelled("Lanes").closest<HTMLElement>(".backlog-filter")!.hidden).toBe(false);
    viewButton(view, "List").click();
    expect(view.labelled("Status filter").closest<HTMLElement>(".backlog-filter")!.hidden).toBe(false);
    expect(view.labelled("Lanes").closest<HTMLElement>(".backlog-filter")!.hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — cards are ordered by priority, then the newest Ticket Version
  it("orders each column by priority, then by the most recent change", async () => {
    const view = await board();
    expect(columns(view).ready).toEqual(["Beta high ready", "Alpha high ready", "Alpha low ready"]);
    view.backlog.remoteChange(ticketId(view.backlog, "Alpha high ready"), { body: "touched" });
    await view.backlog.publish();
    await settle();
    expect(columns(view).ready).toEqual(["Alpha high ready", "Beta high ready", "Alpha low ready"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — lanes by Epic, Assignee and Priority, or none
  it("groups cards into lanes by Epic, Assignee or Priority, each with its label and count", async () => {
    const view = await board();
    expect(view.all(".board-lane")).toHaveLength(1);
    expect(view.q(".board-lane").hidden).toBe(true);

    view.choose("Lanes", "Lanes by Epic");
    expect(lanes(view)).toEqual([
      ["Alpha", "3", ["Alpha high ready", "Alpha low ready", "Alpha high done"]],
      ["beta", "4", ["Beta medium not ready", "Beta high ready", "Beta in progress", "Beta cancelled"]],
    ]);
    expect(view.all(".board-lane").every((lane) => !lane.hidden)).toBe(true);
    // A screen reader hears each lane from its lists' labels ("Status · Lane"), not from its header row.
    expect(view.all(".board-lane").every((lane) => lane.getAttribute("aria-hidden") === "true")).toBe(true);
    expect(view.all(".board-cell .card-list").map((list) => list.getAttribute("aria-label")).slice(0, 2)).toEqual(["Not ready · Alpha", "Not ready · beta"]);
    expect(view.all('.board-lane[data-lane-kind="epic"]').map((lane) => lane.dataset.laneValue)).toEqual([ALPHA, BETA]);

    view.choose("Lanes", "Lanes by Assignee");
    expect(lanes(view)).toEqual([
      ["Alice", "2", ["Beta medium not ready", "Alpha high done"]],
      ["Zed", "1", ["Alpha low ready"]],
      ["Unassigned", "4", ["Beta high ready", "Alpha high ready", "Beta in progress", "Beta cancelled"]],
    ]);
    expect(view.all(".board-lane").at(-1)!.dataset.laneValue).toBe("");

    view.choose("Lanes", "Lanes by Priority");
    expect(lanes(view).map(([label, count]) => [label, count])).toEqual([["High", "3"], ["Medium", "2"], ["Low", "2"]]);
    // Each cell is a drop target named by its status and lane.
    const cell = view.q('.board-cell[data-lane-value="low"][data-status="in_progress"]');
    expect([...cell.querySelectorAll(".card-title")].map((title) => title.textContent)).toEqual(["Beta in progress"]);
    expect(cell.dataset.laneKind).toBe("priority");
    // The Priority filter leaves only its lane.
    view.choose("Priority filter", "Medium");
    expect(lanes(view)).toEqual([["Medium", "2", ["Beta medium not ready", "Beta cancelled"]]]);

    view.choose("Lanes", "No lanes");
    expect(view.all(".board-lane")).toHaveLength(1);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the lanes are remembered across a Package switch
  it("remembers the lanes", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Priority");
    await view.unmount();
    expect(view.backlog.remembered?.lanes).toBe("priority");
    const again = await board(view.backlog);
    expect(again.labelled("Lanes").textContent).toBe("Lanes by Priority");
    expect(lanes(again).map(([label]) => label)).toEqual(["High", "Medium", "Low"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Ticket Panel opens with a selection and collapses without one
  it("opens the Ticket Panel when a card is selected, with the Ticket in it", async () => {
    const view = await board();
    expect(view.panel("board-ticket").dataset.collapsed).toBe("true");
    await view.select("Beta high ready");
    expect(view.panel("board-ticket").dataset.collapsed).toBe("false");
    expect(view.q(".board-ticket .ticket-detail-title").textContent).toBe("Beta high ready");
    expect(view.current()).toContain("Beta high ready");
    // The Person may collapse it; selecting another Ticket opens it again.
    view.panel("board-ticket").querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    expect(view.panel("board-ticket").dataset.collapsed).toBe("true");
    await view.select("Alpha low ready");
    expect(view.panel("board-ticket").dataset.collapsed).toBe("false");
    expect(view.q(".board-ticket .ticket-detail-title").textContent).toBe("Alpha low ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R13 — a linked Ticket opens in the Board's Ticket Panel; none selected collapses it
  it("opens a linked Ticket in the Ticket Panel, and collapses the Panel when nothing is selected", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    let view: BoardView | null = null;
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => view?.render());
    controller.applySnapshot(backlog.snapshot());
    const host = document.createElement("div");
    document.body.append(host);
    const shown = new BoardView(host, controller, () => undefined);
    view = shown;
    shown.render();
    const panel = () => host.querySelector<HTMLElement>('.cloudless-panel-side[data-panel-id="board-ticket"]')!;
    expect(panel().dataset.collapsed).toBe("true");

    const linked = ticketId(backlog, "Beta in progress");
    controller.navigate({ segments: ["tickets", linked] }, new AbortController().signal);
    await settle();
    expect(panel().dataset.collapsed).toBe("false");
    expect(host.querySelector(".ticket-detail-title")!.textContent).toBe("Beta in progress");

    // The Person collapses the Panel; the same link opened again opens it.
    panel().querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    expect(panel().dataset.collapsed).toBe("true");
    controller.navigate({ segments: ["tickets", linked] }, new AbortController().signal);
    await settle();
    expect(panel().dataset.collapsed).toBe("false");

    controller.selectTicket(null);
    expect(panel().dataset.collapsed).toBe("true");
    shown.dispose();
    expect(host.querySelector(".board")).toBeNull();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Board and the List share the selected Ticket
  it("shares the selection with the List when switching views", async () => {
    const view = await board();
    await view.select("Alpha high ready");
    viewButton(view, "List").click();
    await settle();
    expect(view.q('.ticket-title[aria-current="true"] .ticket-title-text').textContent).toBe("Alpha high ready");
    expect(view.q(".ticket-detail-title").textContent).toBe("Alpha high ready");
    await view.select("Beta medium not ready");
    viewButton(view, "Board").click();
    await settle();
    expect(view.q('.backlog-card[aria-current="true"] .card-title').textContent).toBe("Beta medium not ready");
    expect(view.panel("board-ticket").dataset.collapsed).toBe("false");
    expect(view.q(".board-ticket .ticket-detail-title").textContent).toBe("Beta medium not ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Board scrolls to a Ticket chosen in another view, and opens no column for it
  it("scrolls to the card of a Ticket chosen in the List, unless its column is collapsed", async () => {
    const view = await board();
    const scrolled = scrolledTickets();
    const show = async (label: string) => {
      viewButton(view, label).click();
      await settle();
    };
    await view.select("Alpha high ready");
    view.labelled("Collapse In progress").click();
    expect(scrolled()).toEqual([]);
    await show("List");
    scrolled();
    await show("Board");
    expect(scrolled()).toEqual([]);
    await show("List");
    await view.select("Beta medium not ready");
    scrolled();
    await show("Board");
    expect(scrolled()).toEqual([ticketId(view.backlog, "Beta medium not ready")]);
    await show("List");
    await view.select("Beta in progress");
    scrolled();
    await show("Board");
    expect(scrolled()).toEqual([]);
    expect(view.q('.board-column[data-status="in_progress"]').classList.contains("is-collapsed")).toBe(true);
    // Opening the column later does not scroll to it either.
    view.labelled("Open In progress").click();
    await settle();
    expect(scrolled()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — unlinked views keep their own Ticket; linking applies the current one
  it("keeps the Board's and the List's own Ticket while unlinked, and shares the current one once linked", async () => {
    const view = await board();
    await view.select("Alpha high ready");
    view.labelled("Link views").click();
    expect(view.q(".ticket-detail-title").textContent).toBe("Alpha high ready");
    viewButton(view, "List").click();
    await settle();
    expect(view.current()).toContain("Alpha high ready");
    await view.select("Beta medium not ready");
    viewButton(view, "Board").click();
    await settle();
    expect(view.q('.backlog-card[aria-current="true"] .card-title').textContent).toBe("Alpha high ready");
    expect(view.q(".board-ticket .ticket-detail-title").textContent).toBe("Alpha high ready");
    viewButton(view, "List").click();
    await settle();
    expect(view.current()).toContain("Beta medium not ready");
    expect(view.q(".ticket-detail-title").textContent).toBe("Beta medium not ready");
    view.labelled("Link views").click();
    viewButton(view, "Board").click();
    await settle();
    expect(view.q('.backlog-card[aria-current="true"] .card-title').textContent).toBe("Beta medium not ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a snapshot patches cards in place, keeping the columns, focus and scroll
  it("keeps the columns, the other cards, scroll and focus when a snapshot moves a card", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Epic");
    const cells = view.all(".board-cell");
    const others = view.all(".backlog-card").filter((card) => card.querySelector(".card-title")!.textContent !== "Alpha low ready");
    const scroller = view.q(".board");
    scroller.scrollTop = 80;
    const moving = view.card("Alpha low ready")!;
    moving.focus();
    view.backlog.remoteChange(ticketId(view.backlog, "Alpha low ready"), { status: "in_progress" });
    await view.backlog.publish();
    await settle();
    expect(view.all(".board-cell")).toEqual(cells);
    for (const card of others) expect(card.isConnected).toBe(true);
    expect(columns(view).in_progress).toEqual(["Alpha low ready", "Beta in progress"]);
    expect(scroller.scrollTop).toBe(80);
    // The card is a new element in its new cell, and the focus followed its Ticket.
    expect((view.root.activeElement as HTMLElement).dataset.ticketId).toBe(ticketId(view.backlog, "Alpha low ready"));
  });
});

describe("Board drops", () => {
  const cell = (view: MountedBacklog, lane: string, status: string) =>
    view.q(`.board-cell[data-lane-value="${lane}"][data-status="${status}"]`);
  /** Each request with its payload, less the Ticket ID and base version. */
  const sent = (view: MountedBacklog) => view.backlog.requests().map((call) => [call.operation,
    Object.fromEntries(Object.entries(call.payload as Record<string, unknown>).filter(([name]) => name !== "ticketId" && name !== "baseVersion"))]);

  // Verifies: TEAM.SYS.BACKLOG-R08 — a drop on a priority lane sends one update with status and priority
  it("sends one ticket.update for a drop on another priority lane", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Priority");
    dragCard(view.card("Alpha low ready")!, cell(view, "high", "in_progress"));
    await settle();
    expect(sent(view)).toEqual([["backlog.ticket.update", { status: "in_progress", priority: "high" }]]);
    expect(cell(view, "high", "in_progress").textContent).toContain("Alpha low ready");
    expect(view.q(".backlog-undo-text").textContent).toMatch(/^Changed Status from Ready to In progress, Priority from Low to High on #/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — assignee and Epic lanes send the update first, then assign or move
  it("sends ticket.update then ticket.assign, or ticket.update then ticket.move, for assignee and Epic lanes", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Assignee");
    dragCard(view.card("Alpha low ready")!, cell(view, ALICE.principalId, "done"));
    await settle();
    expect(sent(view)).toEqual([
      ["backlog.ticket.update", { status: "done" }],
      ["backlog.ticket.assign", { assignee: ALICE.principalId }],
    ]);
    // Same status, other lane: only the lane's write.
    dragCard(view.card("Alpha low ready")!, cell(view, "", "done"));
    await settle();
    expect(sent(view).slice(2)).toEqual([["backlog.ticket.assign", { assignee: null }]]);

    view.choose("Lanes", "Lanes by Epic");
    dragCard(view.card("Alpha low ready")!, cell(view, BETA, "in_progress"));
    await settle();
    expect(sent(view).slice(3)).toEqual([
      ["backlog.ticket.update", { status: "in_progress" }],
      ["backlog.ticket.move", { epicId: BETA }],
    ]);
    expect(cell(view, BETA, "in_progress").textContent).toContain("Alpha low ready");
    // Each write is based on the version the one before it returned.
    const [update, move] = view.backlog.requests().slice(3).map((call) => call.payload as { baseVersion: string });
    expect(move!.baseVersion > update!.baseVersion).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08, TEAM.SYS.BACKLOG-R05 — a partial failure is reported and Undo reverts only what applied
  it("reports a move whose second write fails, and Undo reverts only the write that applied", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Assignee");
    view.backlog.refuseNext("backlog.ticket.assign", "backlog.assignee_invalid");
    const id = ticketId(view.backlog, "Alpha low ready");
    dragCard(view.card("Alpha low ready")!, cell(view, ALICE.principalId, "in_progress"));
    await settle();
    expect(sent(view)).toEqual([
      ["backlog.ticket.update", { status: "in_progress" }],
      ["backlog.ticket.assign", { assignee: ALICE.principalId }],
    ]);
    expect(view.backlog.tickets.get(id)).toMatchObject({ status: "in_progress", assignee: ZED.principalId });
    expect(view.q('[role="alert"]').hidden).toBe(false);
    expect(view.q('[role="alert"]').textContent).toBe(
      `Only part of the change to ${view.card("Alpha low ready")!.querySelector(".card-ref")!.textContent} was saved: `
      + "Assignee was not (Only a current Workspace Person can be assigned).");
    expect(view.q(".backlog-undo-text").textContent).toMatch(/^Changed Status from Ready to In progress on #/);
    expect(cell(view, ZED.principalId, "in_progress").textContent).toContain("Alpha low ready");

    view.q<HTMLButtonElement>(".backlog-undo-action").click();
    await settle();
    expect(sent(view).slice(2)).toEqual([["backlog.ticket.update", { status: "ready" }]]);
    expect(view.backlog.tickets.get(id)).toMatchObject({ status: "ready", assignee: ZED.principalId });
  });
});

describe("Board columns", () => {
  const column = (view: MountedBacklog, status: string) => view.q(`.board-column[data-status="${status}"]`);
  const shut = (view: MountedBacklog) => view.all(".board-column.is-collapsed").map((element) => element.dataset.status);

  // Verifies: TEAM.SYS.BACKLOG-R08, TEAM.SYS.BACKLOG-R07 — a column collapses to a strip, opens from it, and is remembered
  it("collapses a column to a strip with its icon, name and count, opens it from the strip, and remembers it", async () => {
    const view = await board();
    view.labelled("Collapse Done").click();
    expect(shut(view)).toEqual(["done"]);
    expect(column(view, "done").querySelector<HTMLElement>(".board-column-header")!.hidden).toBe(true);
    const strip = view.labelled("Open Done");
    expect(strip.hidden).toBe(false);
    expect(strip.textContent).toBe("Done1");
    // The status icon leads the strip, upright: only the name is turned.
    const label = strip.querySelector(".board-column-strip-label")!;
    expect(label.firstElementChild!.classList.contains("status-icon")).toBe(true);
    expect(label.firstElementChild!.classList.contains("status-done")).toBe(true);
    expect(backlogCss).toMatch(/\.board-column-strip-title \{[^}]*writing-mode: vertical-rl;/);
    expect(backlogCss).not.toMatch(/\.board-column-strip-label \{[^}]*writing-mode/);
    expect(view.root.activeElement).toBe(strip);
    // Its cells show no cards, and its track is narrow.
    const cell = view.q('.board-cell[data-status="done"]');
    expect(cell.classList.contains("is-collapsed")).toBe(true);
    expect(cell.querySelector<HTMLElement>(".card-list")!.hidden).toBe(true);
    expect(view.q(".board").style.getPropertyValue("--board-columns").split(" ").filter((track) => track === "2.5rem")).toHaveLength(1);
    // A new lane's cells are collapsed too.
    view.choose("Lanes", "Lanes by Epic");
    expect(view.all('.board-cell[data-status="done"]').every((element) => element.classList.contains("is-collapsed"))).toBe(true);

    await view.unmount();
    expect(view.backlog.remembered?.layout?.["board-col-done"]).toEqual({ width: 0, collapsed: true });
    const again = await board(view.backlog);
    expect(shut(again)).toEqual(["done"]);
    again.labelled("Open Done").click();
    expect(shut(again)).toEqual([]);
    expect(again.labelled("Open Done").hidden).toBe(true);
    expect(again.root.activeElement).toBe(again.labelled("Collapse Done"));
    expect(again.q('.board-cell[data-status="done"] .card-list').hidden).toBe(false);
    await again.unmount();
    expect(again.backlog.remembered?.layout?.["board-col-done"]).toEqual({ width: 0, collapsed: false });
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — each column holds its header and its cell in every lane; a collapsed column is one strip
  it("keeps each column one element with its header and its cell in every lane, and collapses it to one full-height strip", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Epic");
    // Each column holds its own header and its cells.
    for (const status of ["not_ready", "ready", "in_progress", "done", "cancelled"]) {
      const element = column(view, status);
      expect(element.querySelector(".board-column-header")).not.toBeNull();
      expect([...element.querySelectorAll<HTMLElement>(".board-cell")].map((cell) => [cell.dataset.status, cell.dataset.laneValue]))
        .toEqual([[status, ALPHA], [status, BETA]]);
    }
    // Each lane's cells share its row in every column, under the lane's header row.
    const rows = (value: string) => view.all(`.board-cell[data-lane-value="${value}"]`).map((cell) => cell.style.gridRow);
    expect(rows(ALPHA)).toEqual(Array(5).fill("3"));
    expect(rows(BETA)).toEqual(Array(5).fill("5"));
    expect(view.all(".board-lane").map((lane) => lane.style.gridRow)).toEqual(["2", "4"]);
    // A last, flexible row takes what a strip needs beyond the lanes, so a strip never grows the header row.
    expect(view.q(".board-grid").style.getPropertyValue("--board-rows")).toBe("auto auto auto auto auto 1fr var(--board-bottom)");
    // The columns line their rows up with the Board's, and a strip spans the column's full height.
    expect(backlogCss).toMatch(/\.board-column \{[^}]*grid-row: 1 \/ -1;[^}]*grid-template-rows: subgrid;/);
    expect(backlogCss).toMatch(/\.board-column-strip \{[^}]*grid-row: 1 \/ -1;/);
    // A strip is the Board's visible height and stays in view, whatever the cards or the scroll.
    expect(backlogCss).toMatch(/\.board \{[^}]*container-type: size;/);
    expect(backlogCss).toMatch(/\.board-column-strip \{[^}]*position: sticky;[^}]*height: calc\(100cqh - var\(--board-header-top\) - 1px\);/);

    const headers = () => view.all(".board-column-header").filter((header) => !header.hidden).map((header) => header.outerHTML);
    const before = headers().filter((html) => !html.includes('data-status="not_ready"'));
    view.labelled("Collapse Not ready").click();
    expect(shut(view)).toEqual(["not_ready"]);
    // The other headers are untouched, and nothing is added in a header row.
    expect(headers()).toEqual(before);
    const strip = view.labelled("Open Not ready");
    expect(strip.parentElement).toBe(column(view, "not_ready"));
    expect(column(view, "not_ready").querySelectorAll(".board-cell.is-collapsed")).toHaveLength(2);
    // The lane headers start at the first open column, so the strip is not crossed by a label.
    expect(view.q(".board-grid").style.getPropertyValue("--board-lane-start")).toBe("2");
    // The collapsed cells let the pointer through to the strip, so a click anywhere on it, over a lane
    // too, is the strip's own and opens the column; the cells are no click or drop target of their own.
    expect(backlogCss).toMatch(/\.board-cell\.is-collapsed \{[^}]*pointer-events: none;/);
    expect(backlogCss).not.toMatch(/\.board-cell\.is-collapsed \{[^}]*cursor:/);
    column(view, "not_ready").querySelector<HTMLElement>(".board-cell")!.click();
    expect(shut(view)).toEqual(["not_ready"]);
    strip.click();
    expect(shut(view)).toEqual([]);
    expect(view.q(".board-grid").style.getPropertyValue("--board-lane-start")).toBe("1");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the keyboard moves a card across lanes and columns in the new structure
  it("moves a card by keyboard to the next lane and column", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Epic");
    const card = view.card("Alpha low ready")!;
    card.focus();
    key(card, " ");
    key(card, "ArrowDown");
    key(card, "ArrowRight");
    expect(view.q(`.board-cell[data-lane-value="${BETA}"][data-status="in_progress"]`).classList.contains("is-drop-target")).toBe(true);
    key(card, " ");
    await settle();
    const moved = view.backlog.tickets.get(ticketId(view.backlog, "Alpha low ready"))!;
    expect([moved.status, moved.epicId]).toEqual(["in_progress", BETA]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the keyboard names a collapsed column's lane, so a move there still sets the lane's field
  it("moves a card by keyboard into a collapsed column's lane, setting the lane's field, and opens the column", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Epic");
    view.labelled("Collapse In progress").click();
    const card = view.card("Alpha low ready")!;
    card.focus();
    key(card, " ");
    key(card, "ArrowDown");
    key(card, "ArrowRight");
    const target = view.q(`.board-cell[data-lane-value="${BETA}"][data-status="in_progress"]`);
    expect(target.classList.contains("is-collapsed")).toBe(true);
    expect(view.all(".is-drop-target")).toEqual([target]);
    expect(view.q(".backlog-live").textContent).toBe("In progress · beta");
    key(card, " ");
    await settle();
    expect(shut(view)).toEqual([]);
    const moved = view.backlog.tickets.get(ticketId(view.backlog, "Alpha low ready"))!;
    expect([moved.status, moved.epicId]).toEqual(["in_progress", BETA]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a drop on a collapsed column, by pointer or keyboard, opens it and moves the card
  it("opens a collapsed column when a card is dropped on it, by pointer or by keyboard", async () => {
    const view = await board();
    view.labelled("Collapse Done").click();
    dragCard(view.card("Alpha low ready")!, view.q('.board-cell[data-status="done"]'));
    await settle();
    expect(shut(view)).toEqual([]);
    expect(view.backlog.tickets.get(ticketId(view.backlog, "Alpha low ready"))!.status).toBe("done");

    view.labelled("Collapse In progress").click();
    const card = view.card("Alpha high ready")!;
    card.focus();
    key(card, " ");
    key(card, "ArrowRight");
    expect(view.q('.board-cell[data-status="in_progress"]').classList.contains("is-drop-target")).toBe(true);
    key(card, " ");
    await settle();
    expect(shut(view)).toEqual([]);
    expect(view.backlog.tickets.get(ticketId(view.backlog, "Alpha high ready"))!.status).toBe("in_progress");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07, TEAM.SYS.BACKLOG-R08 — collapsing or opening a column leaves the Ticket Panel as the Person left it
  it("keeps a Ticket Panel the Person collapsed collapsed when a column collapses or opens, including by a drop", async () => {
    const view = await board();
    await view.select("Alpha low ready");
    const ticketPanel = view.panel("board-ticket");
    expect(ticketPanel.dataset.collapsed).toBe("false");
    ticketPanel.querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    expect(ticketPanel.dataset.collapsed).toBe("true");
    view.labelled("Collapse Done").click();
    await settle();
    expect(shut(view)).toEqual(["done"]);
    expect(ticketPanel.dataset.collapsed).toBe("true");
    view.labelled("Open Done").click();
    await settle();
    expect(shut(view)).toEqual([]);
    expect(ticketPanel.dataset.collapsed).toBe("true");
    view.labelled("Collapse Done").click();
    dragCard(view.card("Alpha high ready")!, view.q('.board-cell[data-status="done"]'));
    await settle();
    expect(shut(view)).toEqual([]);
    expect(view.backlog.tickets.get(ticketId(view.backlog, "Alpha high ready"))!.status).toBe("done");
    expect(ticketPanel.dataset.collapsed).toBe("true");
    await view.unmount();
    expect(view.backlog.remembered?.layout?.["board-ticket"]?.collapsed).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a column's + creates a Ticket with that status in the chosen Epic, opened in the Ticket Panel
  it("creates a Ticket with the column's status in the chosen Epic, and opens it in the Ticket Panel", async () => {
    const view = await board();
    view.chooseEpic("Alpha");
    view.labelled("New Ticket in In progress").click();
    const form = column(view, "in_progress").querySelector<HTMLFormElement>(".board-column-create .ticket-create")!;
    expect(form).not.toBeNull();
    // The form drops down from its column's header, under the +, and is in no lane's cell.
    expect(form.closest(".board-column-header")).toBe(column(view, "in_progress").querySelector(".board-column-header"));
    expect(form.closest(".board-cell")).toBeNull();
    expect(view.all(".ticket-create")).toHaveLength(1);
    expect(form.querySelector<HTMLElement>(".ticket-create-epic")!.hidden).toBe(true);
    const input = view.labelled<HTMLInputElement>("New Ticket title in Alpha");
    expect(view.root.activeElement).toBe(input);
    view.type(input, "Started at once");
    form.requestSubmit();
    await settle();
    expect(view.backlog.requests().at(-1)).toMatchObject({ operation: "backlog.ticket.create",
      payload: { epicId: ALPHA, title: "Started at once", status: "in_progress" } });
    expect(view.q(".ticket-create")).toBeNull();
    expect(view.panel("board-ticket").dataset.collapsed).toBe("false");
    expect(view.q(".board-ticket .ticket-detail-title").textContent).toBe("Started at once");
    expect(columns(view).in_progress).toContain("Started at once");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a column's New Ticket opens empty after a Ticket was created
  it("opens a column's New Ticket empty after a create, so Enter creates no second Ticket", async () => {
    const view = await board();
    view.chooseEpic("Alpha");
    view.labelled("New Ticket in Ready").click();
    view.type(view.labelled<HTMLInputElement>("New Ticket title in Alpha"), "Only once");
    view.q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    view.labelled("New Ticket in Ready").click();
    expect(view.labelled<HTMLInputElement>("New Ticket title in Alpha").value).toBe("");
    view.q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(view.backlog.requests().filter((request) => request.operation === "backlog.ticket.create")).toHaveLength(1);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — under All Epics a column's + asks for the Epic; Cancel or Escape returns the focus
  it("asks for the Epic under All Epics, and Cancel or Escape returns the focus to the column's +", async () => {
    const view = await board();
    view.labelled("New Ticket in Done").click();
    const epic = view.labelled("Epic for the new Ticket");
    expect(view.root.activeElement).toBe(epic);
    const input = view.labelled<HTMLInputElement>("New Ticket title");
    view.type(input, "Somewhere");
    view.q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(view.backlog.requests()).toEqual([]);
    expect(epic.getAttribute("aria-invalid")).toBe("true");
    view.choose("Epic for the new Ticket", "beta");
    view.q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(view.backlog.requests().at(-1)).toMatchObject({ operation: "backlog.ticket.create",
      payload: { epicId: BETA, title: "Somewhere", status: "done" } });

    view.labelled("New Ticket in Ready").click();
    expect(view.labelled("New Ticket in Ready").getAttribute("aria-expanded")).toBe("true");
    view.q(".ticket-create").querySelector<HTMLButtonElement>('[aria-label="Cancel"]')!.click();
    expect(view.q(".ticket-create")).toBeNull();
    expect(view.root.activeElement).toBe(view.labelled("New Ticket in Ready"));

    // Escape closes the drop-down like Cancel; in the open Epic picker it closes only the picker.
    view.labelled("New Ticket in Ready").click();
    const picker = view.labelled("Epic for the new Ticket");
    picker.click();
    expect(picker.getAttribute("aria-expanded")).toBe("true");
    key(picker, "Escape");
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    expect(view.q(".ticket-create")).not.toBeNull();
    key(view.labelled<HTMLInputElement>("New Ticket title"), "Escape");
    expect(view.q(".ticket-create")).toBeNull();
    expect(view.root.activeElement).toBe(view.labelled("New Ticket in Ready"));
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a column's New Ticket works when the Board shows no lanes
  it("offers a column's New Ticket from its header when no lane is shown, without changing the Board's rows", async () => {
    const view = await board(createFakeBacklog({ epics: seed().epics }));
    view.choose("Lanes", "Lanes by Epic");
    expect(view.all(".board-lane")).toHaveLength(0);
    expect(view.all(".board-cell")).toHaveLength(0);
    const rows = view.q(".board-grid").style.getPropertyValue("--board-rows");
    view.labelled("New Ticket in Ready").click();
    const header = column(view, "ready").querySelector(".board-column-header")!;
    const form = view.q<HTMLFormElement>(".ticket-create");
    expect(form.closest(".board-column-header")).toBe(header);
    expect(view.q(".board-grid").style.getPropertyValue("--board-rows")).toBe(rows);
    // With no lanes, only the header row and the flexible row a collapsed strip grows into.
    expect(rows).toBe("auto 1fr var(--board-bottom)");
    // It drops down over the Board, so it takes no grid row and never grows the header.
    expect(backlogCss).toMatch(/\.board-column-create \{[^}]*position: absolute;[^}]*top: 100%;/);
    expect(view.root.activeElement).toBe(view.labelled("Epic for the new Ticket"));
    view.choose("Epic for the new Ticket", "Alpha");
    view.type(view.labelled<HTMLInputElement>("New Ticket title"), "The first one");
    form.requestSubmit();
    await settle();
    expect(view.backlog.requests().at(-1)).toMatchObject({ operation: "backlog.ticket.create",
      payload: { epicId: ALPHA, title: "The first one", status: "ready" } });
    expect(lanes(view)).toEqual([["Alpha", "1", ["The first one"]]]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a snapshot that adds or reorders lanes keeps what the Person is typing
  it("keeps the focus and caret in a column's New Ticket when a snapshot adds a lane before the others", async () => {
    const backlog = createFakeBacklog({ epics: seed().epics, tickets: [
      { epicId: ALPHA, title: "Zed's", status: "ready", assignee: ZED.principalId },
      { epicId: ALPHA, title: "Zed's too", status: "done", assignee: ZED.principalId },
    ] });
    const view = await board(backlog);
    view.chooseEpic("Alpha");
    view.choose("Lanes", "Lanes by Assignee");
    view.labelled("New Ticket in In progress").click();
    const form = view.q<HTMLFormElement>(".ticket-create");
    const input = view.labelled<HTMLInputElement>("New Ticket title in Alpha");
    view.type(input, "Half typed");
    input.setSelectionRange(2, 4);
    backlog.remoteChange(ticketId(backlog, "Zed's"), { assignee: ALICE.principalId });
    await backlog.publish();
    await settle();
    expect(lanes(view).map(([label]) => label)).toEqual(["Alice", "Zed"]);
    expect(view.q(".ticket-create")).toBe(form);
    expect(form.closest(".board-column-header")).toBe(column(view, "in_progress").querySelector(".board-column-header"));
    expect(view.root.activeElement).toBe(input);
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["Half typed", 2, 4]);
    // The lane that went first goes again; the form stays where it is.
    backlog.remoteChange(ticketId(backlog, "Zed's"), { assignee: ZED.principalId });
    await backlog.publish();
    await settle();
    expect(lanes(view).map(([label]) => label)).toEqual(["Zed"]);
    expect(view.root.activeElement).toBe(input);
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["Half typed", 2, 4]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — with no lanes, a drop on a collapsed column's name targets its strip
  it("moves a card dropped on a collapsed column's name with no lanes, and opens the column", async () => {
    const view = await board();
    view.labelled("Collapse Done").click();
    dragCard(view.card("Alpha low ready")!, view.labelled("Open Done").querySelector(".board-column-strip-title"));
    await settle();
    expect(shut(view)).toEqual([]);
    expect(view.backlog.tickets.get(ticketId(view.backlog, "Alpha low ready"))!.status).toBe("done");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a collapsed column shows no lanes, so a pointer drop anywhere on it changes only the status
  it.each([
    ["Lanes by Epic", "name", "Beta high ready", "cancelled"],
    ["Lanes by Assignee", "name", "Alpha low ready", "not_ready"],
    ["Lanes by Priority", "name", "Beta in progress", "done"],
    ["Lanes by Epic", "other lane's cell", "Beta high ready", "cancelled"],
    ["Lanes by Assignee", "other lane's cell", "Alpha low ready", "not_ready"],
    ["Lanes by Priority", "other lane's cell", "Beta in progress", "done"],
  ] as const)("keeps a card's lane field when it is dropped on a collapsed column, %s, on its %s", async (lanesBy, where, title, status) => {
    const view = await board();
    view.choose("Lanes", lanesBy);
    const label = view.q(`.board-column[data-status="${status}"] .board-column-title`).textContent!;
    const own = view.card(title)!.closest<HTMLElement>(".board-cell")!.dataset.laneValue;
    view.labelled(`Collapse ${label}`).click();
    const id = ticketId(view.backlog, title);
    const before = { ...view.backlog.tickets.get(id)! };
    const card = view.card(title)!;
    const strip = view.labelled(`Open ${label}`);
    // A collapsed cell in another lane's row, where the pointer lands on the strip in a real engine.
    const other = view.all(`.board-cell.is-collapsed[data-status="${status}"]`).find((cell) => cell.dataset.laneValue !== own)!;
    expect(other).toBeDefined();
    pointAt(card.getRootNode() as ShadowRoot, where === "name" ? strip.querySelector(".board-column-strip-title") : other);
    pointer(card, "pointerdown", 10, 10);
    pointer(card, "pointermove", 20, 30);
    pointer(card, "pointermove", 40, 60);
    // The whole strip is highlighted: it stands for the column, not for a lane.
    expect(view.all(".is-drop-target")).toEqual([strip]);
    pointer(card, "pointerup", 40, 60);
    card.click();
    await settle();
    expect(shut(view)).toEqual([]);
    const moved = view.backlog.tickets.get(id)!;
    expect([moved.status, moved.epicId, moved.assignee, moved.priority]).toEqual([status, before.epicId, before.assignee, before.priority]);
    // One write, of the status alone: no priority, assign or move.
    expect(view.backlog.requests().filter((call) => call.operation.startsWith("backlog.ticket.")).map((call) => [call.operation, call.payload]))
      .toEqual([["backlog.ticket.update", { ticketId: id, baseVersion: before.version, status }]]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a closed first lane (an archived Epic shown) does not refuse a drop on a collapsed column
  it.each(["count", "archived lane's cell"] as const)("takes a drop on a collapsed column when the first lane is an archived Epic's, on its %s", async (where) => {
    const OLD = recordId(3);
    const { epics, tickets } = seed();
    const backlog = createFakeBacklog({
      epics: [...epics, { epicId: OLD, title: "Aardvark", archived: true, createdOrder: order(3) }],
      tickets: [...tickets, { epicId: OLD, title: "Aardvark done", priority: "low" as const, status: "done" as const }],
    });
    const view = await board(backlog);
    view.labelled("Show archived").click();
    await settle();
    view.choose("Lanes", "Lanes by Epic");
    expect(lanes(view)[0]![0]).toBe("Aardvark (archived)");
    view.labelled("Collapse Cancelled").click();
    const card = view.card("Beta high ready")!;
    const strip = view.labelled("Open Cancelled");
    const archived = view.q(`.board-cell.is-collapsed[data-status="cancelled"][data-lane-value="${OLD}"]`);
    pointAt(card.getRootNode() as ShadowRoot, where === "count" ? strip.querySelector(".board-count") : archived);
    pointer(card, "pointerdown", 10, 10);
    pointer(card, "pointermove", 20, 30);
    pointer(card, "pointermove", 40, 60);
    expect(view.all(".is-drop-target")).toEqual([strip]);
    pointer(card, "pointerup", 40, 60);
    card.click();
    await settle();
    expect(shut(view)).toEqual([]);
    const moved = backlog.tickets.get(ticketId(backlog, "Beta high ready"))!;
    expect([moved.status, moved.epicId]).toEqual(["cancelled", BETA]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a focused card never scrolls in under the sticky column headers
  it("keeps focused cards clear of the sticky column headers, with one offset for the header and the strip", () => {
    // The offset is on the cards: on the Board it would scroll the Board whenever a header control got the focus.
    expect(backlogCss).not.toMatch(/\.board \{[^}]*scroll-padding/);
    expect(backlogCss).toMatch(/\.board \{[^}]*--board-header-height: calc\(var\(--board-header-top\) \+ [^;]+\);/);
    expect(backlogCss).toMatch(/\.board \.backlog-card \{[^}]*scroll-margin-top: var\(--board-header-height\);/);
    expect(backlogCss).toMatch(/\.board-column-header \{[^}]*padding: var\(--board-header-top\) /);
    expect(backlogCss).toMatch(/\.board-column-strip \{[^}]*margin-top: var\(--board-header-top\);/);
  });
});

describe("Archive and Restore in the Ticket pane", () => {
  // Verifies: TEAM.SYS.BACKLOG-R02 — the Ticket pane archives and restores the shown Ticket
  it("archives the shown Ticket from its pane, and restores it", async () => {
    const view = await board();
    await view.select("Alpha low ready");
    const id = ticketId(view.backlog, "Alpha low ready");
    const listed = view.backlog.tickets.get(id)!.version;
    view.labelled("Archive Ticket").click();
    await settle();
    expect(view.backlog.requests().at(-1)).toEqual({ operation: "backlog.ticket.archive", payload: { ticketId: id, baseVersion: listed } });
    expect(view.backlog.tickets.get(id)!.archived).toBe(true);
    expect(view.q(".ticket-archived-note").hidden).toBe(false);
    const restore = view.labelled("Restore Ticket");
    expect(restore).not.toBeNull();
    const archived = view.backlog.tickets.get(id)!.version;
    restore.click();
    await settle();
    expect(view.backlog.requests().at(-1)).toEqual({ operation: "backlog.ticket.restore", payload: { ticketId: id, baseVersion: archived } });
    expect(view.backlog.tickets.get(id)!.archived).toBe(false);
    expect(view.labelled("Archive Ticket")).not.toBeNull();
    // Not offered while editing.
    view.detailButton("Edit Ticket")!.click();
    expect(view.labelled("Archive Ticket").hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R02, TEAM.SYS.BACKLOG-R05 — Archive right after a field change waits for it, and is not refused as stale
  it("archives the shown Ticket after a field change still saving, on the version that change produced", async () => {
    const view = await board();
    await view.select("Alpha low ready");
    const id = ticketId(view.backlog, "Alpha low ready");
    const release = view.backlog.hold();
    view.choose("Status", "Done");
    await settle();
    view.labelled("Archive Ticket").click();
    await settle();
    release();
    await settle();
    const [update, archive] = view.backlog.requests();
    expect(update).toMatchObject({ operation: "backlog.ticket.update", payload: { status: "done" } });
    expect(archive).toMatchObject({ operation: "backlog.ticket.archive", payload: { ticketId: id } });
    expect(view.backlog.tickets.get(id)).toMatchObject({ status: "done", archived: true });
    expect(view.q('[role="alert"]').hidden).toBe(true);
  });
});
