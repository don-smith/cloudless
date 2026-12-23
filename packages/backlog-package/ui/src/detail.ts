import type { Priority, Status, Ticket } from "./contract.generated";
import { MAX_TITLE, PRIORITIES, PRIORITY_LABEL, STATUSES, STATUS_LABEL, UNASSIGNED } from "./controller";
import type { AssigneeOption, BacklogController, WriteField } from "./controller";
import { icon, statusIcon, updateIcon } from "./dom";
import { Listbox } from "./listbox";
import { renderMarkdownInto } from "./markdown";
import type { FieldValues } from "./writes";

const KIT = {
  primary: "cloudless-control cloudless-control--primary",
  secondary: "cloudless-control cloudless-control--secondary",
  field: "cloudless-field",
  input: "cloudless-input",
  notice: "cloudless-notice",
} as const;

const PLACEHOLDER = "Select a Ticket to see it here.";

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  created.className = className;
  if (text !== undefined) created.textContent = text;
  return created;
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const control = element("button", className, label);
  control.type = "button";
  control.addEventListener("click", onClick);
  return control;
}

/** Fills `line` with "<lead> <who> · <time>", the time in a `<time>` element. */
function attribution(line: HTMLElement, lead: string, who: string, at: number): void {
  const time = document.createElement("time");
  time.dateTime = new Date(at).toISOString();
  time.textContent = timeFormat.format(at);
  line.replaceChildren(`${lead} ${who} · `, time);
}

/**
 * Makes `node` the only child of `slot`. Leaves the slot alone when it already is: replacing a node
 * with itself detaches it, and a detached control loses focus and caret.
 */
function show(slot: HTMLElement, node: HTMLElement): void {
  if (slot.childNodes.length === 1 && slot.firstChild === node) return;
  slot.replaceChildren(node);
}

function field(label: string, control: HTMLElement, name: WriteField): HTMLElement {
  const wrapper = element("div", `${KIT.field} ticket-field`);
  wrapper.dataset.field = name;
  wrapper.append(element("span", "ticket-field-label", label), control);
  return wrapper;
}

/**
 * The selected Ticket: its title, status, priority, assignee, Epic, attribution and rendered body,
 * and the edit form that replaces the title and body while a Person edits. Status, Priority,
 * Assignee and Epic save as soon as they are chosen, in or out of edit mode; Save covers the title
 * and body. The Edit Ticket icon, and Archive Ticket (or Restore Ticket for an archived Ticket),
 * are in its header in every view (TEAM.SYS.BACKLOG-R02). Built once and patched, so a remote
 * change never discards a draft or moves focus.
 */
export class TicketDetailView {
  private readonly controller: BacklogController;
  private readonly placeholder: HTMLElement;
  private readonly content: HTMLElement;
  private readonly heading: HTMLHeadingElement;
  private readonly reference: HTMLElement;
  private readonly titleInput: HTMLInputElement;
  private readonly titleSlot: HTMLElement;
  private readonly editButton: HTMLButtonElement;
  private readonly archiveButton: HTMLButtonElement;
  private readonly archivedNote: HTMLElement;
  private readonly status: Listbox<Status>;
  private readonly priority: Listbox<Priority>;
  private readonly assignee: Listbox<string>;
  private readonly epic: Listbox<string>;
  private readonly fieldWrappers: readonly HTMLElement[];
  private readonly created: HTMLElement;
  private readonly changed: HTMLElement;
  private readonly stale: HTMLElement;
  private readonly staleValues: HTMLDListElement;
  private readonly staleBody: HTMLPreElement;
  private readonly body: HTMLElement;
  private readonly bodyInput: HTMLTextAreaElement;
  private readonly bodySlot: HTMLElement;
  private readonly actions: HTMLElement;
  private readonly saveButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  private cleanupLinks: (() => void) | undefined;
  private renderedBody: string | null = null;
  private assigneeOptionsKey = "";
  private epicOptionsKey = "";

