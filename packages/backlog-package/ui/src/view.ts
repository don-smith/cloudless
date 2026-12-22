import { createPanelLayout } from "@cloudless/package-ui-sdk";
import type { PanelLayout, PanelLayoutState } from "@cloudless/package-ui-sdk";
import type { Epic, Priority, TicketSummary } from "./contract.generated";
import { MAX_TITLE, PRIORITIES, PRIORITY_LABEL, STATUSES, STATUS_LABEL, TICKETS_PANEL_ID } from "./controller";
import type { BacklogController, ControllerState, StatusFilter } from "./controller";
import { TicketDetailView } from "./detail";
import { Listbox } from "./listbox";

const KIT = {
  primary: "cloudless-control cloudless-control--primary",
  secondary: "cloudless-control cloudless-control--secondary",
  field: "cloudless-field",
  input: "cloudless-input",
  notice: "cloudless-notice",
  noticeDanger: "cloudless-notice cloudless-notice--danger",
} as const;

const AVAILABILITY_LABEL = {
  current: "Up to date",
  catching_up: "Catching up",
  offline: "Offline",
  waiting_for_history_access: "Waiting for history access",
} as const;

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}

const ICON_PATHS = {
  plus: "M12 5v14 M5 12h14", x: "M5 5l14 14 M19 5L5 19",
  more: "M5 12h.01 M12 12h.01 M19 12h.01",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  eyeOff: "M3 3l18 18 M10.5 5.2A11 11 0 0 1 12 5c6.5 0 10 7 10 7a16 16 0 0 1-3.1 4.1 M6.1 6.1C3.4 8 2 12 2 12s3.5 7 10 7c1.5 0 2.9-.4 4.1-1",
} as const;

/** The Epics panel's id in the remembered layout, and its widths in CSS pixels. */
export const EPICS_PANEL = { id: "epics", defaultWidth: 220, minWidth: 160, maxWidth: 480 } as const;
/** The Tickets panel's id in the remembered layout, and its widths in CSS pixels. */
export const TICKETS_PANEL = { id: TICKETS_PANEL_ID, defaultWidth: 320, minWidth: 220, maxWidth: 720 } as const;

function icon(name: keyof typeof ICON_PATHS, label: string, onClick: () => void, tooltip = false): HTMLButtonElement {
  const control = button("", "backlog-icon", onClick);
  control.setAttribute("aria-label", label);
  control.title = label;
  control.append(svgIcon(name));
  if (tooltip) {
    control.classList.add("backlog-tooltip-control");
    const hint = document.createElement("span");
    hint.className = "control-tooltip";
    hint.setAttribute("role", "tooltip");
    hint.setAttribute("aria-hidden", "true");
    hint.textContent = label;
    control.append(hint);
  }
  return control;
}

function svgIcon(name: keyof typeof ICON_PATHS): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

function updateIcon(control: HTMLButtonElement, name: keyof typeof ICON_PATHS, label: string): void {
  control.setAttribute("aria-label", label);
  control.title = label;
  control.querySelector("path")?.setAttribute("d", ICON_PATHS[name]);
  const hint = control.querySelector(".control-tooltip");
  if (hint) hint.textContent = label;
}

/** A one-field form built once; the view only patches its disabled state. */
function inlineForm(options: {
  label: string;
  placeholder: string;
  submitLabel: string;
  maxLength: number;
  className: string;
  onSubmit: (value: string) => Promise<boolean>;
  currentDraft?: () => number;
}): { form: HTMLFormElement; input: HTMLInputElement; submit: HTMLButtonElement } {
  const form = document.createElement("form");
  form.className = `${options.className} ${KIT.field}`;
  const input = document.createElement("input");
  input.className = KIT.input;
  input.type = "text";
  input.required = true;
  // HTML maxLength counts UTF-16 units, while the published limit counts characters.
  input.maxLength = options.maxLength * 2;
  let inputRevision = 0;
  input.addEventListener("input", () => { inputRevision++; input.setCustomValidity(""); });
  input.placeholder = options.placeholder;
  input.setAttribute("aria-label", options.label);
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = KIT.primary;
  submit.textContent = options.submitLabel;
  form.append(input, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) return;
    if ([...value].length > options.maxLength) {
      input.setCustomValidity(`${options.label} must be at most ${options.maxLength} characters.`);
      input.reportValidity();
      return;
    }
    const revision = inputRevision;
    const draft = options.currentDraft?.();
    void options.onSubmit(value).then((ok) => {
      if (ok && revision === inputRevision && draft === options.currentDraft?.()) input.value = "";
    });
  });
  return { form, input, submit };
}

