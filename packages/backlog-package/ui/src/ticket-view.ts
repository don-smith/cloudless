/**
 * The Ticket view: each status column is a left Panel (`col-not-ready` … `col-cancelled`) with its
 * cards, and the selected Ticket is the main view. Exactly one column Panel is open: opening a
 * column collapses the one that was open, and collapsing the last open column opens it again.
 * Clicking a strip opens that column and keeps the selected Ticket. Each column remembers its own
 * width in the one remembered `layout` map (TEAM.SYS.BACKLOG-R07). Each column's `+` creates a
 * Ticket with the column's status, which opens as the main view.
 *
 * Opening the view on a Ticket chosen in another view opens that Ticket's column, remembers it, and
 * scrolls to its card. Coming back to the same Ticket leaves the open column as it was.
 *
 * In a narrow frame the open column overlays the Ticket, so there it may be collapsed, and
 * selecting a card, or opening the view on a Ticket chosen in another view, collapses it to show the
 * Ticket.
 *
 * Each column is a keyed `CardList`, patched in place, so focus and scroll are kept
 * (TEAM.SYS.BACKLOG-R08). Drop targets for moving cards are the column Panels and their strips:
 * both carry `data-status` (`.cloudless-panel-side[data-status]`, `.cloudless-panel-strip[data-status]`).
 * A card dragged or moved by keyboard (`drag.ts`) to another column changes its status, and that
 * column opens so the card stays in view (and keeps the focus after a keyboard move).
 */
import { PANEL_OVERLAY_BELOW_PX, createPanelLayout } from "@cloudless/package-ui-sdk";
import type { PanelLayout, PanelLayoutEntry, PanelLayoutState } from "@cloudless/package-ui-sdk";
import type { Status, TicketSummary } from "./contract.generated";
import { STATUSES, STATUS_LABEL } from "./controller";
import type { BacklogController } from "./controller";
import { CardList } from "./cards";
import { TicketDetailView } from "./detail";
import { icon, scrollToTicket, statusIcon } from "./dom";
import { CardMover } from "./drag";
import type { DropTarget } from "./drag";
import { NewTicketForm } from "./ticket-create";
import type { BacklogView } from "./view";

/** Each status column's Panel id in the remembered layout. */
export const COLUMN_PANEL_ID: Readonly<Record<Status, string>> = {
  not_ready: "col-not-ready",
  ready: "col-ready",
  in_progress: "col-in-progress",
  done: "col-done",
  cancelled: "col-cancelled",
};

/** A column Panel's widths in CSS pixels. */
export const COLUMN_PANEL = { defaultWidth: 320, minWidth: 220, maxWidth: 720 } as const;

type Column = {
  section: HTMLElement;
  strip: HTMLElement;
  chevron: HTMLElement;
  list: CardList;
  count: HTMLElement;
  add: HTMLButtonElement;
  /** Where the column's New Ticket form shows. */
  create: HTMLElement;
};

function countText(count: number): string {
  return `${count} ${count === 1 ? "Ticket" : "Tickets"}`;
}

/** The first column a layout has open, if any. */
function openColumn(state: PanelLayoutState | null): Status | null {
  return STATUSES.find((status) => state?.[COLUMN_PANEL_ID[status]]?.collapsed === false) ?? null;
}

/** Whether a layout remembers any column Panel. */
function remembersColumns(state: PanelLayoutState | null): boolean {
  return STATUSES.some((status) => state?.[COLUMN_PANEL_ID[status]] !== undefined);
}

export class TicketView implements BacklogView {
  private readonly host: HTMLElement;
  private readonly controller: BacklogController;
  private readonly layout: PanelLayout;
  private readonly columns: ReadonlyMap<Status, Column>;
  private readonly detail: TicketDetailView;
  /** The controller layout the Panels last showed; a different one (restored state) is applied. */
  private shownLayout: PanelLayoutState | null;
  /** The column open now, or last open when a narrow frame has none open. */
  private open: Status;
  private shownSelection: string | null;
  private readonly mover: CardMover;
  /** A Ticket moved by keyboard: its card takes the focus once it shows in the open column. */
  private refocus: string | null = null;
  private readonly newTicket: NewTicketForm;

