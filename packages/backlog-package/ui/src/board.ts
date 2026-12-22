/**
 * The Board view: a column for each of the five statuses in the main region, split into lanes by
 * Epic, Assignee or Priority (or one lane), and the selected Ticket in the right Panel
 * `board-ticket`. The Panel collapses when no Ticket is selected and opens when one is, including
 * a Ticket opened by a link (TEAM.SYS.BACKLOG-R13).
 *
 * Lanes and cells are keyed and kept; each cell is a `CardList` that patches its cards in place.
 * A snapshot never rebuilds the columns, so focus and scroll are kept (TEAM.SYS.BACKLOG-R08).
 *
 * Each column header has a `+` that creates a Ticket with the column's status, and a collapse
 * button. A collapsed column is a narrow strip with its name and count; clicking it opens the
 * column. Which columns are collapsed is remembered in the one `layout` map, under
 * `BOARD_COLUMN_ID` (TEAM.SYS.BACKLOG-R07).
 *
 * Drop targets for moving cards are the cells (`.board-cell`): `data-status`, and the lane's
 * `data-lane-kind` and `data-lane-value` (`""` for Unassigned or the single lane). A card dragged
 * or moved by keyboard (`drag.ts`) to another cell changes its status and the lane's field. A
 * closed lane (an archived Epic, or a former member) takes only the cards already in it. A
 * collapsed column's cells stay targets: a drop there opens the column, so the card stays in view.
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
import { icon, statusIcon } from "./dom";
import { NewTicketForm } from "./ticket-create";
import type { BacklogView } from "./view";

/** The Board's Ticket Panel: its id in the remembered layout, and its widths in CSS pixels. */
export const BOARD_TICKET_PANEL = { id: "board-ticket", defaultWidth: 440, minWidth: 300, maxWidth: 960 } as const;

type Cell = { element: HTMLElement; list: CardList };