type FilterValue<V extends string> = V | "all";

/** Rebuilds a list, keeping where it was scrolled to and the focus (by `data-tree-focus` key). */
function rebuildKeepingPlace(list: HTMLElement, focusFallback: string | undefined, rebuild: () => void): void {
  const root = list.getRootNode() as ShadowRoot | Document;
  const focused = root.activeElement;
  const inList = focused !== null && list.contains(focused);
  const focusKey = inList ? (focused as HTMLElement).dataset.treeFocus ?? focusFallback : undefined;
  const selection = inList && focused instanceof HTMLInputElement
    ? { start: focused.selectionStart, end: focused.selectionEnd } : null;
  const { scrollTop } = list;
  rebuild();
  if (inList) {
    const next = focused instanceof HTMLElement && list.contains(focused) ? focused
      : [...list.querySelectorAll<HTMLElement>("[data-tree-focus]")].find((control) => control.dataset.treeFocus === focusKey);
    next?.focus({ preventScroll: true });
    if (next === focused && selection && focused instanceof HTMLInputElement
      && selection.start !== null && selection.end !== null) {
      focused.setSelectionRange(selection.start, selection.end);
    }
  }
  list.scrollTop = scrollTop;
}

/**
 * Builds the Backlog DOM once and updates regions in place: the Epics panel, the Tickets panel
 * for the current Epic, and the selected Ticket as the main view, laid out by the SDK panels. The
 * create forms and filter dropdowns persist across renders so a remote change never discards what
 * a Member is doing.
 */
export class BacklogView {
  private readonly page: HTMLElement;
  private readonly status: HTMLElement;
  private readonly warnings: HTMLElement;
  private readonly error: HTMLElement;
  private readonly undoNotice: HTMLElement;
  private readonly undoText: HTMLElement;
  private readonly epicList: HTMLUListElement;
  private readonly ticketList: HTMLUListElement;
  private readonly ticketsHeading: HTMLElement;
  private readonly addTicket: HTMLButtonElement;
  private readonly epicForm: ReturnType<typeof inlineForm>;
  private readonly ticketForm: ReturnType<typeof inlineForm>;
  private readonly archivedToggle: HTMLButtonElement;
  private readonly priorityFilter: Listbox<FilterValue<Priority>>;
  private readonly statusFilter: Listbox<FilterValue<StatusFilter>>;
  private readonly layout: PanelLayout;
  /** The controller layout the panels last showed; a different one (restored state) is applied. */
  private shownLayout: PanelLayoutState | null = null;
  /** Every panel's state as last shown, to tell which panel a change opened. */
  private panelState: PanelLayoutState;
  private readonly clearPriority: HTMLButtonElement;
  private readonly clearStatus: HTMLButtonElement;
  private readonly detail: TicketDetailView;
  /** The state the lists were last built from; typing in the detail pane leaves them alone. */
  private treeInputs: readonly unknown[] = [];
  private readonly controller: BacklogController;
  /** `"epic"` while the New Epic form shows, an Epic ID while its Add Ticket form shows. */
  private createTarget: string | null = null;
  private createGeneration = 0;
  private activeMenu: HTMLElement | null = null;
  private activeMenuButton: HTMLButtonElement | null = null;
  private menuListbox: Listbox<string> | null = null;
  private renameForm: ReturnType<typeof inlineForm> | null = null;
  private renameTarget: string | null = null;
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

