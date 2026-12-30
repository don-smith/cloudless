/**
 * The filter row above every view, left to right: the view switch, find, the Epic dropdown with the
 * Epic actions, Priority, Status (List only), Lanes (Board only), Assignee, Link views, a link-style
 * Clear, and Show archived at the far right. Built once and patched, so a remote change never discards what a
 * Person is typing.
 */
import type { Epic, Priority } from "./contract.generated";
import {
  LANES, LANES_LABEL, MAX_FIND, MAX_TITLE, PRIORITIES, PRIORITY_LABEL, STATUSES, STATUS_LABEL, UNASSIGNED, UNASSIGNED_FILTER, VIEWS, VIEW_LABEL,
} from "./controller";
import type { BacklogController, Lanes, StatusFilter, View } from "./controller";
import { KIT, button, icon, inlineForm, rebuildKeepingPlace, statusIcon, svgIcon, updateIcon } from "./dom";
import { Listbox } from "./listbox";

type FilterValue<V extends string> = V | "all";

const LINK_VIEWS = "Link views";
const LINK_VIEWS_TOOLTIP = `${LINK_VIEWS}\nApply the selected ticket to the board, ticket and list views.`;

const CHEVRON = "M6 9l6 6 6-6";

let nextId = 0;

export class FilterRow {
  readonly element: HTMLElement;
  private readonly controller: BacklogController;
  private readonly viewButtons: ReadonlyMap<View, HTMLButtonElement>;
  private readonly find: HTMLInputElement;
  private readonly epicMenu: EpicMenu;
  private readonly priority: Listbox<FilterValue<Priority>>;
  private readonly assignee: Listbox<string>;
  private readonly status: Listbox<FilterValue<StatusFilter>>;
  private readonly lanes: Listbox<Lanes>;
  private readonly archivedToggle: HTMLButtonElement;
  private readonly linkToggle: HTMLButtonElement;
  private readonly clear: HTMLButtonElement;
  private assigneeOptionsKey = "";

  constructor(controller: BacklogController) {
    this.controller = controller;
    this.element = document.createElement("div");
    this.element.className = "backlog-filter-row";
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-label", "View and filters");

    const views = document.createElement("div");
    views.className = "backlog-view-switch";
    views.setAttribute("role", "group");
    views.setAttribute("aria-label", "View");
    const viewButtons = new Map<View, HTMLButtonElement>();
    for (const view of VIEWS) {
      const control = button(VIEW_LABEL[view], "backlog-view-button", () => controller.setView(view));
      control.dataset.view = view;
      control.setAttribute("aria-pressed", "false");
      viewButtons.set(view, control);
      views.append(control);
    }
    this.viewButtons = viewButtons;

    this.find = document.createElement("input");
    this.find.type = "search";
    this.find.className = `${KIT.input} backlog-find`;
    this.find.placeholder = "Find by #ref or title";
    this.find.setAttribute("aria-label", "Find Tickets");
    // HTML maxLength counts UTF-16 units, while the remembered limit counts characters.
    this.find.maxLength = MAX_FIND * 2;
    this.find.addEventListener("input", () => controller.setFilter({ text: this.find.value }));

    this.epicMenu = new EpicMenu(controller);

    this.priority = new Listbox<FilterValue<Priority>>({
      label: "Priority filter", className: "priority-filter", value: "all",
      options: [{ value: "all", label: "All priorities" }, ...PRIORITIES.map((value) => ({ value, label: PRIORITY_LABEL[value] }))],
      onChange: (value) => controller.setFilter({ priority: value === "all" ? null : value }),
    });
    this.assignee = new Listbox<string>({
      label: "Assignee filter", className: "assignee-filter", value: "all",
      options: [{ value: "all", label: "All assignees" }, { value: UNASSIGNED_FILTER, label: "Unassigned" }],
      onChange: (value) => controller.setFilter({ assignee: value === "all" ? null : value }),
    });
    this.status = new Listbox<FilterValue<StatusFilter>>({
      label: "Status filter", className: "status-filter", value: "not_done",
      options: [{ value: "not_done", label: "Not done" }, { value: "all", label: "All statuses" },
        ...STATUSES.map((value) => ({ value, label: STATUS_LABEL[value], icon: () => statusIcon(value) }))],
      onChange: (value) => controller.setFilter({ status: value === "all" ? null : value }),
    });

    this.lanes = new Listbox<Lanes>({
      label: "Lanes", className: "lanes-choice", value: controller.state.lanes,
      options: LANES.map((value) => ({ value, label: value === "none" ? "No lanes" : `Lanes by ${LANES_LABEL[value]}` })),
      onChange: (value) => controller.setLanes(value),
    });

    this.archivedToggle = icon("eyeOff", "Show archived", () => controller.toggleArchived());
    this.archivedToggle.classList.add("archived-toggle");
    this.archivedToggle.setAttribute("aria-pressed", "false");
    this.linkToggle = icon("link", LINK_VIEWS, () => controller.toggleLinked());
    this.linkToggle.classList.add("link-toggle");
    this.clear = button("Clear", "backlog-link backlog-clear", () => {
      controller.clearFilters();
      this.find.focus();
    });
    this.clear.setAttribute("aria-label", "Clear filters");

    const filter = (control: HTMLElement) => {
      const group = document.createElement("div");
      group.className = "backlog-filter";
      group.append(control);
      return group;
    };
    this.element.append(views, this.find, filter(this.epicMenu.element), filter(this.priority.element),
      filter(this.status.element), filter(this.lanes.element), filter(this.assignee.element),
      this.linkToggle, this.clear, this.archivedToggle);
  }

