// @vitest-environment happy-dom

import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardView } from "./board";
import backlogCss from "./styles.css?raw";
import type { BacklogContract } from "./contract.generated";
import { BacklogController } from "./controller";
import type { Lanes } from "./controller";
import { REMEMBER_DELAY_MS } from "./remembered";
import { TicketView } from "./ticket-view";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";
import { backlogMounts, settle } from "./test-support/mount-backlog";
import type { MountedBacklog } from "./test-support/mount-backlog";
import { dragCard, key, pointAt, pointer } from "./test-support/pointer";

const ALPHA = recordId(1);
const BETA = recordId(2);
const ALICE = { principalId: "a".repeat(64), identity: "1".repeat(64), kind: "person" as const, name: "Alice", fingerprint: "111111111111" };

function seed() {
  return {
    epics: [
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
      { epicId: BETA, title: "Beta", archived: false, createdOrder: order(2) },
    ],
    tickets: [
      { epicId: ALPHA, title: "Alpha low ready", priority: "low" as const, status: "ready" as const },
      { epicId: ALPHA, title: "Alpha high done", priority: "high" as const, status: "done" as const, assignee: ALICE.principalId },
      { epicId: BETA, title: "Beta medium in progress", priority: "medium" as const, status: "in_progress" as const },
    ],
  };
}

const ticketId = (backlog: FakeBacklog, title: string) => [...backlog.tickets.values()].find((ticket) => ticket.title === title)!.ticketId;

const FORMER = "f".repeat(64);

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A view built straight on a controller, in a ShadowRoot as a Package mounts, with `moveCard` spied. */
function build(kind: "board" | "ticket", lanes: Lanes = "none") {
  vi.useFakeTimers();
  const backlog = createFakeBacklog(seed());
  let view: BoardView | TicketView | null = null;
  const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => view?.render());
  controller.applySnapshot(backlog.snapshot());
  controller.setLanes(lanes);
  const host = document.createElement("div");
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  const inner = document.createElement("div");
  root.append(inner);
  const shown = kind === "board" ? new BoardView(inner, controller, () => undefined) : new TicketView(inner, controller, () => undefined);
  view = shown;
  shown.render();
  const moveCard = vi.spyOn(controller, "moveCard").mockResolvedValue(true);
  const card = (title: string) => shown.card(ticketId(backlog, title))!;
  const cell = (status: string, lane = "") => root.querySelector<HTMLElement>(`.board-cell[data-status="${status}"][data-lane-value="${lane}"]`)!;
  return { backlog, controller, root, view: shown, moveCard, card, cell };
}