  constructor(root: ShadowRoot | HTMLElement, controller: BacklogController, title: string, follow: (href: string) => void = () => undefined) {
    this.controller = controller;
    this.page = document.createElement("div");
    this.page.className = "cloudless-page backlog-page";

    const header = document.createElement("header");
    header.className = "cloudless-page-header";
    const heading = document.createElement("h1");
    heading.className = "cloudless-page-title";
    heading.textContent = title;
    this.status = document.createElement("p");
    this.status.className = "availability";
    this.status.setAttribute("role", "status");
    header.append(heading, this.status);

    this.warnings = document.createElement("div");
    this.warnings.className = "backlog-warnings";
    this.error = document.createElement("p");
    this.error.className = KIT.noticeDanger;
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;

    // The latest immediate change, with Undo and a close X (never "Dismiss").
    this.undoNotice = document.createElement("div");
    this.undoNotice.className = `${KIT.notice} backlog-undo`;
    this.undoNotice.setAttribute("role", "status");
    this.undoNotice.hidden = true;
    this.undoText = document.createElement("span");
    this.undoText.className = "backlog-undo-text";
    const close = icon("x", "Close", () => controller.closeUndo());
    close.classList.add("backlog-undo-close");
    this.undoNotice.append(this.undoText, button("Undo", `${KIT.secondary} backlog-undo-action`, () => void controller.undo()), close);

    const shell = document.createElement("div");
    shell.className = "backlog-shell";

    // --- Epics panel ---
    this.archivedToggle = icon("eyeOff", "Show archived", () => controller.toggleArchived(), true);
    this.archivedToggle.classList.add("archived-toggle");
    this.archivedToggle.setAttribute("aria-pressed", "false");
    const addEpic = icon("plus", "New Epic", () => {
      this.createGeneration++;
      this.createTarget = "epic";
      this.refresh();
      this.epicForm.input.focus();
    });
    addEpic.classList.add("epic-add");
    this.epicList = document.createElement("ul");
    this.epicList.className = "epic-list";
    this.epicList.setAttribute("aria-label", "Epics");

    // --- filters (built once) ---
    const filters = document.createElement("div");
    filters.className = "backlog-filters";
    this.priorityFilter = new Listbox<FilterValue<Priority>>({
      label: "Priority filter",
      className: "priority-filter",
      value: "all",
      options: [{ value: "all", label: "All priorities" }, ...PRIORITIES.map((value) => ({ value, label: PRIORITY_LABEL[value] }))],
      onChange: (value) => controller.setPriorityFilter(value === "all" ? null : value),
    });
    this.statusFilter = new Listbox<FilterValue<StatusFilter>>({
      label: "Status filter",
      className: "status-filter",
      value: "not_done",
      options: [{ value: "not_done", label: "Not done" }, { value: "all", label: "All statuses" },
        ...STATUSES.map((value) => ({ value, label: STATUS_LABEL[value] }))],
      onChange: (value) => controller.setStatusFilter(value === "all" ? null : value),
    });
    this.clearPriority = icon("x", "Clear priority filter", () => {
      controller.setPriorityFilter(null);
      this.priorityFilter.button.focus();
    });
    this.clearPriority.classList.add("filter-clear");
    this.clearStatus = icon("x", "Clear status filter", () => {
      controller.setStatusFilter(null);
      this.statusFilter.button.focus();
    });
    this.clearStatus.classList.add("filter-clear");
    const priorityGroup = document.createElement("div");
    priorityGroup.className = "backlog-filter";
    priorityGroup.append(this.priorityFilter.element, this.clearPriority);
    const statusGroup = document.createElement("div");
    statusGroup.className = "backlog-filter";
    statusGroup.append(this.statusFilter.element, this.clearStatus);
    filters.append(priorityGroup, statusGroup);

    this.epicForm = inlineForm({
      label: "New Epic title", placeholder: "New Epic", submitLabel: "Add",
      maxLength: MAX_TITLE, className: "epic-create", currentDraft: () => this.createGeneration,
      onSubmit: async (value) => {
        const generation = this.createGeneration;
        const ok = await controller.createEpic(value);
        if (ok && generation === this.createGeneration && this.createTarget === "epic") {
          this.createTarget = null;
          this.refresh();
        }
        return ok;
      },
    });
    this.ticketForm = inlineForm({
      label: "New Ticket title", placeholder: "New Ticket title", submitLabel: "Create",
      maxLength: MAX_TITLE, className: "ticket-create", currentDraft: () => this.createGeneration,
      onSubmit: async (value) => {
        const target = this.createTarget;
        const generation = this.createGeneration;
        if (target === null || target === "epic") return false;
        const ok = await controller.createTicket(target, value);
        if (ok && generation === this.createGeneration && this.createTarget === target) {
          this.createTarget = null;
          this.refresh();
        }
        return ok;
      },
    });
    this.epicForm.input.addEventListener("input", () => { this.createGeneration++; });
    this.ticketForm.input.addEventListener("input", () => { this.createGeneration++; });
    const cancelCreate = () => { this.createGeneration++; this.createTarget = null; this.refresh(); };
    this.epicForm.form.append(icon("x", "Cancel", cancelCreate));
    this.ticketForm.form.append(icon("x", "Cancel", cancelCreate));

    // --- Tickets panel: the current Epic's Tickets ---
    this.ticketsHeading = document.createElement("p");
    this.ticketsHeading.className = "tickets-epic";
    this.addTicket = icon("plus", "Add Ticket", () => {
      const epic = this.controller.currentEpic;
      if (epic === null || epic.archived) return;
      this.createGeneration++;
      this.createTarget = epic.epicId;
      this.refresh();
      this.ticketForm.input.focus();
    });
    this.addTicket.classList.add("ticket-add");
    this.ticketList = document.createElement("ul");
    this.ticketList.className = "ticket-list";
    const tickets = document.createElement("div");
    tickets.className = "tickets-panel";
    tickets.append(this.ticketsHeading, filters, this.ticketList);

    // --- detail pane ---
    const detail = document.createElement("section");
    detail.className = "ticket-detail";
    detail.setAttribute("aria-label", "Ticket");
    this.detail = new TicketDetailView(detail, controller, follow);

    this.page.append(header, this.warnings, this.error, this.undoNotice, shell);
    this.layout = createPanelLayout({
      root: shell,
      left: [
        { ...EPICS_PANEL, title: "Epics", content: this.epicList, actions: [this.archivedToggle, addEpic] },
        { ...TICKETS_PANEL, title: "Tickets", content: tickets, actions: [this.addTicket] },
      ],
      main: detail,
      onChange: (state) => this.layoutChanged(state),
    });
    this.panelState = this.layout.state();
    root.addEventListener("click", this.onOutsideClick);
    root.addEventListener("keydown", this.onEscape);
    document.addEventListener("click", this.onOutsideClick);
    root.append(this.page);
  }