  render(): void {
    const { filters, showArchived, view: shown } = this.controller.state;
    for (const [view, control] of this.viewButtons) control.setAttribute("aria-pressed", String(view === shown));
    if (this.find.value !== filters.text) this.find.value = filters.text;
    this.epicMenu.render();
    this.priority.setValue(filters.priority ?? "all");
    this.setAssigneeOptions(filters.assignee);
    this.assignee.setValue(filters.assignee ?? "all");
    this.status.setValue(filters.status ?? "all");
    // The Status filter applies to the List only.
    (this.status.element.parentElement as HTMLElement).hidden = shown !== "list";
    // Lanes apply to the Board only.
    this.lanes.setValue(this.controller.state.lanes);
    (this.lanes.element.parentElement as HTMLElement).hidden = shown !== "board";
    // The name stays; the icon and the pressed state say whether the views are linked.
    const { linked } = this.controller;
    updateIcon(this.linkToggle, linked ? "link" : "unlink", LINK_VIEWS, LINK_VIEWS_TOOLTIP);
    this.linkToggle.setAttribute("aria-pressed", String(linked));
    updateIcon(this.archivedToggle, showArchived ? "eye" : "eyeOff", showArchived ? "Hide archived" : "Show archived");
    this.archivedToggle.setAttribute("aria-pressed", String(showArchived));
    this.clear.disabled = !this.controller.filtered;
  }

  dispose(): void {
    this.epicMenu.dispose();
    this.priority.dispose();
    this.assignee.dispose();
    this.status.dispose();
    this.lanes.dispose();
    this.element.remove();
  }

  /** "All assignees", "Unassigned" and every current Person, plus a former member the filter names. */
  private setAssigneeOptions(current: string | null): void {
    const named = current === null || current === UNASSIGNED_FILTER ? null : current;
    const options = [{ value: "all", label: "All assignees" }, ...this.controller.assigneeOptions(named)
      .map((option) => option.value === UNASSIGNED ? { value: UNASSIGNED_FILTER, label: option.label } : option)];
    const key = JSON.stringify(options);
    if (key === this.assigneeOptionsKey) return;
    this.assigneeOptionsKey = key;
    this.assignee.setOptions(options);
  }
}

/**
 * The Epic dropdown: "All Epics", the Epics (archived ones only with Show archived, or when
 * chosen), New Epic as an inline form, and each Epic's Rename and Archive or Restore. Its popup
 * holds buttons, not listbox options, because a listbox option cannot contain the Epic actions.
 * Escape or a click outside closes it and returns focus to its button.
 */
export class EpicMenu {
  readonly element: HTMLElement;
  readonly trigger: HTMLButtonElement;
  private readonly controller: BacklogController;
  private readonly valueLabel: HTMLSpanElement;
  private readonly popup: HTMLElement;
  private readonly list: HTMLUListElement;
  private readonly newEpic: HTMLButtonElement;
  private readonly createForm: ReturnType<typeof inlineForm>;
  private renameForm: ReturnType<typeof inlineForm> | null = null;
  private renameTarget: string | null = null;
  private creating = false;
  /** Bumped when the create form opens, closes or changes, so a late answer does not clear new text. */
  private createGeneration = 0;
  private listInputs: readonly unknown[] = [];
  private listening: Node | null = null;

