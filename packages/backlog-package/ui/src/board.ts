/**
 * The Board view: a column for each of the five statuses in the main region, split into lanes by
 * Epic, Assignee or Priority (or one lane), and the selected Ticket in the right Panel
 * `board-ticket`. The Panel collapses when no Ticket is selected and opens when one is, including
 * a Ticket opened by a link (TEAM.SYS.BACKLOG-R13).
 *
 * Each status column is one element the Board's full height, as in the Ticket view: its header,
 * then its cell in every lane. The columns share the Board grid's rows (CSS subgrid), so a lane's
 * cells line up across the columns, and each lane's header row spans the open columns. Lanes and
 * cells are keyed and kept; each cell is a `CardList` that patches its cards in place. A snapshot
 * never rebuilds the columns, so focus and scroll are kept (TEAM.SYS.BACKLOG-R08). Only opening the
 * Board on a Ticket chosen in another view scrolls, to its card; a collapsed column stays collapsed.
 *
 * Each column header has a `+` that creates a Ticket with the column's status, and a collapse
 * button. The New Ticket form drops down from the header, under the `+`, over the column's cards:
 * it takes no grid row, so it changes no row's height, and it never moves when lanes come, go or
 * reorder, so the focus and caret stay in it. A collapsed column is one strip the Board's visible
 * height, kept in view as the Board scrolls, with its status icon, name and count; clicking it
 * opens the column. Which columns are collapsed is remembered in
 * the one `layout` map, under `BOARD_COLUMN_ID` (TEAM.SYS.BACKLOG-R07).
 *
 * Drop targets for moving cards are the cells (`.board-cell`): `data-status`, and the lane's
 * `data-lane-kind` and `data-lane-value` (`""` for Unassigned or the single lane). A card dragged
 * or moved by keyboard (`drag.ts`) to another cell changes its status and the lane's field. A
 * closed lane (an archived Epic, or a former member) takes only the cards already in it. A
 * collapsed column is one strip that shows no lanes, so a pointer drop anywhere on it changes only
 * the status: its cells let the pointer through to the strip (`pointer-events: none`), and are no
 * pointer targets. The keyboard's moves still take a collapsed column's cells, because they name
 * the lane aloud ("Status · Lane"), so a lane change there is explicit. Either drop opens the
 * column, so the card stays in view.
 */
import { createPanelLayout } from "@cloudless/package-ui-sdk";
import type { PanelLayout, PanelLayoutState } from "@cloudless/package-ui-sdk";
import type { Status } from "./contract.generated";
import { STATUSES, STATUS_LABEL } from "./controller";
import type { BacklogController, BoardLane, ControllerState, DetailState, Lanes, MoveTarget } from "./controller";
import { CardList } from "./cards";
import { TicketDetailView } from "./detail";
import { CardMover } from "./drag";
import type { DropTarget } from "./drag";
import { icon, scrollToTicket, statusIcon } from "./dom";
import { NewTicketForm } from "./ticket-create";
import type { BacklogView } from "./view";

/** The Board's Ticket Panel: its id in the remembered layout, and its widths in CSS pixels. */
export const BOARD_TICKET_PANEL = { id: "board-ticket", defaultWidth: 440, minWidth: 300, maxWidth: 960 } as const;

type Cell = { element: HTMLElement; list: CardList };

type Lane = {
  /** The lane's header row, spanning the open columns: its label and count. */
  element: HTMLElement;
  title: HTMLElement;
  count: HTMLElement;
  /** The lane's cell in each column; each cell is in its column's element. */
  cells: ReadonlyMap<Status, Cell>;
  /** Whether no card can be moved into the lane (`BoardLane.closed`). */
  closed: boolean;
  /** The lane's place, from 0, the last time the Board placed it in the grid. */
  index: number;
};

/**
 * Each Board column's id in the remembered `layout` map. Only `collapsed` is used; the width is
 * always 0, because a Board column takes its share of the Board.
 */
export const BOARD_COLUMN_ID: Readonly<Record<Status, string>> = {
  not_ready: "board-col-not-ready",
  ready: "board-col-ready",
  in_progress: "board-col-in-progress",
  done: "board-col-done",
  cancelled: "board-col-cancelled",
};

/** An open and a collapsed column's grid track; only the Board sets `--board-columns`. */
const OPEN_TRACK = "minmax(11rem, 1fr)";
const COLLAPSED_TRACK = "2.5rem";

/**
 * The grid rows: the column headers, then each lane's header row and cell row, then a flexible row.
 * A collapsed column's strip spans every row; what its height needs beyond the lanes goes into the
 * flexible row, so a strip never makes the header row taller (with no lanes, for example). The very
 * last row is the space below the cards, so a collapsed strip reaches the Board's bottom edge.
 */