  render(): void {
    const { snapshot, busy, error, showArchived, filters, loaded } = this.controller.state;
    this.status.textContent = AVAILABILITY_LABEL[snapshot.availability];
    updateIcon(this.archivedToggle, showArchived ? "eye" : "eyeOff", showArchived ? "Hide archived" : "Show archived");
    this.archivedToggle.setAttribute("aria-pressed", String(showArchived));
    this.warnings.replaceChildren(...snapshot.warnings.map((text) => {
      const notice = document.createElement("p");
      notice.className = KIT.notice;
      notice.textContent = text;
      return notice;
    }));
    this.error.hidden = error === null;
    this.error.textContent = error ?? "";
    const { undo } = this.controller.state;
    this.undoNotice.hidden = undo === null;
    this.undoText.textContent = undo?.text ?? "";
    this.priorityFilter.setValue(filters.priority ?? "all");
    this.statusFilter.setValue(filters.status ?? "all");
    if (this.controller.state.layout !== this.shownLayout) {
      this.shownLayout = this.controller.state.layout;
      this.layout.restore(this.shownLayout);
      this.panelState = this.layout.state();
    }
    const epic = this.controller.currentEpic;
    this.ticketsHeading.textContent = epic === null ? "" : epic.title + (epic.archived ? " (archived)" : "");
    this.ticketsHeading.hidden = epic === null;
    this.addTicket.hidden = epic === null || epic.archived;
    this.ticketList.setAttribute("aria-label", epic === null ? "Tickets" : `Tickets in ${epic.title}`);
    this.clearPriority.hidden = filters.priority === null;
    this.clearStatus.hidden = filters.status === null;
    this.epicForm.submit.disabled = busy;
    if (this.createTarget !== null && this.createTarget !== "epic"
      && !this.controller.visibleEpics.some((epic) => epic.epicId === this.createTarget && !epic.archived)) {
      this.createGeneration++;
      this.createTarget = null;
      this.ticketForm.input.value = "";
    }
    this.ticketForm.submit.disabled = busy;
    if (this.treeChanged(this.controller.state, epic)) this.renderLists(loaded, epic);
    this.markSelected(this.controller.state.selectedTicketId);
    this.detail.render();
  }