  private readonly onOutsideClick = (event: Event): void => {
    if (!event.composedPath().includes(this.element)) this.close(false);
  };

  constructor(controller: BacklogController) {
    this.controller = controller;
    const id = `backlog-epic-menu-${++nextId}`;
    this.element = document.createElement("div");
    this.element.className = "backlog-epic-menu";

    this.trigger = document.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = `${KIT.input} backlog-listbox-button epic-filter`;
    this.trigger.setAttribute("aria-label", "Epic filter");
    this.trigger.setAttribute("aria-haspopup", "dialog");
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.setAttribute("aria-controls", id);
    this.valueLabel = document.createElement("span");
    this.valueLabel.className = "backlog-listbox-value";
    const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chevron.setAttribute("viewBox", "0 0 24 24");
    chevron.setAttribute("aria-hidden", "true");
    chevron.classList.add("backlog-listbox-chevron");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", CHEVRON);
    chevron.append(path);
    this.trigger.append(this.valueLabel, chevron);
    this.trigger.addEventListener("click", () => {
      if (this.isOpen) this.close(true);
      else this.open();
    });
    this.trigger.addEventListener("keydown", (event) => {
      if (!this.isOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        this.open();
      }
    });

    this.popup = document.createElement("div");
    this.popup.className = "backlog-epic-popup";
    this.popup.id = id;
    this.popup.setAttribute("role", "dialog");
    this.popup.setAttribute("aria-label", "Epics");
    this.popup.hidden = true;
    this.popup.addEventListener("keydown", (event) => this.onKeyDown(event));
    this.list = document.createElement("ul");
    this.list.className = "epic-choices";

    this.createForm = inlineForm({
      label: "New Epic title", placeholder: "New Epic", submitLabel: "Add", maxLength: MAX_TITLE,
      className: "epic-create", currentDraft: () => this.createGeneration,
      onSubmit: async (value) => {
        const generation = this.createGeneration;
        const ok = await controller.createEpic(value);
        if (ok && generation === this.createGeneration && this.creating) {
          this.creating = false;
          this.close(true);
        }
        return ok;
      },
    });
    this.createForm.input.addEventListener("input", () => { this.createGeneration++; });
    this.createForm.form.append(icon("x", "Cancel", () => {
      this.createGeneration++;
      this.creating = false;
      this.refresh();
      this.newEpic.focus();
    }));
    this.newEpic = button("", `${KIT.secondary} epic-new`, () => {
      this.createGeneration++;
      this.creating = true;
      this.renameTarget = null;
      this.renameForm = null;
      this.refresh();
      this.createForm.input.focus();
    });
    this.newEpic.append(svgIcon("plus"), "New Epic");
    this.popup.append(this.list, this.newEpic);
    this.element.append(this.trigger, this.popup);
  }

  get isOpen(): boolean {
    return !this.popup.hidden;
  }

  render(): void {
    const chosen = this.controller.chosenEpic;
    const { epicId } = this.controller.state.filters;
    this.valueLabel.textContent = epicId === null ? "All Epics" : chosen === null ? "Epic" : epicTitle(chosen);
    this.createForm.submit.disabled = this.controller.state.busy;
    this.newEpic.hidden = this.creating;
    if (this.isOpen) this.renderList();
  }

  dispose(): void {
    this.close(false);
    this.element.remove();
  }

  private open(): void {
    this.popup.hidden = false;
    this.trigger.setAttribute("aria-expanded", "true");
    this.listInputs = [];
    this.renderList();
    if (this.listening === null) {
      const root = this.element.getRootNode();
      this.listening = root;
      root.addEventListener("click", this.onOutsideClick);
      if (root !== document) document.addEventListener("click", this.onOutsideClick);
    }
    const { epicId } = this.controller.state.filters;
    const current = this.choices().find((choice) => choice.dataset.epicId === (epicId ?? ""));
    (current ?? this.choices()[0])?.focus();
  }

  /** Closes the popup, and any open create or rename form; `returnFocus` moves focus to the button. */
  close(returnFocus: boolean): void {
    if (this.listening !== null) {
      this.listening.removeEventListener("click", this.onOutsideClick);
      document.removeEventListener("click", this.onOutsideClick);
      this.listening = null;
    }
    if (!this.isOpen) return;
    this.popup.hidden = true;
    this.trigger.setAttribute("aria-expanded", "false");
    this.creating = false;
    this.renameTarget = null;
    this.renameForm = null;
    this.newEpic.hidden = false;
    if (returnFocus) this.trigger.focus();
  }