function rowsFor(lanes: number): string {
  return ["auto", ...Array<string>(lanes * 2).fill("auto"), "1fr", "var(--board-bottom)"].join(" ");
}

/** A lane's header row and cell row in the grid, from its place. */
function laneRows(index: number): { header: string; cells: string } {
  return { header: String(2 + index * 2), cells: String(3 + index * 2) };
}

type Column = {
  /** The whole column: its header, its strip and its cell in every lane. */
  element: HTMLElement;
  /** The open column's header. */
  header: HTMLElement;
  count: HTMLElement;
  add: HTMLButtonElement;
  collapse: HTMLButtonElement;
  strip: HTMLButtonElement;
  stripCount: HTMLElement;
  /** Where the column's New Ticket form shows: a drop-down in its header, under the `+`. */
  create: HTMLElement;
};

function countText(count: number): string {
  return `${count} ${count === 1 ? "Ticket" : "Tickets"}`;
}

export class BoardView implements BacklogView {
  private readonly controller: BacklogController;
  private readonly board: HTMLElement;
  private readonly empty: HTMLElement;
  /** The grid: each column spans every row, and the lane header rows span the open columns. */
  private readonly grid: HTMLElement;
  private readonly columns: ReadonlyMap<Status, Column>;
  private readonly lanes = new Map<string, Lane>();
  /** The lanes in the order the Board shows them. */
  private order: Lane[] = [];
  private lanesKind: Lanes | null = null;
  private readonly layout: PanelLayout;
  /** The controller layout the Panels last showed; a different one (restored state) is applied. */
  private shownLayout: PanelLayoutState | null;
  private readonly detail: TicketDetailView;
  /** The selection and detail the Ticket Panel last followed. */
  private shownSelection: string | null;
  private shownDetail: DetailState | null;
  private readonly mover: CardMover;
  private readonly newTicket: NewTicketForm;
  /** The collapsed columns the Board last showed, or `null` before the first render. */
  private shownCollapsed: string | null = null;

  constructor(host: HTMLElement, controller: BacklogController, follow: (href: string) => void) {
    this.controller = controller;
    this.newTicket = new NewTicketForm(controller, () => this.render());

    this.board = document.createElement("section");
    this.board.className = "board";
    this.board.setAttribute("aria-label", "Board");
    this.empty = document.createElement("p");
    this.empty.className = "backlog-empty board-empty";
    this.empty.hidden = true;

    this.grid = document.createElement("div");
    this.grid.className = "board-grid";
    this.grid.style.setProperty("--board-rows", rowsFor(0));
    const columns = new Map<Status, Column>();
    for (const [index, status] of STATUSES.entries()) {
      const name = STATUS_LABEL[status];
      const element = document.createElement("section");
      element.className = "board-column";
      element.dataset.status = status;
      element.setAttribute("aria-label", name);
      element.style.gridColumn = String(index + 1);
      const header = document.createElement("div");
      header.className = "board-column-header";
      header.dataset.status = status;
      const label = document.createElement("span");
      label.className = "board-column-title";
      label.textContent = name;
      const count = document.createElement("span");
      count.className = "board-count";
      const add = icon("plus", `New Ticket in ${name}`, () => this.newTicket.open(status));
      add.classList.add("board-column-add");
      // The collapsed column: one strip the Board's visible height, with its icon, name and count.
      const strip = document.createElement("button");
      const collapse = icon("collapse", `Collapse ${name}`, () => {
        this.setCollapsed(status, true);
        strip.focus();
      });
      collapse.classList.add("board-column-collapse");
      const create = document.createElement("div");
      create.className = "board-column-create";
      header.append(statusIcon(status), label, count, add, collapse, create);
      strip.type = "button";
      strip.className = "board-column-strip";
      strip.setAttribute("aria-label", `Open ${name}`);
      strip.setAttribute("aria-expanded", "false");
      strip.hidden = true;
      const stripLabel = document.createElement("span");
      stripLabel.className = "board-column-strip-label";
      const stripName = document.createElement("span");
      stripName.className = "board-column-strip-title";
      stripName.textContent = name;
      const stripCount = document.createElement("span");
      stripCount.className = "board-count";
      // The icon stays upright; only the name is turned.
      stripLabel.append(statusIcon(status), stripName, stripCount);
      strip.append(stripLabel);
      const open = () => {
        this.setCollapsed(status, false);
        this.columns.get(status)?.collapse.focus();
      };
      // A collapsed column's cells let the pointer through, so a click anywhere on the strip is its own.
      strip.addEventListener("click", open);
      element.append(header, strip);
      this.grid.append(element);
      columns.set(status, { element, header, count, add, collapse, strip, stripCount, create });
    }
    this.columns = columns;
    this.board.append(this.empty, this.grid);

    const ticket = document.createElement("section");
    ticket.className = "ticket-detail board-ticket";
    ticket.setAttribute("aria-label", "Ticket");
    this.detail = new TicketDetailView(ticket, controller, follow);

    const { selectedTicketId, detail, layout } = controller.state;
    this.shownSelection = selectedTicketId;
    this.shownDetail = detail;
    this.shownLayout = layout;
    this.layout = createPanelLayout({
      root: host,
      main: this.board,
      right: [{ ...BOARD_TICKET_PANEL, title: "Ticket", content: ticket, defaultCollapsed: true }],
      state: layout,
      onChange: (state) => {
        // One layout map remembers every view's Panels; this view changes only its own.
        const merged = { ...this.controller.state.layout, ...state };
        this.shownLayout = merged;
        this.controller.setLayout(merged);
      },
    });
    this.followSelection(true);
    this.mover = new CardMover({
      root: this.layout.element,
      // A collapsed column shows no lanes, so the pointer never takes one of its cells: it takes the strip.
      targetAt: (element) => this.cellTarget(element.closest<HTMLElement>(".board-cell[data-status]:not(.is-collapsed)"))
        ?? this.stripTarget(element),
      targetOf: (card) => this.cellTarget(card.closest<HTMLElement>(".board-cell[data-status]")),
      // Lanes top to bottom, each lane's cells in status order.
      grid: () => this.order.map((lane) => STATUSES.map((status) => this.cellTarget(lane.cells.get(status)!.element)!)),
      card: (ticketId) => this.card(ticketId),
      move: (ticketId, target) => {
        // A drop on a collapsed column opens it, so the card stays in view.
        const status = target.move.status;
        if (status !== undefined && this.collapsed().has(status)) this.setCollapsed(status, false);
        return this.controller.moveCard(ticketId, target.move);
      },
    });
  }