  /** Whether the lists' inputs changed since they were last built. View-local changes clear the memo. */
  private treeChanged(state: ControllerState, epic: Epic | null): boolean {
    // Ticket selection is patched in place by `markSelected`, so choosing a Ticket keeps the
    // lists, their scroll positions and their focus as they are.
    const inputs = [state.snapshot, state.loaded, state.showArchived, state.filters, epic?.epicId, epic?.title,
      epic?.archived, state.busy];
    const same = inputs.length === this.treeInputs.length && inputs.every((value, index) => value === this.treeInputs[index]);
    this.treeInputs = inputs;
    return !same;
  }

  /** Marks the selected Ticket's row as current, and no other. */
  private markSelected(ticketId: string | null): void {
    for (const select of this.ticketList.querySelectorAll<HTMLButtonElement>(".ticket-title")) {
      const row = select.closest<HTMLElement>(".ticket-row");
      if (row?.dataset.ticketId === ticketId) select.setAttribute("aria-current", "true");
      else select.removeAttribute("aria-current");
    }
  }

  /** Remembers a layout the person changed. In a narrow frame only one panel overlays the Ticket. */
  private layoutChanged(state: PanelLayoutState): void {
    const previous = this.panelState;
    this.panelState = state;
    if (this.layout.isOverlay()) {
      const opened = Object.keys(state).find((id) => state[id]?.collapsed === false && previous[id]?.collapsed === true);
      const other = opened === EPICS_PANEL.id ? TICKETS_PANEL.id : opened === TICKETS_PANEL.id ? EPICS_PANEL.id : null;
      // Collapsing the other panel reports the layout again, with only one panel open.
      if (other !== null && state[other]?.collapsed === false) {
        this.layout.setCollapsed(other, true);
        return;
      }
    }
    this.shownLayout = state;
    this.controller.setLayout(state);
  }

  /** Re-renders after a change only the view knows about (an inline form opened or closed). */
  private refresh(): void {
    this.treeInputs = [];
    this.render();
  }

  dispose(): void {
    this.dismissMenu();
    this.priorityFilter.dispose();
    this.statusFilter.dispose();
    this.detail.dispose();
    this.layout.dispose();
    this.page.getRootNode().removeEventListener("click", this.onOutsideClick);
    this.page.getRootNode().removeEventListener("keydown", this.onEscape);
    document.removeEventListener("click", this.onOutsideClick);
    this.page.remove();
  }

