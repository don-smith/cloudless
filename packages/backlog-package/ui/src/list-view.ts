/**
 * The List view: the filtered Tickets grouped by Epic in the left Panel `list`, and the selected
 * Ticket as the main view. Selecting a Ticket patches the rows in place, so the list keeps its
 * rows, scroll position and focus (TEAM.SYS.BACKLOG-R08).
 */
import { createPanelLayout } from "@cloudless/package-ui-sdk";
import type { PanelLayout, PanelLayoutState } from "@cloudless/package-ui-sdk";
import type { Epic, TicketSummary } from "./contract.generated";
import { PRIORITY_LABEL, STATUS_LABEL } from "./controller";
import type { BacklogController, ControllerState } from "./controller";
import { TicketDetailView } from "./detail";
import { KIT, button, icon, rebuildKeepingPlace, statusIcon } from "./dom";
import { NewTicketForm } from "./ticket-create";
import type { BacklogView } from "./view";

/** The List view's Panel: its id in the remembered layout, and its widths in CSS pixels. */
export const LIST_PANEL = { id: "list", defaultWidth: 340, minWidth: 220, maxWidth: 720 } as const;

export class ListView implements BacklogView {
  private readonly controller: BacklogController;
  private readonly root: Node;
  private readonly layout: PanelLayout;
  /** The controller layout the Panel last showed; a different one (restored state) is applied. */
  private shownLayout: PanelLayoutState | null;
  private readonly detail: TicketDetailView;
  private readonly list: HTMLUListElement;
  private readonly addTicket: HTMLButtonElement;
  private readonly createSlot: HTMLElement;
  private readonly newTicket: NewTicketForm;
  /** The state the list was last built from; selecting or typing in the Ticket leaves it alone. */
  private listInputs: readonly unknown[] = [];
  private activeMenu: HTMLElement | null = null;
  private activeMenuButton: HTMLButtonElement | null = null;

  private readonly onOutsideClick = (event: Event): void => {
    if (this.activeMenu && !event.composedPath().includes(this.activeMenu)
      && !event.composedPath().includes(this.activeMenuButton as EventTarget)) this.dismissMenu();
  };
  private readonly onEscape = (event: Event): void => {
    if ((event as KeyboardEvent).key === "Escape" && this.activeMenu) {
      const trigger = this.activeMenuButton;
      this.dismissMenu();
      trigger?.focus();
      (event as KeyboardEvent).preventDefault();
    }
  };

  constructor(host: HTMLElement, controller: BacklogController, follow: (href: string) => void) {
    this.controller = controller;
    this.root = host.getRootNode();

    this.newTicket = new NewTicketForm(controller, (cancelled) => {
      this.render();
      if (cancelled) this.addTicket.focus();
    });
    this.addTicket = icon("plus", "New Ticket", () => this.newTicket.open());
    this.addTicket.classList.add("ticket-add");
    this.createSlot = document.createElement("div");
    this.createSlot.className = "ticket-create-slot";

    this.list = document.createElement("ul");
    this.list.className = "ticket-list";
    this.list.setAttribute("aria-label", "Tickets");
    const content = document.createElement("div");
    content.className = "list-panel";
    content.append(this.createSlot, this.list);

    const main = document.createElement("section");
    main.className = "ticket-detail";
    main.setAttribute("aria-label", "Ticket");
    this.detail = new TicketDetailView(main, controller, follow);

    this.shownLayout = controller.state.layout;
    this.layout = createPanelLayout({
      root: host,
      left: [{ ...LIST_PANEL, title: "Tickets", content, actions: [this.addTicket] }],
      main,
      state: this.shownLayout,
      onChange: (state) => {
        // One layout map remembers every view's Panels; this view changes only its own.
        const merged = { ...this.controller.state.layout, ...state };
        this.shownLayout = merged;
        this.controller.setLayout(merged);
      },
    });
    this.root.addEventListener("click", this.onOutsideClick);
    this.root.addEventListener("keydown", this.onEscape);
    document.addEventListener("click", this.onOutsideClick);
  }

  render(): void {
    const state = this.controller.state;
    if (state.layout !== this.shownLayout) {
      this.shownLayout = state.layout;
      this.layout.restore(this.shownLayout);
    }
    this.renderCreate();
    if (this.listChanged(state)) this.renderList(state);
    this.markSelected(state.selectedTicketId);
    this.detail.render();
  }

  dispose(): void {
    this.dismissMenu();
    this.newTicket.dispose();
    this.detail.dispose();
    this.layout.dispose();
    this.root.removeEventListener("click", this.onOutsideClick);
    this.root.removeEventListener("keydown", this.onEscape);
    document.removeEventListener("click", this.onOutsideClick);
  }

  private renderCreate(): void {
    this.newTicket.render();
    this.addTicket.hidden = !this.newTicket.possible;
    this.addTicket.setAttribute("aria-expanded", String(this.newTicket.isOpen));
    this.newTicket.place(this.createSlot);
  }

  /** Whether the list's inputs changed since it was last built. */
  private listChanged(state: ControllerState): boolean {
    // Ticket selection is patched in place by `markSelected`, so choosing a Ticket keeps the list,
    // its scroll position and its focus as they are.
    const inputs = [state.snapshot, state.loaded, state.showArchived, state.filters, state.busy];
    const same = inputs.length === this.listInputs.length && inputs.every((value, index) => value === this.listInputs[index]);
    this.listInputs = inputs;
    return !same;
  }