  private choices(): HTMLButtonElement[] {
    return [...this.list.querySelectorAll<HTMLButtonElement>(".epic-choice")];
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const choices = this.choices();
    const root = this.element.getRootNode() as Document | ShadowRoot;
    const index = choices.indexOf(root.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? Math.min(choices.length - 1, index + 1) : Math.max(0, index - 1);
    choices[next]?.focus();
  }

  private choose(epicId: string | null): void {
    this.controller.setFilter({ epicId });
    this.close(true);
  }

  /** Re-renders after a change only the menu knows about (a form opened or closed). */
  private refresh(): void {
    this.listInputs = [];
    this.render();
  }

  private renderList(): void {
    const { busy, filters, snapshot } = this.controller.state;
    const epics = this.controller.epicChoices;
    const inputs = [snapshot.epics, busy, filters.epicId, epics.length, this.creating, this.renameTarget];
    if (inputs.length === this.listInputs.length && inputs.every((value, index) => value === this.listInputs[index])) return;
    this.listInputs = inputs;
    rebuildKeepingPlace(this.list, () => {
      const all = document.createElement("li");
      all.className = "epic-choice-row";
      all.append(this.choice(null, "All Epics", filters.epicId === null));
      this.list.replaceChildren(all, ...epics.map((epic) => this.epicRow(epic, filters.epicId === epic.epicId, busy)));
      if (this.creating) {
        const create = document.createElement("li");
        create.className = "epic-choice-row";
        create.append(this.createForm.form);
        this.list.append(create);
      }
    });
  }

  private choice(epicId: string | null, label: string, chosen: boolean): HTMLButtonElement {
    const control = button("", "epic-choice", () => this.choose(epicId));
    const text = document.createElement("span");
    text.className = "epic-title";
    text.textContent = label;
    control.append(text);
    control.dataset.epicId = epicId ?? "";
    control.dataset.focusKey = `epic:choose:${epicId ?? "all"}`;
    control.setAttribute("aria-pressed", String(chosen));
    return control;
  }

  private epicRow(epic: Epic, chosen: boolean, busy: boolean): HTMLLIElement {
    const row = document.createElement("li");
    row.className = "epic-choice-row";
    row.dataset.epicId = epic.epicId;
    if (epic.archived) row.classList.add("is-archived");
    if (this.renameTarget === epic.epicId && this.renameForm !== null) {
      row.append(this.renameForm.form);
      return row;
    }
    const rename = icon("pencil", `Rename ${epic.title}`, () => this.startRename(epic));
    rename.dataset.focusKey = `epic:rename:${epic.epicId}`;
    const archive = icon(epic.archived ? "restore" : "archive", `${epic.archived ? "Restore" : "Archive"} ${epic.title}`, () => {
      void (epic.archived ? this.controller.restoreEpic(epic.epicId) : this.controller.archiveEpic(epic.epicId));
    });
    archive.dataset.focusKey = `epic:archive:${epic.epicId}`;
    rename.disabled = busy;
    archive.disabled = busy;
    row.append(this.choice(epic.epicId, epicTitle(epic), chosen), rename, archive);
    return row;
  }

  private startRename(epic: Epic): void {
    this.creating = false;
    this.renameTarget = epic.epicId;
    const rename = inlineForm({
      label: "Epic title", placeholder: "Epic title", submitLabel: "Save", maxLength: MAX_TITLE, className: "epic-rename",
      onSubmit: async (value) => {
        const ok = await this.controller.renameEpic(epic.epicId, value);
        if (ok && this.renameTarget === epic.epicId) {
          this.renameTarget = null;
          this.renameForm = null;
          this.refresh();
          this.choices().find((choice) => choice.dataset.epicId === epic.epicId)?.focus();
        }
        return ok;
      },
    });
    rename.input.value = epic.title;
    rename.form.append(icon("x", "Cancel", () => {
      this.renameTarget = null;
      this.renameForm = null;
      this.refresh();
      this.choices().find((choice) => choice.dataset.epicId === epic.epicId)?.focus();
    }));
    this.renameForm = rename;
    this.refresh();
    rename.input.focus();
  }
}

function epicTitle(epic: Epic): string {
  return epic.archived ? `${epic.title} (archived)` : epic.title;
}