  constructor(host: HTMLElement, controller: BacklogController, follow: (href: string) => void) {
    this.host = host;
    this.controller = controller;
    this.newTicket = new NewTicketForm(controller, () => this.render());

    const main = document.createElement("section");
    main.className = "ticket-detail ticket-view-ticket";
    main.setAttribute("aria-label", "Ticket");
    this.detail = new TicketDetailView(main, controller, follow);

    const lists = new Map<Status, { list: CardList; count: HTMLElement; add: HTMLButtonElement; create: HTMLElement }>();
    const specs = STATUSES.map((status) => {
      const list = new CardList(controller, STATUS_LABEL[status]);
      const create = document.createElement("div");
      create.className = "ticket-column-create";
      const content = document.createElement("div");
      content.className = "ticket-column";
      content.dataset.status = status;
      content.append(create, list.element);
      const count = document.createElement("span");
      count.className = "board-count ticket-column-count";
      const badge = document.createElement("span");
      badge.className = "ticket-column-badge";
      badge.append(statusIcon(status), count);
      const add = icon("plus", `New Ticket in ${STATUS_LABEL[status]}`, () => this.newTicket.open(status));
      add.classList.add("ticket-column-add");
      lists.set(status, { list, count, add, create });
      return { ...COLUMN_PANEL, id: COLUMN_PANEL_ID[status], title: STATUS_LABEL[status], content, actions: [badge, add] };
    });

    const { layout, selectedTicketId } = controller.state;
    this.shownLayout = layout;
    this.shownSelection = selectedTicketId;
    this.open = openColumn(layout) ?? this.defaultColumn();
    this.layout = createPanelLayout({
      root: host,
      left: specs,
      main,
      state: this.oneOpen(layout, this.open),
      onChange: (state) => this.changed(state),
    });
    this.layout.element.classList.add("ticket-view");

    const columns = new Map<Status, Column>();
    for (const [status, { list, count, add, create }] of lists) {
      const section = this.layout.element.querySelector<HTMLElement>(`.cloudless-panel-side[data-panel-id="${COLUMN_PANEL_ID[status]}"]`)!;
      const strip = section.querySelector<HTMLElement>(".cloudless-panel-strip")!;
      const chevron = section.querySelector<HTMLElement>(".cloudless-panel-chevron")!;
      section.dataset.status = status;
      strip.dataset.status = status;
      columns.set(status, { section, strip, chevron, list, count, add, create });
    }
    this.columns = columns;

    this.mover = new CardMover({
      root: this.layout.element,
      targetAt: (element) => {
        const column = element.closest<HTMLElement>(".cloudless-panel-side[data-status], .cloudless-panel-strip[data-status]");
        return column === null || !this.layout.element.contains(column) ? null : this.columnTarget(column.dataset.status as Status);
      },
      targetOf: (card) => this.columnTarget(card.dataset.status as Status),
      grid: () => [STATUSES.map((status) => this.columnTarget(status))],
      card: (ticketId) => this.card(ticketId),
      move: (ticketId, target, by) => this.move(ticketId, target, by),
    });
  }

  render(): void {
    const state = this.controller.state;
    if (state.layout !== this.shownLayout) {
      this.shownLayout = state.layout;
      this.open = openColumn(state.layout) ?? (remembersColumns(state.layout) ? this.open : this.defaultColumn());
      this.layout.restore(this.oneOpen(state.layout, this.open));
    }
    const { arrival } = this.controller;
    if (arrival !== null) this.openArrival(arrival);
    this.followSelection();
    this.renderColumns();
    // `+` in each column, and the New Ticket form in the column it was opened from.
    this.newTicket.renderColumns(this.columns);
    this.detail.render();
    this.mover.refresh();
    if (arrival !== null) scrollToTicket(this.card(arrival.ticketId));
  }

  dispose(): void {
    this.mover.dispose();
    this.newTicket.dispose();
    this.refocus = null;
    for (const column of this.columns.values()) column.list.clear();
    this.detail.dispose();
    this.layout.dispose();
  }

  /** The card showing a Ticket in its column, if it is shown. */
  card(ticketId: string): HTMLElement | null {
    for (const column of this.columns.values()) {
      const card = column.list.card(ticketId);
      if (card !== null) return card;
    }
    return null;
  }

  /** A column as a drop target: its Panel when open, else its strip. */
  private columnTarget(status: Status): DropTarget {
    const column = this.columns.get(status)!;
    return {
      key: status,
      element: column.section.dataset.collapsed === "true" ? column.strip : column.section,
      label: STATUS_LABEL[status],
      move: { status },
    };
  }

  /** Opens the target column, then moves the card there. */
  private async move(ticketId: string, target: DropTarget, by: "pointer" | "keyboard"): Promise<boolean> {
    const status = target.move.status!;
    if (by === "keyboard") this.refocus = ticketId;
    if (this.columns.get(status)!.section.dataset.collapsed === "true") this.layout.setCollapsed(COLUMN_PANEL_ID[status], false);
    const saved = await this.controller.moveCard(ticketId, target.move);
    if (!saved && this.refocus === ticketId) this.refocus = null;
    return saved;
  }

  /** The column open when nothing is remembered: the selected Ticket's, or Ready. */
  private defaultColumn(): Status {
    return this.controller.selectedTicket?.status ?? "ready";
  }

  /**
   * Whether the open column overlays the Ticket. The Panels only learn the frame's width after they
   * are first shown, so the frame itself is measured.
   */
  private narrow(): boolean {
    const width = this.host.clientWidth;
    return width > 0 ? width < PANEL_OVERLAY_BELOW_PX : this.layout?.isOverlay() === true;
  }