  render(): void {
    const state = this.controller.state;
    let restored = false;
    if (state.layout !== this.shownLayout) {
      this.shownLayout = state.layout;
      this.layout.restore(this.shownLayout);
      restored = true;
    }
    this.followSelection(restored);
    this.renderColumns();
    this.renderBoard(state);
    this.detail.render();
    this.mover.refresh();
    const { arrival } = this.controller;
    if (arrival !== null) {
      this.controller.arrived();
      scrollToTicket(this.card(arrival.ticketId));
    }
  }

  dispose(): void {
    this.mover.dispose();
    this.newTicket.dispose();
    for (const lane of this.lanes.values()) for (const cell of lane.cells.values()) cell.list.clear();
    this.lanes.clear();
    this.order = [];
    this.detail.dispose();
    this.layout.dispose();
  }

  /** The collapsed columns, from the remembered layout. */
  private collapsed(): ReadonlySet<Status> {
    const { layout } = this.controller.state;
    return new Set(STATUSES.filter((status) => layout?.[BOARD_COLUMN_ID[status]]?.collapsed === true));
  }

  /** Collapses or opens a column, as the Person did: remembered with the layout. */
  private setCollapsed(status: Status, collapsed: boolean): void {
    if (this.collapsed().has(status) === collapsed) return;
    const next = { ...this.controller.state.layout, [BOARD_COLUMN_ID[status]]: { width: 0, collapsed } };
    // Shown already: the Ticket Panel is not restored, so it stays as the Person left it.
    this.shownLayout = next;
    this.controller.setLayout(next);
  }

  /**
   * Shows each column open or collapsed, and the New Ticket form in its column. The lane header
   * rows start at the first open column, so a collapsed column's strip is never crossed by a label.
   */
  private renderColumns(): void {
    const collapsed = this.collapsed();
    const key = STATUSES.filter((status) => collapsed.has(status)).join(",");
    if (key !== this.shownCollapsed) {
      this.shownCollapsed = key;
      this.board.style.setProperty("--board-columns", STATUSES.map((status) => collapsed.has(status) ? COLLAPSED_TRACK : OPEN_TRACK).join(" "));
      const firstOpen = STATUSES.findIndex((status) => !collapsed.has(status));
      this.grid.style.setProperty("--board-lane-start", String(firstOpen < 0 ? 1 : firstOpen + 1));
      for (const [status, column] of this.columns) {
        const shut = collapsed.has(status);
        column.header.hidden = shut;
        column.strip.hidden = !shut;
        column.element.classList.toggle("is-collapsed", shut);
      }
      for (const lane of this.lanes.values()) for (const [status, cell] of lane.cells) this.patchCell(cell, collapsed.has(status));
    }
    this.newTicket.renderColumns(this.columns, (status) => !collapsed.has(status));
  }

