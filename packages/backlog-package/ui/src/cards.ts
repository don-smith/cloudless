/**
 * Ticket cards, rendered keyed. A `CardList` owns one container (a Board cell, or a column Panel in
 * the Ticket view) and keeps a `ticketId → card` map for it. Each patch fills again only the cards
 * whose shown values changed, moves cards into order and removes the cards that left. It never
 * rebuilds the container, so about 500 cards stay workable and focus and scroll are kept
 * (TEAM.SYS.BACKLOG-R08).
 *
 * A card is focusable (`tabindex=0`, `role=button`) and carries `data-ticket-id`, so drag and the
 * keyboard move (`drag.ts`) can find it. A click or Enter selects its Ticket; Space picks it up.
 */
import type { TicketSummary } from "./contract.generated";
import { PRIORITY_LABEL, STATUS_LABEL, sortCards } from "./controller";
import type { BacklogController } from "./controller";
import { statusIcon } from "./dom";

/** What a card shows, as one comparable key; a card is filled again only when it changes. */
function cardKey(ticket: TicketSummary, assignee: string, pending: boolean, selected: boolean): string {
  const checklist = ticket.checklist === undefined ? "" : `${ticket.checklist.done}/${ticket.checklist.total}`;
  return [ticket.ref, ticket.title, ticket.status, ticket.priority, assignee, checklist,
    ticket.archived, pending, selected].join("\u0000");
}

type Card = { item: HTMLLIElement; card: HTMLElement; key: string };

function span(className: string, text?: string): HTMLSpanElement {
  const element = document.createElement("span");
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** Fills a card with its Ticket's ref, status icon, title, priority, assignee and checklist counts. */
function fill(card: HTMLElement, ticket: TicketSummary, assignee: string, pending: boolean, selected: boolean): void {
  card.dataset.status = ticket.status;
  card.dataset.priority = ticket.priority;
  card.classList.toggle("is-archived", ticket.archived);
  card.classList.toggle("is-pending", pending);
  if (pending) card.setAttribute("aria-busy", "true");
  else card.removeAttribute("aria-busy");
  if (selected) card.setAttribute("aria-current", "true");
  else card.removeAttribute("aria-current");

  const top = span("card-top");
  const status = statusIcon(ticket.status);
  status.removeAttribute("aria-hidden");
  status.setAttribute("role", "img");
  status.setAttribute("aria-label", STATUS_LABEL[ticket.status]);
  top.append(span("ticket-ref card-ref", `#${ticket.ref}`), status);
  if (ticket.checklist !== undefined) {
    const { done, total } = ticket.checklist;
    const counts = span("card-checklist", `${done}/${total}`);
    counts.title = `${done} of ${total} checklist items done`;
    counts.setAttribute("aria-label", counts.title);
    if (done === total) counts.classList.add("is-complete");
    top.append(counts);
  }
  const title = span("card-title", ticket.title + (ticket.archived ? " (archived)" : ""));
  const meta = span("card-meta");
  meta.append(span(`card-priority priority-${ticket.priority}`, PRIORITY_LABEL[ticket.priority]),
    span("card-assignee", assignee));
  card.replaceChildren(top, title, meta);
}

/**
 * The cards of one container, keyed by Ticket ID. `patch` takes the Tickets the container should
 * show, in any order, and puts them in card order.
 */
export class CardList {
  readonly element: HTMLUListElement;
  private readonly controller: BacklogController;
  private readonly cards = new Map<string, Card>();

  constructor(controller: BacklogController, label: string) {
    this.controller = controller;
    this.element = document.createElement("ul");
    this.element.className = "card-list";
    this.element.setAttribute("aria-label", label);
  }

  /** Changes the list's accessible name. */
  setLabel(label: string): void {
    if (this.element.getAttribute("aria-label") !== label) this.element.setAttribute("aria-label", label);
  }

  /** The card showing a Ticket, if this list holds it. */
  card(ticketId: string): HTMLElement | null {
    return this.cards.get(ticketId)?.card ?? null;
  }

  get size(): number {
    return this.cards.size;
  }

  /**
   * Shows `tickets` in card order. Fills again only the cards whose shown values changed, moves
   * the others into place and removes the cards that left. Returns how many cards were filled
   * (created or changed).
   */
  patch(tickets: readonly TicketSummary[]): number {
    const { selectedTicketId } = this.controller.state;
    const ordered = sortCards(tickets);
    const keep = new Set(ordered.map((ticket) => ticket.ticketId));
    const root = this.element.getRootNode() as Document | ShadowRoot;
    const focused = root.activeElement;
    const focusedHere = focused instanceof HTMLElement && this.element.contains(focused) ? focused : null;

    for (const [ticketId, entry] of this.cards) {
      if (!keep.has(ticketId)) {
        entry.item.remove();
        this.cards.delete(ticketId);
      }
    }
    let filled = 0;
    let at: ChildNode | null = this.element.firstChild;
    for (const ticket of ordered) {
      const assignee = this.controller.labelForAssignee(ticket.assignee);
      const pending = this.controller.pending(ticket.ticketId);
      const selected = selectedTicketId === ticket.ticketId;
      const key = cardKey(ticket, assignee, pending, selected);
      let entry = this.cards.get(ticket.ticketId);
      if (entry === undefined) {
        entry = this.create(ticket.ticketId);
        this.cards.set(ticket.ticketId, entry);
      }
      if (entry.key !== key) {
        fill(entry.card, ticket, assignee, pending, selected);
        entry.key = key;
        filled++;
      }
      if (at === entry.item) at = at.nextSibling;
      else this.element.insertBefore(entry.item, at);
    }
    // Moving a node can take focus from it; give it back where it was.
    if (focusedHere !== null && focusedHere.isConnected && root.activeElement !== focusedHere) focusedHere.focus({ preventScroll: true });
    return filled;
  }

  /** Removes every card. */
  clear(): void {
    this.cards.clear();
    this.element.replaceChildren();
  }

  private create(ticketId: string): Card {
    const item = document.createElement("li");
    item.className = "card-item";
    const card = document.createElement("div");
    card.className = "backlog-card";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.dataset.ticketId = ticketId;
    card.addEventListener("click", () => this.controller.selectTicket(ticketId));
    card.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      this.controller.selectTicket(ticketId);
    });
    item.append(card);
    return { item, card, key: "" };
  }
}