type Lane = {
  element: HTMLElement;
  title: HTMLElement;
  count: HTMLElement;
  cells: ReadonlyMap<Status, Cell>;
  /** Whether no card can be moved into the lane (`BoardLane.closed`). */
  closed: boolean;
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

/** An open column's track, and a collapsed column's. */
const OPEN_TRACK = "minmax(11rem, 1fr)";
const COLLAPSED_TRACK = "2.5rem";

type ColumnHeader = {
  element: HTMLElement;
  count: HTMLElement;
  add: HTMLButtonElement;
  strip: HTMLButtonElement;
  stripCount: HTMLElement;
  /** Where the column's New Ticket form shows. */
  create: HTMLElement;
};

function countText(count: number): string {
  return `${count} ${count === 1 ? "Ticket" : "Tickets"}`;
}

export class BoardView implements BacklogView {
  private readonly controller: BacklogController;
  private readonly board: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly lanesElement: HTMLElement;
  private readonly columns: ReadonlyMap<Status, ColumnHeader>;
  private readonly lanes = new Map<string, Lane>();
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
  /** The collapsed columns the Board last showed. */
  private shownCollapsed = "";

  constructor(host: HTMLElement, controller: BacklogController, follow: (href: string) => void) {
    this.controller = controller;
    this.newTicket = new NewTicketForm(controller, (cancelled) => {
      const status = this.newTicket.status;
      this.render();
      if (cancelled && status !== undefined) this.columns.get(status)?.add.focus();
    });

    this.board = document.createElement("section");
    this.board.className = "board";
    this.board.setAttribute("aria-label", "Board");
    this.empty = document.createElement("p");
    this.empty.className = "backlog-empty board-empty";
    this.empty.hidden = true;

    const header = document.createElement("div");
    header.className = "board-row board-columns";
    const columns = new Map<Status, ColumnHeader>();
    for (const status of STATUSES) {
      const name = STATUS_LABEL[status];
      const cell = document.createElement("div");
      cell.className = "board-column";
      cell.dataset.status = status;
      const column = document.createElement("div");
      column.className = "board-column-header";
      column.dataset.status = status;
      const label = document.createElement("span");
      label.className = "board-column-title";
      label.textContent = name;
      const count = document.createElement("span");
      count.className = "board-count";
      const add = icon("plus", `New Ticket in ${name}`, () => this.newTicket.open(status));
      add.classList.add("board-column-add");
      // The collapsed column: its name and count, and a click opens it.
      const strip = document.createElement("button");
      const collapse = icon("collapse", `Collapse ${name}`, () => {
        this.setCollapsed(status, true);
        strip.focus();
      });
      collapse.classList.add("board-column-collapse");
      column.append(statusIcon(status), label, count, add, collapse);
      strip.type = "button";
      strip.className = "board-column-strip";
      strip.setAttribute("aria-label", `Open ${name}`);
      strip.setAttribute("aria-expanded", "false");
      strip.hidden = true;
      const stripName = document.createElement("span");
      stripName.className = "board-column-strip-title";
      stripName.textContent = name;
      const stripCount = document.createElement("span");
      stripCount.className = "board-count";
      strip.append(stripName, stripCount);
      strip.addEventListener("click", () => {
        this.setCollapsed(status, false);
        this.columns.get(status)?.element.querySelector<HTMLButtonElement>(".board-column-collapse")?.focus();
      });
      const create = document.createElement("div");
      create.className = "board-column-create";
      cell.append(column, strip, create);
      header.append(cell);
      columns.set(status, { element: column, count, add, strip, stripCount, create });
    }
    this.columns = columns;
    this.lanesElement = document.createElement("div");
    this.lanesElement.className = "board-lanes";
    this.board.append(this.empty, header, this.lanesElement);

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
      targetAt: (element) => this.cellTarget(element.closest<HTMLElement>(".board-cell[data-status]")),
      targetOf: (card) => this.cellTarget(card.closest<HTMLElement>(".board-cell[data-status]")),
      // Lanes top to bottom, each lane's cells in status order.
      grid: () => [...this.lanesElement.children].map((lane) => [...lane.querySelectorAll<HTMLElement>(".board-cell[data-status]")]
        .map((cell) => this.cellTarget(cell)!)),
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
  }

  dispose(): void {
    this.mover.dispose();
    this.newTicket.dispose();
    for (const lane of this.lanes.values()) for (const cell of lane.cells.values()) cell.list.clear();
    this.lanes.clear();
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
    this.controller.setLayout({ ...this.controller.state.layout, [BOARD_COLUMN_ID[status]]: { width: 0, collapsed } });
  }

  /** Shows each column open or collapsed, and the New Ticket form in its column. */
  private renderColumns(): void {
    const collapsed = this.collapsed();
    const key = STATUSES.filter((status) => collapsed.has(status)).join(",");
    if (key !== this.shownCollapsed) {
      this.shownCollapsed = key;
      this.board.style.setProperty("--board-columns", STATUSES.map((status) => collapsed.has(status) ? COLLAPSED_TRACK : OPEN_TRACK).join(" "));
      for (const [status, column] of this.columns) {
        const shut = collapsed.has(status);
        column.element.hidden = shut;
        column.strip.hidden = !shut;
        column.element.parentElement?.classList.toggle("is-collapsed", shut);
      }
      for (const lane of this.lanes.values()) for (const [status, cell] of lane.cells) this.patchCell(cell, collapsed.has(status));
    }
    this.newTicket.render();
    const possible = this.newTicket.possible;
    const creating = this.newTicket.isOpen ? this.newTicket.status : undefined;
    for (const [status, column] of this.columns) {
      column.add.hidden = !possible;
      column.add.setAttribute("aria-expanded", String(creating === status));
      if (creating === status && !collapsed.has(status)) this.newTicket.place(column.create);
      else if (column.create.firstChild !== null) column.create.replaceChildren();
    }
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
      for (const lane of this.lanes.values()) lane.element.remove();
      this.lanes.clear();
      this.lanesKind = state.lanes;
      this.board.dataset.lanes = state.lanes;
    }
    const groups = this.controller.boardLanes();
    const counts = new Map<Status, number>(STATUSES.map((status) => [status, 0]));
    const keep = new Set(groups.map((group) => group.key));
    for (const [key, lane] of this.lanes) {
      if (!keep.has(key)) {
        lane.element.remove();
        this.lanes.delete(key);
      }
    }
    let at: ChildNode | null = this.lanesElement.firstChild;
    for (const group of groups) {
      let lane = this.lanes.get(group.key);
      if (lane === undefined) {
        lane = this.createLane(group);
        this.lanes.set(group.key, lane);
        const collapsed = this.collapsed();
        for (const [status, cell] of lane.cells) this.patchCell(cell, collapsed.has(status));
      }
      this.patchLane(lane, group, counts);
      if (at === lane.element) at = at.nextSibling;
      else this.lanesElement.insertBefore(lane.element, at);
    }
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
    const laneTitle = cell.closest(".board-lane")?.querySelector(".board-lane-title")?.textContent ?? "";
    const move: MoveTarget = kind === "none" ? { status } : { status, lane: { kind, value: value === "" ? null : value } };
    const laneKey = cell.closest<HTMLElement>(".board-lane")?.dataset.laneKey;
    return {
      key: `${kind}:${value}:${status}`,
      element: cell,
      label: kind === "none" ? STATUS_LABEL[status] : `${STATUS_LABEL[status]} · ${laneTitle}`,
      move,
      closed: laneKey !== undefined && this.lanes.get(laneKey)?.closed === true,
    };
  }

  private createLane(group: BoardLane): Lane {
    const element = document.createElement("section");
    element.className = "board-lane";
    element.dataset.laneKey = group.key;
    element.dataset.laneKind = group.kind;
    element.dataset.laneValue = group.value ?? "";
    const heading = document.createElement("h3");
    heading.className = "board-lane-header";
    heading.hidden = group.kind === "none";
    const title = document.createElement("span");
    title.className = "board-lane-title";
    const count = document.createElement("span");
    count.className = "board-count";
    heading.append(title, count);
    const row = document.createElement("div");
    row.className = "board-row board-lane-cells";
    const cells = new Map<Status, Cell>();
    for (const status of STATUSES) {
      const cell = document.createElement("div");
      cell.className = "board-cell";
      cell.dataset.status = status;
      cell.dataset.laneKind = group.kind;
      cell.dataset.laneValue = group.value ?? "";
      const list = new CardList(this.controller, STATUS_LABEL[status]);
      cell.append(list.element);
      row.append(cell);
      cells.set(status, { element: cell, list });
    }
    element.append(heading, row);
    return { element, title, count, cells, closed: group.closed };
  }

  private patchLane(lane: Lane, group: BoardLane, counts: Map<Status, number>): void {
    lane.closed = group.closed;
    if (lane.title.textContent !== group.label) lane.title.textContent = group.label;
    const total = String(group.tickets.length);
    if (lane.count.textContent !== total) {
      lane.count.textContent = total;
      lane.count.title = countText(group.tickets.length);
    }
    if (group.kind !== "none") lane.element.setAttribute("aria-label", group.label);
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