  private dismissMenu(): void {
    this.menuListbox?.close(false);
    this.menuListbox = null;
    this.activeMenu?.remove();
    this.activeMenuButton?.setAttribute("aria-expanded", "false");
    this.activeMenu = null;
    this.activeMenuButton = null;
  }

  private menu(row: HTMLElement, trigger: HTMLButtonElement, actions: HTMLElement, listbox: Listbox<string> | null): void {
    trigger.setAttribute("aria-expanded", "false");
    trigger.addEventListener("click", () => {
      if (this.activeMenuButton === trigger) { this.dismissMenu(); return; }
      this.dismissMenu();
      row.append(actions);
      this.activeMenu = actions;
      this.activeMenuButton = trigger;
      this.menuListbox = listbox;
      trigger.setAttribute("aria-expanded", "true");
      (actions.querySelector("button") as HTMLButtonElement | null)?.focus();
    });
  }

  private startRename(epic: Epic): void {
    this.dismissMenu();
    this.renameTarget = epic.epicId;
    const rename = inlineForm({
      label: "Epic title", placeholder: "Epic title", submitLabel: "Save", maxLength: MAX_TITLE,
      className: "epic-rename",
      onSubmit: async (value) => {
        const ok = await this.controller.renameEpic(epic.epicId, value);
        if (ok) { this.renameTarget = null; this.renameForm = null; }
        this.refresh();
        return ok;
      },
    });
    rename.input.value = epic.title;
    rename.form.append(icon("x", "Cancel", () => {
      this.renameTarget = null;
      this.renameForm = null;
      this.refresh();
    }));
    this.renameForm = rename;
    this.refresh();
    rename.input.focus();
  }

  private renderLists(loaded: boolean, current: Epic | null): void {
    const menuFocus = this.activeMenuButton?.dataset.treeFocus;
    this.dismissMenu();
    rebuildKeepingPlace(this.epicList, menuFocus, () => {
      const epics = this.controller.visibleEpics;
      this.epicList.replaceChildren(...epics.map((epic) => this.epicRow(epic, epic.epicId === current?.epicId)));
      if (epics.length === 0 && this.createTarget !== "epic") {
        const empty = document.createElement("li");
        empty.className = "backlog-empty";
        empty.textContent = loaded ? "No Epics yet." : "Loading…";
        this.epicList.append(empty);
      }
      if (this.createTarget === "epic") {
        const create = document.createElement("li");
        create.append(this.epicForm.form);
        this.epicList.prepend(create);
      }
    });
    rebuildKeepingPlace(this.ticketList, menuFocus, () => {
      if (current === null) {
        const empty = document.createElement("li");
        empty.className = "backlog-empty";
        empty.textContent = loaded ? "Create an Epic to add Tickets." : "Loading…";
        this.ticketList.replaceChildren(empty);
        return;
      }
      const { filters } = this.controller.state;
      const tickets = this.controller.visibleTickets(current.epicId);
      this.ticketList.replaceChildren(...tickets.map((ticket) => this.ticketRow(ticket)));
      if (tickets.length === 0) {
        const empty = document.createElement("li");
        empty.className = "backlog-empty";
        empty.textContent = filters.priority !== null || filters.status !== null ? "No matching Tickets." : "No Tickets yet.";
        this.ticketList.append(empty);
      }
      if (this.createTarget === current.epicId) {
        const create = document.createElement("li");
        create.append(this.ticketForm.form);
        this.ticketList.append(create);
      }
    });
  }

