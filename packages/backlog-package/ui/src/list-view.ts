/**
 * The List view: the filtered Tickets grouped by Epic in the left Panel `list`, and the selected
 * Ticket as the main view. Selecting a Ticket patches the rows in place, so the list keeps its
 * rows, scroll position and focus (TEAM.SYS.BACKLOG-R08).
 */
import { createPanelLayout } from "@cloudless/package-ui-sdk";
import type { PanelLayout, PanelLayoutState } from "@cloudless/package-ui-sdk";
import type { Epic, TicketSummary } from "./contract.generated";
import { MAX_TITLE, PRIORITY_LABEL, STATUS_LABEL } from "./controller";
import type { BacklogController, ControllerState } from "./controller";
import { TicketDetailView } from "./detail";
import { KIT, button, icon, inlineForm, rebuildKeepingPlace, statusIcon } from "./dom";
import { Listbox } from "./listbox";

/** The List view's Panel: its id in the remembered layout, and its widths in CSS pixels. */
export const LIST_PANEL = { id: "list", defaultWidth: 340, minWidth: 220, maxWidth: 720 } as const;

/** One view of the Backlog, mounted into the page below the filter row. */
export type BacklogViewPart = {
  render(): void;
  dispose(): void;
};

export class ListView implements BacklogViewPart {
  private readonly controller: BacklogController;
  private readonly root: Node;
  private readonly layout: PanelLayout;
  /** The controller layout the Panel last showed; a different one (restored state) is applied. */
  private shownLayout: PanelLayoutState | null;
  private readonly detail: TicketDetailView;
  private readonly list: HTMLUListElement;
  private readonly addTicket: HTMLButtonElement;
  private readonly createSlot: HTMLElement;
  private readonly ticketForm: ReturnType<typeof inlineForm>;
  /** Asks for the new Ticket's Epic when All Epics is chosen. */
  private readonly createEpic: Listbox<string>;
  private creating = false;
  private createGeneration = 0;
  private createEpicKey = "";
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

    this.addTicket = icon("plus", "New Ticket", () => {
      this.createGeneration++;
      this.creating = true;
      this.render();
      if (this.controller.state.filters.epicId === null && this.createEpic.value === null) this.createEpic.button.focus();
      else this.ticketForm.input.focus();
    });
    this.addTicket.classList.add("ticket-add");

    this.createEpic = new Listbox<string>({
      label: "Epic for the new Ticket", className: "ticket-create-epic", value: null, placeholder: "Choose an Epic…", options: [],
      onChange: () => {
        this.createGeneration++;
        this.ticketForm.input.focus();
      },
    });
    this.ticketForm = inlineForm({
      label: "New Ticket title", placeholder: "New Ticket title", submitLabel: "Create",
      maxLength: MAX_TITLE, className: "ticket-create", currentDraft: () => this.createGeneration,
      onSubmit: async (value) => {
        const epicId = this.createTarget();
        if (epicId === null) {
          this.createEpic.button.setAttribute("aria-invalid", "true");
          this.createEpic.button.focus();
          return false;
        }
        const generation = this.createGeneration;
        const ok = await controller.createTicket(epicId, value);
        if (ok && generation === this.createGeneration && this.creating) {
          this.creating = false;
          this.render();
        }
        return ok;
      },
    });
    this.ticketForm.input.addEventListener("input", () => { this.createGeneration++; });
    this.ticketForm.form.prepend(this.createEpic.element);
    this.ticketForm.form.append(icon("x", "Cancel", () => {
      this.createGeneration++;
      this.creating = false;
      this.render();
      this.addTicket.focus();
    }));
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
    this.renderCreate(state);
    if (this.listChanged(state)) this.renderList(state);
    this.markSelected(state.selectedTicketId);
    this.detail.render();
  }

  dispose(): void {
    this.dismissMenu();
    this.createEpic.dispose();
    this.detail.dispose();
    this.layout.dispose();
    this.root.removeEventListener("click", this.onOutsideClick);
    this.root.removeEventListener("keydown", this.onEscape);
    document.removeEventListener("click", this.onOutsideClick);
  }

  /** The Epic a new Ticket goes in: the chosen Epic, or the one picked in the form under All Epics. */
  private createTarget(): string | null {
    const chosen = this.controller.state.filters.epicId;
    if (chosen !== null) return chosen;
    const picked = this.createEpic.value;
    return picked !== null && this.openEpics().some((epic) => epic.epicId === picked) ? picked : null;
  }

  private openEpics(): readonly Epic[] {
    return this.controller.visibleEpics.filter((epic) => !epic.archived);
  }

  private renderCreate(state: ControllerState): void {
    const chosen = this.controller.chosenEpic;
    const allEpics = state.filters.epicId === null;
    // A new Ticket needs an Epic that is not archived.
    const possible = allEpics ? this.openEpics().length > 0 : chosen !== null && !chosen.archived;
    this.addTicket.hidden = !possible;
    if (!possible && this.creating) {
      this.creating = false;
      this.createGeneration++;
      this.ticketForm.input.value = "";
    }
    this.addTicket.setAttribute("aria-expanded", String(this.creating));
    this.createEpic.element.hidden = !allEpics;
    const options = this.openEpics().map((epic) => ({ value: epic.epicId, label: epic.title }));
    const key = JSON.stringify(options);
    if (key !== this.createEpicKey) {
      this.createEpicKey = key;
      this.createEpic.setOptions(options);
    }
    if (this.createEpic.value !== null) this.createEpic.button.removeAttribute("aria-invalid");
    this.ticketForm.input.setAttribute("aria-label", allEpics || chosen === null ? "New Ticket title" : `New Ticket title in ${chosen.title}`);
    this.ticketForm.submit.disabled = state.busy;
    if (this.creating) {
      if (this.createSlot.firstChild !== this.ticketForm.form) this.createSlot.replaceChildren(this.ticketForm.form);
    } else if (this.createSlot.firstChild !== null) {
      this.createSlot.replaceChildren();
    }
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
    const menuFocus = this.activeMenuButton?.dataset.treeFocus;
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
    select.dataset.treeFocus = `ticket:select:${ticket.ticketId}`;
    if (selectedTicketId === ticket.ticketId) select.setAttribute("aria-current", "true");
    const trigger = icon("more", `Actions for ${ticket.title}`, () => {});
    trigger.dataset.treeFocus = `ticket:actions:${ticket.ticketId}`;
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
