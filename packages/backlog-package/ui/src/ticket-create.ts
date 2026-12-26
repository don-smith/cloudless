/**
 * The New Ticket form: the title, and under All Epics the Epic to put the Ticket in. The List's New
 * Ticket and each open status column's `+` in the Board and Ticket views use it; a column's form
 * creates the Ticket with that column's status (TEAM.SYS.BACKLOG-R08). The created Ticket is
 * selected, so it opens in the view's Ticket pane. Built once and patched, so a remote change never
 * discards what a Person is typing.
 */
import type { Epic, Status } from "./contract.generated";
import { MAX_TITLE } from "./controller";
import type { BacklogController } from "./controller";
import { icon, inlineForm } from "./dom";
import { Listbox } from "./listbox";

/** A status column's `+` and the place its New Ticket form shows. */
export type ColumnCreate = Readonly<{ add: HTMLButtonElement; create: HTMLElement }>;

export class NewTicketForm {
  private readonly form: HTMLFormElement;
  private readonly input: HTMLInputElement;
  private readonly controller: BacklogController;
  private readonly fields: ReturnType<typeof inlineForm>;
  /** Asks for the new Ticket's Epic when All Epics is chosen. */
  private readonly epic: Listbox<string>;
  /**
   * Called after the form opens or closes, for the view to place it; `cancelled` when the Person
   * closed it without creating. A column's form then returns the focus to the column's `+` itself;
   * the List returns it to its own New Ticket.
   */
  private readonly changed: (cancelled: boolean) => void;
  /** The status columns the form last rendered `+` in. */
  private columns: ReadonlyMap<Status, ColumnCreate> = new Map();
  private opened = false;
  private _status: Status | undefined;
  /** Bumped when the form opens, closes or changes, so a late answer does not clear new text. */
  private generation = 0;
  private epicKey = "";

  constructor(controller: BacklogController, changed: (cancelled: boolean) => void) {
    this.controller = controller;
    this.changed = changed;
    this.epic = new Listbox<string>({
      label: "Epic for the new Ticket", className: "ticket-create-epic", value: null, placeholder: "Choose an Epic…", options: [],
      onChange: () => {
        this.generation++;
        this.input.focus();
      },
    });
    this.fields = inlineForm({
      label: "New Ticket title", placeholder: "New Ticket title", submitLabel: "Create",
      maxLength: MAX_TITLE, className: "ticket-create", currentDraft: () => this.generation,
      onSubmit: async (value) => {
        const epicId = this.target();
        if (epicId === null) {
          this.epic.button.setAttribute("aria-invalid", "true");
          this.epic.button.focus();
          return false;
        }
        const generation = this.generation;
        const ok = await controller.createTicket(epicId, value, this._status);
        if (ok && generation === this.generation && this.opened) {
          // The form is kept and opens again; a reopened form must not hold the created title.
          this.input.value = "";
          this.finish(false);
        }
        return ok;
      },
    });
    this.form = this.fields.form;
    this.input = this.fields.input;
    this.input.addEventListener("input", () => { this.generation++; });
    this.form.prepend(this.epic.element);
    this.form.append(icon("x", "Cancel", () => this.finish(true)));
    // Escape cancels, as the X does; an open Epic popup takes its own Escape first, and an overlay
    // Panel holding the form stays open.
    this.form.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || !this.opened) return;
      event.preventDefault();
      event.stopPropagation();
      this.finish(true);
    });
  }

  get isOpen(): boolean {
    return this.opened;
  }

  /** Whether a new Ticket has somewhere to go: the chosen Epic is open, or under All Epics any Epic is. */
  get possible(): boolean {
    const chosen = this.controller.chosenEpic;
    return this.controller.state.filters.epicId === null ? this.openEpics().length > 0 : chosen !== null && !chosen.archived;
  }

  /** Opens the form for a Ticket with `status` (or the default), and moves the focus into it. */
  open(status?: Status): void {
    this.generation++;
    if (this.opened && status !== this._status) this.input.value = "";
    this.opened = true;
    this._status = status;
    this.changed(false);
    if (this.controller.state.filters.epicId === null && this.epic.value === null) this.epic.button.focus();
    else this.input.focus();
  }

  /** Patches the form; closes it when a new Ticket has nowhere to go. */
  render(): void {
    const { busy, filters } = this.controller.state;
    if (this.opened && !this.possible) {
      this.opened = false;
      this.generation++;
      this.input.value = "";
    }
    const allEpics = filters.epicId === null;
    const chosen = this.controller.chosenEpic;
    this.epic.element.hidden = !allEpics;
    const options = this.openEpics().map((epic) => ({ value: epic.epicId, label: epic.title }));
    const key = JSON.stringify(options);
    if (key !== this.epicKey) {
      this.epicKey = key;
      this.epic.setOptions(options);
    }
    if (this.epic.value !== null) this.epic.button.removeAttribute("aria-invalid");
    this.input.setAttribute("aria-label", allEpics || chosen === null ? "New Ticket title" : `New Ticket title in ${chosen.title}`);
    this.fields.submit.disabled = busy;
  }

  /** Puts the form in `slot` while it is open, and takes it out when it is not. */
  place(slot: HTMLElement): void {
    if (this.opened) {
      // Re-appending the form detaches it, and a detached input loses focus and caret.
      if (slot.childNodes.length !== 1 || slot.firstChild !== this.form) slot.replaceChildren(this.form);
    } else if (slot.firstChild !== null) {
      slot.replaceChildren();
    }
  }

  /**
   * Patches the form, offers `+` in each status column, and shows the form in the column it was
   * opened from while `shown(status)` (a column that is not collapsed).
   */
  renderColumns(columns: ReadonlyMap<Status, ColumnCreate>, shown: (status: Status) => boolean = () => true): void {
    this.render();
    this.columns = columns;
    const possible = this.possible;
    const creating = this.opened ? this._status : undefined;
    for (const [status, column] of columns) {
      column.add.hidden = !possible;
      column.add.setAttribute("aria-expanded", String(creating === status));
      if (creating === status && shown(status)) this.place(column.create);
      else if (column.create.firstChild !== null) column.create.replaceChildren();
    }
  }

  dispose(): void {
    this.epic.dispose();
    this.form.remove();
  }

  private finish(cancelled: boolean): void {
    this.generation++;
    this.opened = false;
    const status = this._status;
    this.changed(cancelled);
    if (cancelled && status !== undefined) this.columns.get(status)?.add.focus();
  }

  /** The Epic a new Ticket goes in: the chosen Epic, or the one picked in the form under All Epics. */
  private target(): string | null {
    const chosen = this.controller.state.filters.epicId;
    if (chosen !== null) return chosen;
    const picked = this.epic.value;
    return picked !== null && this.openEpics().some((epic) => epic.epicId === picked) ? picked : null;
  }

  private openEpics(): readonly Epic[] {
    return this.controller.visibleEpics.filter((epic) => !epic.archived);
  }
}