  /** A collapsed column's cell shows no cards. */
  private patchCell(cell: Cell, collapsed: boolean): void {
    cell.element.classList.toggle("is-collapsed", collapsed);
    cell.list.element.hidden = collapsed;
  }

  /**
   * Opens the Ticket Panel when a Ticket is selected or opened, and collapses it when nothing is
   * selected. The Panel's width and what the Person did with it otherwise are left alone. This
   * follows the selection, so it is not remembered as a Person's layout change.
   */
  private followSelection(force: boolean): void {
    const { selectedTicketId, detail } = this.controller.state;
    // A fresh read (a Ticket selected or opened by a link) has no Ticket yet.
    const opened = detail !== this.shownDetail && detail !== null && detail.ticket === null;
    const changed = selectedTicketId !== this.shownSelection;
    this.shownSelection = selectedTicketId;
    this.shownDetail = detail;
    if (!force && !changed && !opened) return;
    const collapsed = selectedTicketId === null;
    const current = this.layout.state();
    const entry = current[BOARD_TICKET_PANEL.id];
    if (entry === undefined || entry.collapsed === collapsed) return;
    this.layout.restore({ ...current, [BOARD_TICKET_PANEL.id]: { ...entry, collapsed } });
  }

  private renderBoard(state: ControllerState): void {
    const root = this.board.getRootNode() as Document | ShadowRoot;
    const focused = root.activeElement;
    const focusedTicket = focused instanceof HTMLElement && this.board.contains(focused) ? focused.dataset.ticketId : undefined;

    if (state.lanes !== this.lanesKind) {
      for (const lane of this.lanes.values()) this.removeLane(lane);
      this.lanes.clear();
      this.lanesKind = state.lanes;
      this.board.dataset.lanes = state.lanes;
    }
    const groups = this.controller.boardLanes();
    const counts = new Map<Status, number>(STATUSES.map((status) => [status, 0]));
    const keep = new Set(groups.map((group) => group.key));
    for (const [key, lane] of this.lanes) {
      if (!keep.has(key)) {
        this.removeLane(lane);
        this.lanes.delete(key);
      }
    }
    const order: Lane[] = [];
    for (const [index, group] of groups.entries()) {
      let lane = this.lanes.get(group.key);
      if (lane === undefined) {
        lane = this.createLane(group);
        this.lanes.set(group.key, lane);
        const collapsed = this.collapsed();
        for (const [status, cell] of lane.cells) this.patchCell(cell, collapsed.has(status));
      }
      this.patchLane(lane, group, counts);
      this.placeLane(lane, index, order.at(-1) ?? null);
      order.push(lane);
    }
    if (order.length !== this.order.length) this.grid.style.setProperty("--board-rows", rowsFor(order.length));
    this.order = order;

    let total = 0;
    for (const [status, column] of this.columns) {
      const count = counts.get(status) ?? 0;
      total += count;
      column.count.textContent = String(count);
      column.count.title = countText(count);
      column.stripCount.textContent = String(count);
      column.stripCount.title = countText(count);
    }
    this.empty.hidden = total > 0 && state.loaded;
    this.empty.textContent = !state.loaded ? "Loading…"
      : state.snapshot.epics.length === 0 ? "Create an Epic to add Tickets."
        : state.snapshot.tickets.length === 0 ? "No Tickets yet." : "No matching Tickets.";

    // A card that moved to another cell is a new element there; keep the focus on its Ticket.
    if (focusedTicket !== undefined && !(root.activeElement instanceof HTMLElement && root.activeElement.dataset.ticketId === focusedTicket)) {
      this.card(focusedTicket)?.focus({ preventScroll: true });
    }
  }

  /**
   * Puts a lane at `index`: its header row and cell row in the grid, and its cells after the
   * previous lane's in each column, so the focus moves down a column in lane order. Elements
   * already in place are left alone.
   */
  private placeLane(lane: Lane, index: number, previous: Lane | null): void {
    if (lane.index !== index) {
      lane.index = index;
      const rows = laneRows(index);
      lane.element.style.gridRow = rows.header;
      lane.element.classList.toggle("is-first", index === 0);
      for (const cell of lane.cells.values()) cell.element.style.gridRow = rows.cells;
    }
    // Lane header rows follow the columns in the grid, in lane order.
    const after = previous?.element ?? this.columns.get(STATUSES.at(-1)!)!.element;
    if (lane.element.previousElementSibling !== after) after.after(lane.element);
    for (const [status, cell] of lane.cells) {
      const column = this.columns.get(status)!;
      const before = previous?.cells.get(status)?.element ?? column.strip;
      if (cell.element.previousElementSibling !== before) before.after(cell.element);
    }
  }

