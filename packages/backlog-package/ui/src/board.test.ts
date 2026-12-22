// @vitest-environment happy-dom

import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardView } from "./board";
import type { BacklogContract } from "./contract.generated";
import { BacklogController } from "./controller";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";
import { backlogMounts, settle } from "./test-support/mount-backlog";
import type { MountedBacklog } from "./test-support/mount-backlog";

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

/** Each lane's label, count and card titles. */
function lanes(view: MountedBacklog): [string, string, string[]][] {
  return view.all(".board-lane").map((lane) => [
    lane.querySelector(".board-lane-title")!.textContent!, lane.querySelector(".board-count")!.textContent!,
    [...lane.querySelectorAll(".card-title")].map((title) => title.textContent!),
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
    expect(view.q(".board-lane-header").hidden).toBe(true);

    view.choose("Lanes", "Lanes by Epic");
    expect(lanes(view)).toEqual([
      ["Alpha", "3", ["Alpha high ready", "Alpha low ready", "Alpha high done"]],
      ["beta", "4", ["Beta medium not ready", "Beta high ready", "Beta in progress", "Beta cancelled"]],
    ]);
    expect(view.all(".board-lane-header").every((header) => !header.hidden)).toBe(true);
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
    const cell = view.q('.board-lane[data-lane-value="low"] .board-cell[data-status="in_progress"]');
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