  constructor(section: HTMLElement, controller: BacklogController, private readonly follow: (href: string) => void = () => undefined) {
    this.controller = controller;
    this.placeholder = element("p", "ticket-detail-placeholder", PLACEHOLDER);
    this.content = element("div", "ticket-detail-content");

    const header = element("div", "ticket-detail-header");
    this.heading = element("h2", "ticket-detail-title");
    // The Ticket's reference, selected whole on click so it is easy to copy (ADR 0048).
    this.reference = element("span", "ticket-detail-ref");
    this.reference.title = "Ticket reference";
    this.titleInput = element("input", `${KIT.input} ticket-title-input`);
    this.titleInput.type = "text";
    this.titleInput.required = true;
    // HTML maxLength counts UTF-16 units, while the published limit counts characters.
    this.titleInput.maxLength = MAX_TITLE * 2;
    this.titleInput.setAttribute("aria-label", "Ticket title");
    this.titleInput.addEventListener("input", () => controller.editDraft({ title: this.titleInput.value }));
    this.titleSlot = element("div", "ticket-title-slot");
    this.titleSlot.append(this.heading);
    const titleGroup = element("div", "ticket-title-group");
    titleGroup.append(this.reference, this.titleSlot);
    this.editButton = icon("pencil", "Edit Ticket", () => {
      controller.startEdit();
      this.bodyInput.focus();
    });
    this.editButton.classList.add("ticket-edit");
    this.archiveButton = icon("archive", "Archive Ticket", () => void this.archiveOrRestore());
    this.archiveButton.classList.add("ticket-archive");
    header.append(titleGroup, this.editButton, this.archiveButton);
    this.archivedNote = element("p", "ticket-archived-note", "This Ticket is archived.");

    this.status = new Listbox<Status>({
      label: "Status", className: "ticket-status", value: null,
      options: STATUSES.map((value) => ({ value, label: STATUS_LABEL[value], icon: () => statusIcon(value) })),
      onChange: (status) => this.change("status", status),
    });
    this.priority = new Listbox<Priority>({
      label: "Priority", className: "ticket-priority", value: null,
      options: PRIORITIES.map((value) => ({ value, label: PRIORITY_LABEL[value] })),
      onChange: (priority) => this.change("priority", priority),
    });
    this.assignee = new Listbox<string>({
      label: "Assignee", className: "ticket-assignee", value: UNASSIGNED,
      options: [{ value: UNASSIGNED, label: "Unassigned" }],
      onChange: (value) => this.change("assignee", value === UNASSIGNED ? null : value),
    });
    this.epic = new Listbox<string>({
      label: "Epic", className: "ticket-epic", value: null, options: [],
      onChange: (epicId) => this.change("epicId", epicId),
    });
    this.fieldWrappers = [field("Status", this.status.element, "status"), field("Priority", this.priority.element, "priority"),
      field("Assignee", this.assignee.element, "assignee"), field("Epic", this.epic.element, "epicId")];
    const fields = element("div", "ticket-fields");
    fields.append(...this.fieldWrappers);

    const attributionLines = element("div", "ticket-attribution");
    this.created = element("p", "ticket-created");
    this.changed = element("p", "ticket-changed");
    attributionLines.append(this.created, this.changed);

    this.stale = element("div", `${KIT.notice} ticket-stale`);
    this.stale.setAttribute("role", "status");
    this.staleValues = element("dl", "ticket-stale-values");
    const staleBodyDetails = element("details", "ticket-stale-body-details");
    this.staleBody = element("pre", "ticket-stale-body");
    staleBodyDetails.append(element("summary", "", "Current body"), this.staleBody);
    this.stale.append(
      element("p", "", "This Ticket changed since you started editing. Your draft is kept. Current values:"),
      this.staleValues,
      staleBodyDetails,
      button("Use latest", KIT.secondary, () => void controller.useLatest()),
    );

    this.body = element("div", "ticket-body");
    this.bodyInput = element("textarea", `${KIT.input} ticket-body-input`);
    this.bodyInput.setAttribute("aria-label", "Ticket body (Markdown)");
    this.bodyInput.rows = 14;
    this.bodyInput.addEventListener("input", () => controller.editDraft({ body: this.bodyInput.value }));
    this.bodySlot = element("div", "ticket-body-slot");
    this.bodySlot.append(this.body);

    this.actions = element("div", "ticket-edit-actions");
    this.saveButton = button("Save", KIT.primary, () => void this.save());
    this.cancelButton = button("Cancel", KIT.secondary, () => {
      controller.cancelEdit();
      this.editButton.focus();
    });
    this.actions.append(this.saveButton, this.cancelButton);

    this.content.append(header, this.archivedNote, fields, attributionLines, this.stale, this.bodySlot, this.actions);
    section.append(this.placeholder, this.content);
  }