  /** The card showing a Ticket on the Board, if it is shown. */
  card(ticketId: string): HTMLElement | null {
    for (const lane of this.lanes.values()) {
      for (const cell of lane.cells.values()) {
        const card = cell.list.card(ticketId);
        if (card !== null) return card;
      }
    }
    return null;
  }

  /** A cell as a drop target: its status, and its lane's field unless the Board has no lanes. */
  private cellTarget(cell: HTMLElement | null): DropTarget | null {
    if (cell === null || !this.board.contains(cell)) return null;
    const status = cell.dataset.status as Status;
    const kind = cell.dataset.laneKind as Lanes;
    const value = cell.dataset.laneValue ?? "";
    const lane = this.lanes.get(cell.dataset.laneKey ?? "");
    const laneTitle = lane?.title.textContent ?? "";
    const move: MoveTarget = kind === "none" ? { status } : { status, lane: { kind, value: value === "" ? null : value } };
    return {
      key: `${kind}:${value}:${status}`,
      element: cell,
      label: kind === "none" ? STATUS_LABEL[status] : `${STATUS_LABEL[status]} · ${laneTitle}`,
      move,
      closed: lane?.closed === true,
    };
  }

  /**
   * A collapsed column, anywhere on it (its name, its count, or over any lane's row), as the pointer's
   * drop target: its strip. It is in no lane, so a drop there changes only the status, and no lane
   * can refuse it. The keyboard's grid takes the column's cells instead (`cellTarget`).
   */
  private stripTarget(element: Element): DropTarget | null {
    const column = element.closest<HTMLElement>(".board-column.is-collapsed");
    if (column === null || !this.board.contains(column)) return null;
    const status = column.dataset.status as Status;
    const strip = this.columns.get(status)!.strip;
    return { key: `strip:${status}`, element: strip, label: STATUS_LABEL[status], move: { status } };
  }

  private createLane(group: BoardLane): Lane {
    const element = document.createElement("div");
    element.className = "board-lane";
    // The lane's cells' lists already name it ("Status · Lane"), and its header row comes after every
    // column in the document, so a screen reader would hear it apart from its cells.
    element.setAttribute("aria-hidden", "true");
    element.dataset.laneKey = group.key;
    element.dataset.laneKind = group.kind;
    element.dataset.laneValue = group.value ?? "";
    element.hidden = group.kind === "none";
    const heading = document.createElement("h3");
    heading.className = "board-lane-header";
    const title = document.createElement("span");
    title.className = "board-lane-title";
    const count = document.createElement("span");
    count.className = "board-count";
    heading.append(title, count);
    element.append(heading);
    const cells = new Map<Status, Cell>();
    for (const status of STATUSES) {
      const cell = document.createElement("div");
      cell.className = "board-cell";
      cell.dataset.status = status;
      cell.dataset.laneKey = group.key;
      cell.dataset.laneKind = group.kind;
      cell.dataset.laneValue = group.value ?? "";
      const list = new CardList(this.controller, STATUS_LABEL[status]);
      cell.append(list.element);
      cells.set(status, { element: cell, list });
    }
    return { element, title, count, cells, closed: group.closed, index: -1 };
  }

  private removeLane(lane: Lane): void {
    lane.element.remove();
    for (const cell of lane.cells.values()) {
      cell.list.clear();
      cell.element.remove();
    }
  }

  private patchLane(lane: Lane, group: BoardLane, counts: Map<Status, number>): void {
    lane.closed = group.closed;
    if (lane.title.textContent !== group.label) lane.title.textContent = group.label;
    const total = String(group.tickets.length);
    if (lane.count.textContent !== total) {
      lane.count.textContent = total;
      lane.count.title = countText(group.tickets.length);
    }
    const byStatus = new Map<Status, typeof group.tickets[number][]>(STATUSES.map((status) => [status, []]));
    for (const ticket of group.tickets) byStatus.get(ticket.status)?.push(ticket);
    for (const [status, cell] of lane.cells) {
      const tickets = byStatus.get(status) ?? [];
      counts.set(status, (counts.get(status) ?? 0) + tickets.length);
      cell.list.setLabel(group.kind === "none" ? STATUS_LABEL[status] : `${STATUS_LABEL[status]} · ${group.label}`);
      cell.list.patch(tickets);
    }
  }
}