  /** Marks the selected Ticket's row as current, and no other. */
  private markSelected(ticketId: string | null): void {
    for (const select of this.list.querySelectorAll<HTMLButtonElement>(".ticket-title")) {
      const row = select.closest<HTMLElement>(".ticket-row");
      if (row?.dataset.ticketId === ticketId) select.setAttribute("aria-current", "true");
      else select.removeAttribute("aria-current");
    }
  }

  private renderList(state: ControllerState): void {
    const menuFocus = this.activeMenuButton?.dataset.focusKey;
    this.dismissMenu();
    rebuildKeepingPlace(this.list, menuFocus, () => {
      const groups = this.controller.ticketGroups();
      this.list.replaceChildren(...groups.map(({ epic, tickets }) => this.group(epic, tickets)));
      if (groups.every((group) => group.tickets.length === 0)) {
        const empty = document.createElement("li");
        empty.className = "backlog-empty";
        empty.textContent = !state.loaded ? "Loading…"
          : state.snapshot.epics.length === 0 ? "Create an Epic to add Tickets."
            : state.snapshot.tickets.length === 0 ? "No Tickets yet." : "No matching Tickets.";
        this.list.append(empty);
      }
    });
  }

  private group(epic: Epic, tickets: readonly TicketSummary[]): HTMLLIElement {
    const item = document.createElement("li");
    item.className = "ticket-group";
    item.dataset.epicId = epic.epicId;
    if (epic.archived) item.classList.add("is-archived");
    const heading = document.createElement("p");
    heading.className = "ticket-group-title";
    const title = document.createElement("span");
    title.className = "epic-title";
    title.textContent = epic.archived ? `${epic.title} (archived)` : epic.title;
    const count = document.createElement("span");
    count.className = "epic-count";
    count.textContent = String(tickets.length);
    count.title = `${tickets.length} ${tickets.length === 1 ? "Ticket" : "Tickets"} shown`;
    heading.append(title, count);
    const rows = document.createElement("ul");
    rows.className = "ticket-group-list";
    rows.setAttribute("aria-label", `Tickets in ${epic.title}`);
    rows.append(...tickets.map((ticket) => this.row(ticket)));
    item.append(heading, rows);
    return item;
  }

  private row(ticket: TicketSummary): HTMLLIElement {
    const { busy, selectedTicketId } = this.controller.state;
    const row = document.createElement("li");
    row.className = "ticket-row";
    row.dataset.ticketId = ticket.ticketId;
    if (ticket.archived) row.classList.add("is-archived");
    const select = button("", "ticket-title", () => this.controller.selectTicket(ticket.ticketId));
    const reference = document.createElement("span");
    reference.className = "ticket-ref";
    reference.textContent = `#${ticket.ref}`;
    const status = statusIcon(ticket.status);
    status.removeAttribute("aria-hidden");
    status.setAttribute("role", "img");
    status.setAttribute("aria-label", STATUS_LABEL[ticket.status]);
    const label = document.createElement("span");
    label.className = "ticket-title-text";
    label.textContent = ticket.title + (ticket.archived ? " (archived)" : "");
    const meta = document.createElement("span");
    meta.className = `ticket-meta priority-${ticket.priority}`;
    meta.textContent = PRIORITY_LABEL[ticket.priority];
    select.append(reference, status, label, meta);
    select.dataset.focusKey = `ticket:select:${ticket.ticketId}`;
    if (selectedTicketId === ticket.ticketId) select.setAttribute("aria-current", "true");
    const trigger = icon("more", `Actions for ${ticket.title}`, () => {});
    trigger.dataset.focusKey = `ticket:actions:${ticket.ticketId}`;
    const actions = document.createElement("div");
    actions.className = "ticket-actions action-menu";
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", `Actions for ${ticket.title}`);
    const archive = button(ticket.archived ? "Restore" : "Archive", KIT.secondary, () => {
      this.dismissMenu();
      if (trigger.isConnected) trigger.focus();
      void (ticket.archived ? this.controller.restoreTicket(ticket.ticketId) : this.controller.archiveTicket(ticket.ticketId));
    });
    archive.disabled = busy;
    actions.append(archive);
    this.menu(row, trigger, actions);
    row.append(select, trigger);
    return row;
  }

  private dismissMenu(): void {
    this.activeMenu?.remove();
    this.activeMenuButton?.setAttribute("aria-expanded", "false");
    this.activeMenu = null;
    this.activeMenuButton = null;
  }

  private menu(row: HTMLElement, trigger: HTMLButtonElement, actions: HTMLElement): void {
    trigger.setAttribute("aria-expanded", "false");
    trigger.addEventListener("click", () => {
      if (this.activeMenuButton === trigger) { this.dismissMenu(); return; }
      this.dismissMenu();
      row.append(actions);
      this.activeMenu = actions;
      this.activeMenuButton = trigger;
      trigger.setAttribute("aria-expanded", "true");
      (actions.querySelector("button") as HTMLButtonElement | null)?.focus();
    });
  }
}