describe("Pointer drag", () => {
  // Verifies: TEAM.SYS.BACKLOG-R08 — pressing a card to drag it selects no text; a click still focuses and selects
  it("selects no text from a press on a card until the drag ends, and a click still focuses and selects", () => {
    const { root, controller, card, cell } = build("board");
    const moving = card("Alpha low ready");
    const select = (target: Element) => {
      const event = new Event("selectstart", { bubbles: true, cancelable: true, composed: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    pointAt(root, cell("done"));
    pointer(moving, "pointerdown", 10, 10);
    expect(select(moving)).toBe(true);
    pointer(moving, "pointermove", 40, 60);
    expect(root.querySelector(".backlog-drag-preview")).not.toBeNull();
    expect(select(cell("done"))).toBe(true);
    pointer(moving, "pointerup", 40, 60);
    // After the drag, and for a press elsewhere, text can be selected again.
    expect(select(moving)).toBe(false);
    const other = root.querySelector<HTMLElement>(".board-column-title")!;
    pointer(moving, "pointerdown", 10, 10);
    pointer(other, "pointerdown", 10, 10);
    expect(select(other)).toBe(false);
    // A click on a card still focuses it and selects its Ticket.
    const clicked = card("Alpha high done");
    clicked.focus();
    clicked.click();
    expect(root.activeElement).toBe(clicked);
    expect(controller.state.selectedTicketId).toBe(clicked.dataset.ticketId);
    expect(/^\.backlog-card \{([^}]*)\}/m.exec(backlogCss)?.[1]).toMatch(/(^|[ ;])user-select:\s*none/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a press that moves less than the threshold is a click and selects
  it("treats a press below the threshold as a click that selects", () => {
    const { root, controller, moveCard, card, cell } = build("board");
    const moving = card("Alpha low ready");
    pointAt(root, cell("done"));
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 12, 13);
    pointer(moving, "pointerup", 12, 13);
    moving.click();
    expect(root.querySelector(".backlog-drag-preview")).toBeNull();
    expect(moveCard).not.toHaveBeenCalled();
    expect(controller.state.selectedTicketId).toBe(moving.dataset.ticketId);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a drag onto another column moves the card to that status
  it("drags a card onto another column with a preview and a highlighted target, without selecting it", () => {
    const { root, controller, moveCard, card, cell } = build("board");
    const moving = card("Alpha low ready");
    pointAt(root, cell("done").querySelector(".backlog-card"));
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 20, 30);
    const preview = root.querySelector<HTMLElement>(".backlog-drag-preview")!;
    expect(preview).not.toBeNull();
    expect(preview.getAttribute("aria-hidden")).toBe("true");
    expect(preview.hasAttribute("data-ticket-id")).toBe(false);
    expect(moving.classList.contains("is-dragging")).toBe(true);
    expect(cell("done").classList.contains("is-drop-target")).toBe(true);
    pointer(moving, "pointerup", 20, 30);
    moving.click();
    expect(moveCard).toHaveBeenCalledExactlyOnceWith(moving.dataset.ticketId, { status: "done" });
    expect(root.querySelector(".backlog-drag-preview")).toBeNull();
    expect(root.querySelector(".is-drop-target")).toBeNull();
    expect(moving.classList.contains("is-dragging")).toBe(false);
    // The click after the drag does not select; a later click does.
    expect(controller.state.selectedTicketId).toBeNull();
    vi.advanceTimersByTime(0);
    moving.click();
    expect(controller.state.selectedTicketId).toBe(moving.dataset.ticketId);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a drop on another lane adds the lane's field
  it("adds the lane field when the card is dropped on another lane", () => {
    const { moveCard, card, cell } = build("board", "assignee");
    const moving = card("Alpha low ready");
    dragCard(moving, cell("in_progress", ALICE.principalId));
    expect(moveCard).toHaveBeenCalledExactlyOnceWith(moving.dataset.ticketId,
      { status: "in_progress", lane: { kind: "assignee", value: ALICE.principalId } });
    moveCard.mockClear();
    // Unassigned is the lane value `null`.
    const assigned = card("Alpha high done");
    dragCard(assigned, cell("done", ""));
    expect(moveCard).toHaveBeenCalledExactlyOnceWith(assigned.dataset.ticketId, { status: "done", lane: { kind: "assignee", value: null } });
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a drop where the card already is does nothing
  it("does nothing when the card is dropped on its own cell or outside any cell", () => {
    const { root, moveCard, card, cell, backlog } = build("board", "priority");
    const moving = card("Alpha low ready");
    dragCard(moving, cell("ready", "low"));
    dragCard(moving, root.querySelector(".board-column-header"));
    dragCard(moving, null);
    expect(moveCard).not.toHaveBeenCalled();
    expect(backlog.requests()).toEqual([]);
    expect(root.querySelector(".backlog-drag-preview")).toBeNull();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — Escape and pointercancel cancel a drag
  it("cancels a drag on Escape and on pointercancel", () => {
    const { root, moveCard, card, cell } = build("board");
    const moving = card("Alpha low ready");
    pointAt(root, cell("done"));
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 30, 30);
    const escape = key(moving, "Escape");
    expect(escape.defaultPrevented).toBe(true);
    expect(root.querySelector(".backlog-drag-preview")).toBeNull();
    expect(root.querySelector(".is-drop-target")).toBeNull();
    pointer(moving, "pointerup", 30, 30);

    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 30, 30);
    expect(root.querySelector(".backlog-drag-preview")).not.toBeNull();
    pointer(moving, "pointercancel", 30, 30);
    expect(root.querySelector(".backlog-drag-preview")).toBeNull();
    expect(moving.classList.contains("is-dragging")).toBe(false);
    pointer(moving, "pointerup", 30, 30);
    expect(moveCard).not.toHaveBeenCalled();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a lost pointer capture ends the drag with no move
  it("ends the drag with no move when the pointer capture is lost", () => {
    const { root, controller, moveCard, card, cell } = build("board");
    const moving = card("Alpha low ready");
    pointAt(root, cell("done"));
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 30, 30);
    expect(root.querySelector(".backlog-drag-preview")).not.toBeNull();
    // A card removed while captured loses the capture at the document.
    document.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 }));
    expect(root.querySelector(".backlog-drag-preview")).toBeNull();
    expect(root.querySelector(".is-drop-target")).toBeNull();
    expect(moving.classList.contains("is-dragging")).toBe(false);
    // A later release over a cell, and its click, move nothing.
    pointer(cell("done"), "pointerup", 30, 30);
    expect(moveCard).not.toHaveBeenCalled();
    moving.click();
    expect(controller.state.selectedTicketId).toBe(moving.dataset.ticketId);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — closed lanes (an archived Epic, a former member) take no other card
  it("neither highlights nor drops on an archived Epic's lane or a former member's lane", () => {
    const epics = build("board", "epic");
    epics.backlog.epics.get(BETA)!.archived = true;
    epics.controller.toggleArchived();
    epics.controller.applySnapshot(epics.backlog.snapshot());
    const moving = epics.card("Alpha low ready");
    pointAt(epics.root, epics.cell("ready", BETA));
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 30, 30);
    expect(epics.root.querySelector(".is-drop-target")).toBeNull();
    pointer(moving, "pointerup", 30, 30);
    expect(epics.moveCard).not.toHaveBeenCalled();
    // A card already in the closed lane may still change status there.
    dragCard(epics.card("Beta medium in progress"), epics.cell("done", BETA));
    expect(epics.moveCard).toHaveBeenCalledExactlyOnceWith(expect.any(String), { status: "done", lane: { kind: "epic", value: BETA } });
    document.body.replaceChildren();

    const people = build("board", "assignee");
    people.backlog.remoteChange(ticketId(people.backlog, "Beta medium in progress"), { assignee: FORMER });
    people.controller.applySnapshot(people.backlog.snapshot());
    people.controller.applyNames({ available: true, cursor: "1", principals: [ALICE] });
    dragCard(people.card("Alpha low ready"), people.cell("ready", FORMER));
    expect(people.moveCard).not.toHaveBeenCalled();
    dragCard(people.card("Alpha low ready"), people.cell("ready", ALICE.principalId));
    expect(people.moveCard).toHaveBeenCalledTimes(1);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — disposing the view ends a drag and removes the listeners
  it("removes the drag and its listeners on dispose", () => {
    const { root, view, moveCard, card, cell } = build("board");
    const moving = card("Alpha low ready");
    const panels = root.querySelector<HTMLElement>(".cloudless-panels")!;
    const removed = vi.spyOn(document, "removeEventListener");
    pointAt(root, cell("done"));
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 30, 30);
    view.dispose();
    expect(removed).toHaveBeenCalledWith("keydown", expect.any(Function), true);
    expect(root.querySelector(".backlog-drag-preview")).toBeNull();
    expect(root.querySelector(".backlog-live")).toBeNull();
    // The listeners are gone: the same element no longer starts or ends a drag.
    root.append(panels);
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 30, 30);
    pointer(moving, "pointerup", 30, 30);
    expect(panels.querySelector(".backlog-drag-preview")).toBeNull();
    expect(moveCard).not.toHaveBeenCalled();
    expect(key(moving, " ").defaultPrevented).toBe(false);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — in the Ticket view, a column strip is a drop target and opens on drop
  it("drops a card on a Ticket-view column strip, which changes its status and opens that column", async () => {
    const { root, moveCard, card } = build("ticket");
    const panel = (id: string) => root.querySelector<HTMLElement>(`.cloudless-panel-side[data-panel-id="${id}"]`)!;
    expect(panel("col-ready").dataset.collapsed).toBe("false");
    const moving = card("Alpha low ready");
    const strip = panel("col-in-progress").querySelector<HTMLElement>(".cloudless-panel-strip")!;
    pointAt(root, strip);
    pointer(moving, "pointerdown", 10, 10);
    pointer(moving, "pointermove", 30, 30);
    expect(strip.classList.contains("is-drop-target")).toBe(true);
    pointer(moving, "pointerup", 30, 30);
    await settle();
    expect(moveCard).toHaveBeenCalledExactlyOnceWith(moving.dataset.ticketId, { status: "in_progress" });
    expect(panel("col-in-progress").dataset.collapsed).toBe("false");
    expect(panel("col-ready").dataset.collapsed).toBe("true");
    // The open column itself is a target too; its own column does nothing.
    dragCard(moving, panel("col-ready"));
    expect(moveCard).toHaveBeenCalledTimes(1);
  });
});

const { mounted } = backlogMounts();

async function mountedBoard(view: "board" | "ticket" = "board") {
  vi.useFakeTimers();
  const backlog = createFakeBacklog(seed());
  const shown = await mounted(backlog);
  await backlog.fake.emit("backlog.names", { available: true, cursor: "1", principals: [ALICE] });
  await settle();
  if (view === "ticket") {
    shown.all<HTMLButtonElement>(".backlog-view-button").find((b) => b.textContent === "Ticket")!.click();
    await settle();
  }
  return shown;
}

const live = (view: MountedBacklog) => view.q(".backlog-live").textContent;
const focusedTitle = (view: MountedBacklog) => (view.root.activeElement as HTMLElement | null)?.querySelector(".card-title")?.textContent;
const ref = (view: MountedBacklog, title: string) => view.card(title)!.querySelector(".card-ref")!.textContent!;
const updates = (view: MountedBacklog) => view.backlog.requests().map((call) => [call.operation, call.payload]);

describe("Keyboard pick up and drop", () => {
  // Verifies: TEAM.SYS.BACKLOG-R08 — Space picks up, arrows move between columns, Space drops, with announcements
  it("picks a card up with Space, moves it between columns with the arrows and drops it with Space", async () => {
    const view = await mountedBoard();
    const moving = view.card("Alpha low ready")!;
    const id = moving.dataset.ticketId!;
    moving.focus();
    expect(key(moving, " ").defaultPrevented).toBe(true);
    expect(moving.classList.contains("is-picked-up")).toBe(true);
    expect(view.q(".backlog-live").getAttribute("aria-live")).toBe("polite");
    expect(live(view)).toContain(`Picked up ${ref(view, "Alpha low ready")}.`);
    // Space picks up; it does not select.
    expect(view.current()).toBeNull();

    key(moving, "ArrowRight");
    expect(live(view)).toBe("In progress");
    expect(view.q('.board-cell[data-status="in_progress"]').classList.contains("is-drop-target")).toBe(true);
    key(moving, "ArrowRight");
    expect(live(view)).toBe("Done");
    key(moving, "ArrowLeft");
    key(moving, "ArrowLeft");
    expect(live(view)).toBe("Ready, where it is now.");
    key(moving, "ArrowLeft");
    expect(live(view)).toBe("Not ready");
    key(moving, "ArrowLeft");
    expect(live(view)).toBe("Not ready");
    // One lane: up and down stay.
    key(moving, "ArrowDown");
    expect(live(view)).toBe("Not ready");
    expect(view.all(".is-drop-target").map((cell) => cell.dataset.status)).toEqual(["not_ready"]);

    key(moving, " ");
    expect(live(view)).toBe("Moved to Not ready.");
    await settle();
    expect(updates(view)).toEqual([["backlog.ticket.update", expect.objectContaining({ ticketId: id, status: "not_ready" })]]);
    expect(view.q('.board-cell[data-status="not_ready"]').textContent).toContain("Alpha low ready");
    expect(view.all(".is-picked-up, .is-drop-target")).toEqual([]);
    expect(focusedTitle(view)).toBe("Alpha low ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — Up and Down move between lanes; the drop adds the lane's field
  it("moves between lanes with Up and Down", async () => {
    const view = await mountedBoard();
    view.choose("Lanes", "Lanes by Priority");
    const moving = view.card("Alpha low ready")!;
    moving.focus();
    key(moving, " ");
    key(moving, "ArrowUp");
    expect(live(view)).toBe("Ready · Medium");
    key(moving, "ArrowUp");
    key(moving, "ArrowRight");
    expect(live(view)).toBe("In progress · High");
    key(moving, " ");
    await settle();
    expect(updates(view)).toEqual([["backlog.ticket.update", expect.objectContaining({ status: "in_progress", priority: "high" })]]);
    expect(focusedTitle(view)).toBe("Alpha low ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — Escape cancels, and so does dropping where the card is
  it("cancels with Escape or a drop in place, and writes nothing", async () => {
    const view = await mountedBoard();
    const moving = view.card("Alpha low ready")!;
    moving.focus();
    key(moving, " ");
    key(moving, "ArrowRight");
    const escape = key(moving, "Escape");
    expect(escape.defaultPrevented).toBe(true);
    expect(live(view)).toBe("Cancelled.");
    expect(view.all(".is-picked-up, .is-drop-target")).toEqual([]);
    // Arrows are free again.
    expect(key(moving, "ArrowRight").defaultPrevented).toBe(false);

    key(moving, " ");
    key(moving, " ");
    expect(live(view)).toBe("Cancelled.");
    await settle();
    expect(view.backlog.requests()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — Up and Down pass over closed lanes
  it("skips an archived Epic's lane and a former member's lane with Up and Down", () => {
    const people = build("board", "assignee");
    const root = people.root;
    const announced = () => root.querySelector(".backlog-live")!.textContent;
    people.backlog.remoteChange(ticketId(people.backlog, "Beta medium in progress"), { assignee: FORMER });
    people.controller.applySnapshot(people.backlog.snapshot());
    people.controller.applyNames({ available: true, cursor: "1", principals: [ALICE] });
    // Lanes: Alice, the former member, Unassigned.
    const moving = people.card("Alpha low ready");
    moving.focus();
    key(moving, " ");
    key(moving, "ArrowUp");
    expect(announced()).toBe("Ready · Alice");
    key(moving, "ArrowDown");
    expect(announced()).toBe("Ready · Unassigned, where it is now.");
    expect(root.querySelectorAll(".is-drop-target")).toHaveLength(1);
    key(moving, "Escape");
    document.body.replaceChildren();

    const epics = build("board", "epic");
    epics.backlog.epics.get(BETA)!.archived = true;
    epics.controller.toggleArchived();
    epics.controller.applySnapshot(epics.backlog.snapshot());
    const alpha = epics.card("Alpha low ready");
    alpha.focus();
    key(alpha, " ");
    key(alpha, "ArrowDown");
    expect(epics.root.querySelector(".backlog-live")!.textContent).toContain("Picked up");
    expect(epics.cell("ready", ALPHA).classList.contains("is-drop-target")).toBe(true);
    key(alpha, " ");
    expect(epics.moveCard).not.toHaveBeenCalled();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — Escape on a picked-up card in a narrow Ticket view cancels only the pick
  it("cancels a pick with Escape in a narrow Ticket view without collapsing the column", async () => {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { observers.push(callback); }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
    const view = await mountedBoard("ticket");
    observers.at(-1)!([{ contentRect: { width: 600, height: 600 } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(view.q(".cloudless-panels").dataset.layout).toBe("overlay");
    expect(view.panel("col-ready").dataset.collapsed).toBe("false");
    const moving = view.card("Alpha low ready")!;
    moving.focus();
    key(moving, " ");
    const escape = key(moving, "Escape");
    expect(escape.defaultPrevented).toBe(true);
    expect(live(view)).toBe("Cancelled.");
    expect(view.panel("col-ready").dataset.collapsed).toBe("false");
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 2);
    expect(view.backlog.remembered?.layout?.["col-ready"]?.collapsed).not.toBe(true);
    // Without a picked-up card, Escape is the Panel's again.
    key(moving, "Escape");
    expect(view.panel("col-ready").dataset.collapsed).toBe("true");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the focus leaving the picked-up card cancels the pick
  it("cancels a pick when the focus leaves the card", async () => {
    const view = await mountedBoard();
    const moving = view.card("Alpha low ready")!;
    const find = view.q<HTMLInputElement>(".backlog-find");
    const leave = (to: Element | null) => moving.dispatchEvent(new FocusEvent("focusout", { bubbles: true, composed: true, relatedTarget: to }));
    moving.focus();
    key(moving, " ");
    key(moving, "ArrowRight");
    // Focus moving to the same card (a re-render) keeps the pick.
    leave(moving);
    expect(moving.classList.contains("is-picked-up")).toBe(true);
    leave(find);
    expect(live(view)).toBe("Cancelled.");
    expect(view.all(".is-picked-up, .is-drop-target")).toEqual([]);
    key(moving, " ");
    leave(null);
    expect(live(view)).toBe("Cancelled.");
    expect(view.all(".is-picked-up, .is-drop-target")).toEqual([]);
    await settle();
    expect(view.backlog.requests()).toEqual([]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the keyboard move leaves Alt+Arrow to the Shell, and Enter still selects
  it("leaves Alt+Arrow alone and keeps Enter for selecting", async () => {
    const view = await mountedBoard();
    const moving = view.card("Alpha low ready")!;
    moving.focus();
    expect(key(moving, " ", { altKey: true }).defaultPrevented).toBe(false);
    key(moving, " ");
    const back = key(moving, "ArrowLeft", { altKey: true });
    expect(back.defaultPrevented).toBe(false);
    expect(live(view)).toContain("Picked up");
    key(moving, "Escape");
    key(moving, "Enter");
    await settle();
    expect(view.current()).toContain("Alpha low ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — Undo after a keyboard move puts the card back
  it("offers Undo after a keyboard move", async () => {
    const view = await mountedBoard();
    const moving = view.card("Alpha low ready")!;
    moving.focus();
    key(moving, " ");
    key(moving, "ArrowRight");
    key(moving, " ");
    await settle();
    expect(view.q(".backlog-undo").hidden).toBe(false);
    expect(view.q(".backlog-undo-text").textContent).toBe(`Changed Status from Ready to In progress on ${ref(view, "Alpha low ready")}.`);
    view.q<HTMLButtonElement>(".backlog-undo-action").click();
    await settle();
    expect(updates(view).map(([, payload]) => (payload as { status: string }).status)).toEqual(["in_progress", "ready"]);
    expect(view.q('.board-cell[data-status="ready"]').textContent).toContain("Alpha low ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — in the Ticket view the arrows move over the column strips, and the column opens on drop
  it("moves a card between Ticket-view columns and keeps the focus on it", async () => {
    const view = await mountedBoard("ticket");
    const moving = view.card("Alpha low ready")!;
    moving.focus();
    key(moving, " ");
    key(moving, "ArrowRight");
    expect(live(view)).toBe("In progress");
    expect(view.panel("col-in-progress").querySelector(".cloudless-panel-strip")!.classList.contains("is-drop-target")).toBe(true);
    key(moving, "ArrowDown");
    expect(live(view)).toBe("In progress");
    key(moving, " ");
    await settle();
    expect(updates(view)).toEqual([["backlog.ticket.update", expect.objectContaining({ status: "in_progress" })]]);
    expect(view.panel("col-in-progress").dataset.collapsed).toBe("false");
    expect(view.panel("col-ready").dataset.collapsed).toBe("true");
    expect(focusedTitle(view)).toBe("Alpha low ready");
  });
});