  /**
   * `state` with exactly `open` open among the columns, keeping each column's width. In a narrow
   * frame a layout with no column open stays that way.
   */
  private oneOpen(state: PanelLayoutState | null, open: Status): PanelLayoutState {
    const none = remembersColumns(state) && openColumn(state) === null && this.narrow();
    return this.withOpen(state, none ? null : open);
  }

  /** `state` with only `open` open among the columns, or none, keeping each column's width. */
  private withOpen(state: PanelLayoutState | null, open: Status | null): PanelLayoutState {
    const next: Record<string, PanelLayoutEntry> = { ...state };
    for (const status of STATUSES) {
      const id = COLUMN_PANEL_ID[status];
      next[id] = { width: state?.[id]?.width ?? COLUMN_PANEL.defaultWidth, collapsed: status !== open };
    }
    return next;
  }

  /** Opens the column of the Ticket the view arrived at; in a narrow frame, collapses them all. */
  private openArrival(ticket: TicketSummary): void {
    this.open = ticket.status;
    const next = this.withOpen(this.layout.state(), this.narrow() ? null : ticket.status);
    this.layout.restore(next);
    this.keep(next);
    this.controller.arrived();
  }

  /**
   * Remembers the columns as the view shows them now, without another render, so a return finds them
   * the same. Not before the first listing: what is remembered may not be restored yet.
   */
  private keep(state: PanelLayoutState): void {
    if (!this.controller.state.loaded) return;
    this.shownLayout = this.merged(state);
    this.controller.keepLayout(this.shownLayout);
  }

  /** One layout map remembers every view's Panels; this view changes only its own. */
  private merged(state: PanelLayoutState): PanelLayoutState {
    return { ...this.controller.state.layout, ...state };
  }

  /** A Person changed the layout: keep one column open, then remember it. */
  private changed(state: PanelLayoutState): void {
    const opened = STATUSES.filter((status) => state[COLUMN_PANEL_ID[status]]?.collapsed === false);
    let next = state;
    if (opened.length > 1) {
      // A column opened: collapse the one that was open.
      this.open = opened.find((status) => status !== this.open) ?? opened[0]!;
      next = this.oneOpen(state, this.open);
      this.layout.restore(next);
    } else if (opened.length === 1) {
      this.open = opened[0]!;
    } else if (!this.layout.isOverlay()) {
      // The last open column collapsed: open it again, and keep the focus on its header.
      next = this.oneOpen(state, this.open);
      this.layout.restore(next);
      const chevron = this.columns.get(this.open)?.chevron;
      queueMicrotask(() => chevron?.focus());
    }
    this.shownLayout = this.merged(next);
    this.controller.setLayout(this.shownLayout);
  }

  /**
   * Keeps one column open in a wide frame. In a narrow frame, where the open column covers the
   * Ticket, selecting a Ticket collapses it. Either is remembered, and so is the column open by
   * default, so coming back to the Ticket finds the columns as they were left.
   */
  private followSelection(): void {
    const { selectedTicketId } = this.controller.state;
    const selected = selectedTicketId !== this.shownSelection && selectedTicketId !== null;
    this.shownSelection = selectedTicketId;
    const current = this.layout.state();
    let open = openColumn(current);
    if (open === null) {
      if (!this.narrow()) open = this.open;
    } else if (selected && this.narrow()) {
      open = null;
    }
    if (open !== openColumn(current)) this.layout.restore(this.withOpen(current, open));
    const { layout } = this.controller.state;
    if (!remembersColumns(layout) || open !== openColumn(layout)) this.keep(this.layout.state());
  }

  private renderColumns(): void {
    const root = this.layout.element.getRootNode() as Document | ShadowRoot;
    const focused = root.activeElement;
    const focusedTicket = focused instanceof HTMLElement && this.layout.element.contains(focused) ? focused.dataset.ticketId : undefined;

    const byStatus = new Map<Status, TicketSummary[]>(STATUSES.map((status) => [status, []]));
    for (const ticket of this.controller.visibleTickets({ status: false })) byStatus.get(ticket.status)?.push(ticket);
    for (const [status, column] of this.columns) {
      const tickets = byStatus.get(status) ?? [];
      column.list.patch(tickets);
      const count = String(tickets.length);
      if (column.count.textContent !== count) {
        column.count.textContent = count;
        column.count.title = countText(tickets.length);
      }
    }

    // A card moved by keyboard takes the focus once its column shows it.
    if (this.refocus !== null) {
      const card = this.card(this.refocus);
      if (card !== null && card.closest<HTMLElement>(".cloudless-panel-side__body")?.hidden === false) {
        this.refocus = null;
        card.focus({ preventScroll: true });
        return;
      }
    }
    // A card that moved to another column is a new element there; keep the focus on its Ticket.
    if (focusedTicket !== undefined && !(root.activeElement instanceof HTMLElement && root.activeElement.dataset.ticketId === focusedTicket)) {
      const card = this.card(focusedTicket);
      if (card !== null && card.closest<HTMLElement>(".cloudless-panel-side__body")?.hidden === false) card.focus({ preventScroll: true });
    }
  }
}