  render(): void {
    const { detail, busy, error } = this.controller.state;
    const summary = this.controller.selectedTicket;
    const failed = error !== null && !detail?.ticket;
    this.placeholder.textContent = failed ? error : PLACEHOLDER;
    this.placeholder.hidden = detail !== null && !failed;
    this.content.hidden = detail === null || failed;
    if (detail === null || failed) {
      this.cleanupLinks?.();
      this.cleanupLinks = undefined;
      this.renderedBody = null;
      return;
    }
    const { ticket, edit } = detail;
    const editing = edit !== null;

    this.heading.textContent = ticket?.title ?? summary?.title ?? "";
    const reference = ticket?.ref ?? summary?.ref;
    this.reference.textContent = reference === undefined ? "" : `#${reference}`;
    show(this.titleSlot, editing ? this.titleInput : this.heading);
    if (editing && this.titleInput.value !== edit.draft.title) this.titleInput.value = edit.draft.title;
    this.titleInput.readOnly = busy;
    this.editButton.hidden = editing;
    this.editButton.disabled = ticket === null;
    const archived = ticket?.archived ?? summary?.archived ?? false;
    this.archivedNote.hidden = !archived;
    updateIcon(this.archiveButton, archived ? "restore" : "archive", archived ? "Restore Ticket" : "Archive Ticket");
    this.archiveButton.hidden = editing;
    this.archiveButton.disabled = busy || summary === null;

    // The current values, never a choice still saving: a refused choice must not look saved.
    const values = this.controller.fieldValues(detail.ticketId);
    this.status.setValue(values?.status ?? null);
    this.priority.setValue(values?.priority ?? null);
    const assignee = values?.assignee ?? null;
    this.setAssigneeOptions(this.controller.assigneeOptions(assignee));
    this.assignee.setValue(assignee ?? UNASSIGNED);
    this.setEpicOptions(values?.epicId ?? null);
    this.epic.setValue(values?.epicId ?? null);
    for (const listbox of [this.status, this.priority, this.assignee, this.epic]) listbox.disabled = values === null;
    for (const wrapper of this.fieldWrappers) {
      const pending = this.controller.pending(detail.ticketId, wrapper.dataset.field as WriteField);
      wrapper.classList.toggle("is-pending", pending);
      if (pending) wrapper.setAttribute("aria-busy", "true");
      else wrapper.removeAttribute("aria-busy");
    }

    this.created.hidden = ticket === null;
    this.changed.hidden = ticket === null;
    if (ticket !== null) {
      attribution(this.created, "Created by", this.controller.labelForIdentity(ticket.creator), ticket.createdAt);
      attribution(this.changed, "Last changed by", this.controller.labelForIdentity(ticket.lastEditor), ticket.lastAt);
    }

    this.renderStale(edit?.stale ?? null);

    show(this.bodySlot, editing ? this.bodyInput : this.body);
    if (editing && this.bodyInput.value !== edit.draft.body) this.bodyInput.value = edit.draft.body;
    this.bodyInput.readOnly = busy;
    if (!editing) this.renderBody(ticket);

    this.actions.hidden = !editing;
    this.saveButton.disabled = busy;
    this.cancelButton.disabled = busy;
  }

  dispose(): void {
    this.cleanupLinks?.();
    this.status.dispose();
    this.priority.dispose();
    this.assignee.dispose();
    this.epic.dispose();
  }

  /** Saves a field of the shown Ticket at once. */
  private change<F extends WriteField>(name: F, value: FieldValues[F]): void {
    const detail = this.controller.state.detail;
    if (detail === null) return;
    void this.controller.setField(detail.ticketId, name, value);
  }

  /** Archives the shown Ticket, or restores it when it is archived, from its listed version. */
  private async archiveOrRestore(): Promise<void> {
    const summary = this.controller.selectedTicket;
    if (summary === null) return;
    if (summary.archived) await this.controller.restoreTicket(summary.ticketId);
    else await this.controller.archiveTicket(summary.ticketId);
  }

  private async save(): Promise<void> {
    const saved = await this.controller.saveEdit();
    if (saved && this.editButton.isConnected) this.editButton.focus();
  }

  private setAssigneeOptions(options: readonly AssigneeOption[]): void {
    const key = JSON.stringify(options);
    if (key === this.assigneeOptionsKey) return;
    this.assigneeOptionsKey = key;
    this.assignee.setOptions(options);
  }

  private setEpicOptions(current: string | null): void {
    const options = this.controller.epicOptions(current)
      .map((epic) => ({ value: epic.epicId, label: epic.archived ? `${epic.title} (archived)` : epic.title }));
    const key = JSON.stringify(options);
    if (key === this.epicOptionsKey) return;
    this.epicOptionsKey = key;
    this.epic.setOptions(options);
  }

  private renderBody(ticket: Ticket | null): void {
    const source = ticket === null ? null : ticket.body;
    if (source !== null && source === this.renderedBody) return;
    this.cleanupLinks?.();
    this.cleanupLinks = undefined;
    this.renderedBody = source;
    if (source === null) {
      this.body.replaceChildren(element("p", "ticket-body-empty", "Loading…"));
    } else if (source.trim() === "") {
      this.body.replaceChildren(element("p", "ticket-body-empty", "No description yet."));
    } else {
      this.cleanupLinks = renderMarkdownInto(this.body, source, this.follow);
    }
  }

  private renderStale(current: Ticket | null): void {
    this.stale.hidden = current === null;
    if (current === null) return;
    const rows: [string, string][] = [
      ["Title", current.title],
      ["Status", STATUS_LABEL[current.status]],
      ["Priority", PRIORITY_LABEL[current.priority]],
      ["Assignee", this.controller.labelForAssignee(current.assignee)],
      ["Last changed by", this.controller.labelForIdentity(current.lastEditor)],
    ];
    this.staleValues.replaceChildren(...rows.flatMap(([term, value]) => [element("dt", "", term), element("dd", "", value)]));
    this.staleBody.textContent = current.body;
  }
}