  private epicRow(epic: Epic, current: boolean): HTMLLIElement {
    const { busy } = this.controller.state;
    const item = document.createElement("li");
    item.className = "epic-group";
    item.dataset.epicId = epic.epicId;
    const row = document.createElement("div");
    row.className = "tree-row";
    if (epic.archived) row.classList.add("is-archived");
    const select = button("", "epic-button", () => this.controller.selectEpic(epic.epicId));
    const label = document.createElement("span");
    label.className = "epic-title";
    label.textContent = epic.title + (epic.archived ? " (archived)" : "");
    const count = document.createElement("span");
    count.className = "epic-count";
    const shown = this.controller.visibleTickets(epic.epicId).length;
    count.textContent = String(shown);
    count.title = `${shown} ${shown === 1 ? "Ticket" : "Tickets"} shown`;
    select.append(label, count);
    if (current) select.setAttribute("aria-current", "true");
    select.dataset.treeFocus = `epic:select:${epic.epicId}`;
    const trigger = icon("more", `Actions for ${epic.title}`, () => {});
    trigger.dataset.treeFocus = `epic:actions:${epic.epicId}`;
    const actions = document.createElement("div");
    actions.className = "epic-actions action-menu";
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", `Actions for ${epic.title}`);
    actions.append(
      button("Rename", KIT.secondary, () => this.startRename(epic)),
      button(epic.archived ? "Restore" : "Archive", KIT.secondary, () => {
        this.dismissMenu();
        void (epic.archived ? this.controller.restoreEpic(epic.epicId) : this.controller.archiveEpic(epic.epicId));
      }),
    );
    for (const control of actions.querySelectorAll("button")) control.disabled = busy;
    this.menu(item, trigger, actions, null);
    row.append(select, trigger);
    item.append(row);
    if (this.renameTarget === epic.epicId && this.renameForm) item.append(this.renameForm.form);
    return item;
  }

  private ticketRow(ticket: TicketSummary): HTMLLIElement {
    const { busy, selectedTicketId } = this.controller.state;
    const row = document.createElement("li");
    row.className = "ticket-row";
    row.dataset.ticketId = ticket.ticketId;
    if (ticket.archived) row.classList.add("is-archived");
    const select = button("", "ticket-title", () => this.controller.selectTicket(ticket.ticketId));
    const reference = document.createElement("span");
    reference.className = "ticket-ref";
    reference.textContent = `#${ticket.ref}`;
    const label = document.createElement("span");
    label.className = "ticket-title-text";
    label.textContent = ticket.title + (ticket.archived ? " (archived)" : "");
    const meta = document.createElement("span");
    meta.className = `ticket-meta priority-${ticket.priority}`;
    meta.textContent = `${PRIORITY_LABEL[ticket.priority]} · ${STATUS_LABEL[ticket.status]}`;
    select.append(reference, label, meta);
    select.dataset.treeFocus = `ticket:select:${ticket.ticketId}`;
    if (selectedTicketId === ticket.ticketId) select.setAttribute("aria-current", "true");
    const trigger = icon("more", `Actions for ${ticket.title}`, () => {});
    trigger.dataset.treeFocus = `ticket:actions:${ticket.ticketId}`;
    const actions = document.createElement("div");
    actions.className = "ticket-actions action-menu";
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", `Actions for ${ticket.title}`);
    let move: Listbox<string> | null = null;
    const destinations = this.controller.moveDestinations(ticket);
    if (destinations.length > 0) {
      move = new Listbox<string>({
        label: `Move ${ticket.title} to`,
        className: "ticket-move",
        placeholder: "Move to…",
        value: null,
        options: destinations.map((epic) => ({ value: epic.epicId, label: epic.title })),
        onChange: (epicId) => {
          this.dismissMenu();
          if (trigger.isConnected) trigger.focus();
          void this.controller.moveTicket(ticket.ticketId, epicId);
        },
      });
      move.disabled = busy;
      actions.append(move.element);
    }
    const archive = button(ticket.archived ? "Restore" : "Archive", KIT.secondary, () => {
      this.dismissMenu();
      void (ticket.archived ? this.controller.restoreTicket(ticket.ticketId) : this.controller.archiveTicket(ticket.ticketId));
    });
    archive.disabled = busy;
    actions.append(archive);
    this.menu(row, trigger, actions, move);
    row.append(select, trigger);
    return row;
  }
}
