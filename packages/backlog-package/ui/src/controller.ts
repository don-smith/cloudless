import { boundedLinkLabel, describePackageError, isAbortError, isPackageRequestError, packageErrorCode } from "@cloudless/package-ui-sdk";
import type { CurrentResource, LinkTarget, PanelLayoutState, TypedPackageClient } from "@cloudless/package-ui-sdk";
import type {
  BacklogContract, Draft, Epic, Names, Principal, Priority, RememberedState, Snapshot, Status, Ticket, TicketSummary,
} from "./contract.generated";
import { MAX_DRAFTS, boundFind, draftOf, hasChanges, restoreEdit } from "./remembered";
import { TicketWrites, writesFor } from "./writes";
import type { FieldChanges, FieldValues, TicketBase, UndoRecord, WriteField, WriteResult } from "./writes";

export type { WriteField } from "./writes";
export { MAX_FIND } from "./remembered";

/** A status filter: one status, every status not yet resolved, or `null` for all statuses. */
export type StatusFilter = Status | "not_done";

/** Which view shows the Tickets: the Board, the Ticket view or the List. */
export type View = RememberedState["view"];

/** How the Board groups its cards into lanes. */
export type Lanes = RememberedState["lanes"];

/** Each view's own selected Ticket while the views are unlinked, or `null` for none. */
export type ViewSelections = Readonly<Record<View, string | null>>;

/**
 * The filter row: the Epic (`null` for All Epics), Priority, Assignee (a Principal ID,
 * `"unassigned"`, or `null` for anyone), Status (List only) and the find text.
 */
export type Filters = RememberedState["filters"];

/** The Assignee filter's value for Tickets nobody is assigned to. */
export const UNASSIGNED_FILTER = "unassigned";

/** The filters with nothing remembered, and what Clear returns to: All Epics, open work (ADR 0048). */
export const DEFAULT_FILTERS: Filters = { epicId: null, priority: null, assignee: null, status: "not_done", text: "" };

/** The view with nothing remembered. */
export const DEFAULT_VIEW: View = "board";

/** The lanes with nothing remembered. */
export const DEFAULT_LANES: Lanes = "none";

export const VIEWS: readonly View[] = ["board", "ticket", "list"];
export const VIEW_LABEL: Readonly<Record<View, string>> = { board: "Board", ticket: "Ticket", list: "List" };

/** The statuses "Not done" keeps: work that is neither done nor cancelled. */
export const NOT_DONE: ReadonlySet<Status> = new Set<Status>(["not_ready", "ready", "in_progress"]);

/** Whether a Ticket's status passes the status filter. */
export function matchesStatus(filter: StatusFilter | null, status: Status): boolean {
  return filter === null || (filter === "not_done" ? NOT_DONE.has(status) : filter === status);
}

/**
 * Whether a Ticket matches the find text: its reference, with or without `#`, or its title,
 * ignoring case. Empty text matches every Ticket.
 */
export function matchesFind(ticket: Pick<TicketSummary, "ticketId" | "ref" | "title">, text: string): boolean {
  const needle = text.trim().toLowerCase();
  if (needle === "") return true;
  const reference = needle.startsWith("#") ? needle.slice(1) : needle;
  if (reference !== "" && (ticket.ref.toLowerCase().startsWith(reference) || ticket.ticketId.startsWith(reference))) return true;
  return ticket.title.toLowerCase().includes(needle);
}

/** Whether a Ticket's assignee passes the Assignee filter. */
export function matchesAssignee(filter: Filters["assignee"], assignee: string | null): boolean {
  return filter === null || (filter === UNASSIGNED_FILTER ? assignee === null : filter === assignee);
}

/**
 * The Ticket fields an edit holds until Save. Status, Priority, Assignee and Epic are not among
 * them: they save at once (`setField`).
 */
export type EditFields = Readonly<{
  title: string;
  body: string;
}>;

/** An edit in progress on the selected Ticket. */
export type EditState = Readonly<{
  /**
   * The Ticket the draft starts from. Save sends the fields that differ from it, with its version.
   * The Person's own immediate saves move it forward, so they never make Save stale.
   */
  base: Ticket;
  draft: EditFields;
  /** The current Ticket after a stale refusal, shown until the Person chooses "Use latest". */
  stale: Ticket | null;
}>;

/** The selected Ticket as the detail pane shows it. */
export type DetailState = Readonly<{
  ticketId: string;
  /** The full Ticket as last read, or `null` until `backlog.ticket.get` answers. */
  ticket: Ticket | null;
  /** The edit in progress, or `null` while viewing. */
  edit: EditState | null;
}>;

/** The current Workspace roster from `backlog.names`. */
export type NamesState = Readonly<{ available: boolean; cursor: string; principals: readonly Principal[] }>;

export type AssigneeOption = Readonly<{ value: string; label: string }>;

/** Where the controller reports changes to what it remembers across a Package switch. */
export type RememberSink = {
  /** Something remembered changed; the sink reads `rememberedState()` when it sends. */
  changed(): void;
  /** A Ticket's draft was saved or cancelled and must be forgotten at once. */
  clear(key: string): void;
  /** Restore has settled: changes held until now may be sent. */
  release(): void;
};

/** The value the assignee dropdown uses for "Unassigned". */
export const UNASSIGNED = "";

/** Titles are 1 to 256 characters (Backend `MAX_TITLE`). */
export const MAX_TITLE = 256;

/** Characters of a Principal ID or identity shown when no name is known. */
const SHORT_ID = 12;

export function fieldsOf(ticket: Ticket): EditFields {
  return { title: ticket.title, body: ticket.body };
}

/** What Save must send to `ticket.update`: the title and body fields that changed. */
export function changedFields(base: Ticket, draft: EditFields): Partial<EditFields> {
  const update: { title?: string; body?: string } = {};
  if (draft.title !== base.title) update.title = draft.title;
  if (draft.body !== base.body) update.body = draft.body;
  return update;
}

/**
 * Moves a draft onto a newer Ticket: a field the Person changed keeps the draft value, and a field
 * they left alone takes the newer value, so Save never reverts someone else's change by accident.
 */
export function rebaseDraft(draft: EditFields, oldBase: Ticket, latest: Ticket): EditFields {
  const keep = <K extends keyof EditFields>(key: K): EditFields[K] => draft[key] === oldBase[key] ? latest[key] : draft[key];
  return { title: keep("title"), body: keep("body") };
}

/**
 * The latest immediate change that can be undone, as the notice shows it. `partial` marks a change
 * only part of which was saved: the error notice names what was not, and offers this Undo.
 */
export type UndoNotice = Readonly<{ ticketId: string; text: string; partial?: true }>;

/** How a field is named in notices. */
export const FIELD_LABEL: Readonly<Record<WriteField, string>> = {
  status: "Status", priority: "Priority", assignee: "Assignee", epicId: "Epic",
};

/** Shown when Undo is refused because the Ticket changed after the change being undone. */
export const UNDO_UNAVAILABLE = "This Ticket changed since; Undo is no longer available.";

export type ControllerState = Readonly<{
  snapshot: Snapshot;
  /** Whether a first snapshot has arrived. */
  loaded: boolean;
  showArchived: boolean;
  filters: Filters;
  /** The view the Person chose. */
  view: View;
  /** How the Board groups its cards. */
  lanes: Lanes;
  /** Every view's panel layout (SDK `PanelLayoutState`) the view applies, or `null` for the defaults. */
  layout: PanelLayoutState | null;
  /** The current view's Ticket, which every view shares while they are linked; the detail pane shows it. */
  selectedTicketId: string | null;
  /**
   * Each view's Ticket while the views are unlinked, or `null` while they are linked. The current
   * view's entry is always `selectedTicketId`.
   */
  viewSelections: ViewSelections | null;
  /**
   * Whether the current view opened on a Ticket it did not last show, and has not brought it into
   * view yet (`arrival`).
   */
  arriving: boolean;
  /** The selected Ticket in full, with any edit in progress. */
  detail: DetailState | null;
  names: NamesState;
  /** An Epic action or a title and body Save is in flight. Immediate field saves never set it. */
  busy: boolean;
  error: string | null;
  /** The latest immediate change, offered for Undo until the next one or until closed. */
  undo: UndoNotice | null;
}>;

/**
 * The remembered parts a Person can change before the remembered state loads, each with how to
 * tell that an update changed it. Restore leaves a part the Person changed as they set it. Each
 * view's selected Ticket is such a part too, tracked by the view it was chosen in (`chosenIn`).
 */
const REMEMBERED_PARTS = {
  layout: (before, after) => before.layout !== after.layout,
  view: (before, after) => before.view !== after.view,
  lanes: (before, after) => before.lanes !== after.lanes,
  epicFilter: (before, after) => before.filters.epicId !== after.filters.epicId,
  priorityFilter: (before, after) => before.filters.priority !== after.filters.priority,
  assigneeFilter: (before, after) => before.filters.assignee !== after.filters.assignee,
  statusFilter: (before, after) => before.filters.status !== after.filters.status,
  textFilter: (before, after) => before.filters.text !== after.filters.text,
  showArchived: (before, after) => before.showArchived !== after.showArchived,
  linked: (before, after) => (before.viewSelections === null) !== (after.viewSelections === null),
} satisfies Record<string, (before: ControllerState, after: ControllerState) => boolean>;

export type RememberedPart = keyof typeof REMEMBERED_PARTS;

/** State changes that say which Ticket is selected after them. */
type TicketChange = Partial<ControllerState> & Pick<ControllerState, "selectedTicketId">;

export const PRIORITIES: readonly Priority[] = ["high", "medium", "low"];
export const STATUSES: readonly Status[] = ["not_ready", "ready", "in_progress", "done", "cancelled"];

export const PRIORITY_LABEL: Readonly<Record<Priority, string>> = { high: "High", medium: "Medium", low: "Low" };
export const STATUS_LABEL: Readonly<Record<Status, string>> = {
  not_ready: "Not ready", ready: "Ready", in_progress: "In progress", done: "Done", cancelled: "Cancelled",
};

const EMPTY: Snapshot = { availability: "catching_up", warnings: [], epics: [], tickets: [] };

const titleCollator = new Intl.Collator(undefined, { sensitivity: "accent" });

/** `tickets` without the views that have none, as remembered. */
function withTicket(tickets: Partial<ViewSelections>): Partial<Record<View, string>> {
  return Object.fromEntries(Object.entries(tickets).filter(([, ticketId]) => ticketId !== null));
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Epics alphabetically, ignoring case; equal titles keep creation order. */
export function sortEpics(epics: readonly Epic[]): Epic[] {
  return [...epics].sort((a, b) => titleCollator.compare(a.title, b.title)
    || byText(a.createdOrder, b.createdOrder) || byText(a.epicId, b.epicId));
}

/** Tickets by priority (high first), then status in its listed order, then creation order. */
export function sortTickets(tickets: readonly TicketSummary[]): TicketSummary[] {
  return [...tickets].sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority)
    || STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status)
    || byText(a.createdOrder, b.createdOrder) || byText(a.ticketId, b.ticketId));
}

/**
 * Card order within a Board column or lane: priority (high first), then Ticket Version, newest
 * first. Versions are fixed-length hex Order Keys, so text order is causal order.
 */
export function compareCards(a: TicketSummary, b: TicketSummary): number {
  return PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority)
    || byText(b.version, a.version) || byText(a.ticketId, b.ticketId);
}

/** Tickets in card order (`compareCards`). */
export function sortCards(tickets: readonly TicketSummary[]): TicketSummary[] {
  return [...tickets].sort(compareCards);
}

export const LANES: readonly Lanes[] = ["none", "epic", "assignee", "priority"];
export const LANES_LABEL: Readonly<Record<Exclude<Lanes, "none">, string>> = { epic: "Epic", assignee: "Assignee", priority: "Priority" };

/**
 * One Board lane: the Tickets of one Epic, one assignee or one priority, or every Ticket when the
 * Board has no lanes. `value` is the lane's field value: an Epic ID, a Principal ID (`null` for
 * Unassigned), a priority, or `null` for the single lane.
 */
export type BoardLane = Readonly<{
  /** Unique among the lanes of one kind, and stable while the group exists. */
  key: string;
  kind: Lanes;
  value: string | null;
  label: string;
  tickets: readonly TicketSummary[];
  /**
   * Whether no card can be moved into this lane: an archived Epic, or an assignee who is not a
   * current Workspace Person, which the Backend refuses. Cards already in it can still change status.
   */
  closed: boolean;
}>;

/**
 * Where a card is moved: a status column and, on a Board with lanes, a lane. The lane's `value` is
 * as `BoardLane` has it: an Epic ID, a Principal ID (`null` for Unassigned) or a priority.
 */
export type MoveTarget = Readonly<{
  status?: Status;
  lane?: Readonly<{ kind: Exclude<Lanes, "none">; value: string | null }>;
}>;

/**
 * The field changes a move makes, against a Ticket's current values; empty when it is already there.
 * With `every`, each field the target names is sent even when it equals `current`: while earlier
 * writes are still pending, `current` is not yet what the Ticket will be when this move runs.
 */
export function moveChanges(current: FieldValues, target: MoveTarget, every = false): FieldChanges {
  const changes: { status?: Status; priority?: Priority; assignee?: string | null; epicId?: string } = {};
  const differs = <F extends keyof FieldValues>(field: F, value: FieldValues[F]) => every || value !== current[field];
  if (target.status !== undefined && differs("status", target.status)) changes.status = target.status;
  const lane = target.lane;
  if (lane?.kind === "priority" && lane.value !== null && differs("priority", lane.value as Priority)) changes.priority = lane.value as Priority;
  if (lane?.kind === "assignee" && differs("assignee", lane.value)) changes.assignee = lane.value;
  if (lane?.kind === "epic" && lane.value !== null && differs("epicId", lane.value)) changes.epicId = lane.value;
  return changes;
}

/**
 * Holds the Backlog snapshot the Backend publishes and the UI's own navigation state, and turns
 * user actions into Package requests. Rendering is the view's job; the controller only announces
 * changes.
 */
export class BacklogController {
  private readonly client: TypedPackageClient<BacklogContract>;
  private readonly announce: () => void;
  private _state: ControllerState = {
    snapshot: EMPTY,
    loaded: false,
    showArchived: false,
    filters: DEFAULT_FILTERS,
    view: DEFAULT_VIEW,
    lanes: DEFAULT_LANES,
    layout: null,
    selectedTicketId: null,
    viewSelections: null,
    arriving: false,
    detail: null,
    names: { available: false, cursor: "0", principals: [] },
    busy: false,
    error: null,
    undo: null,
  };
  private disposed = false;
  /** Immediate field saves, queued per Ticket. */
  private readonly writes: TicketWrites;
  /** The writes behind `state.undo`. */
  private undoRecord: UndoRecord | null = null;
  /** Fields with an immediate save queued or in flight, by Ticket, with how many. */
  private readonly pendingFields = new Map<string, Map<WriteField, number>>();
  /** An Epic this Installation just created, chosen in the Epic filter once its record is listed. */
  private pendingEpicId: string | null = null;
  /** Tickets this Installation just created, by the view they were created in, selected there once listed. */
  private readonly pendingTickets = new Map<View, string>();
  /** A roster arriving in parts, held until its last part. */
  private pendingNames: { cursor: string; parts: number; nextPart: number; principals: Principal[] } | null = null;
  /** Orders `backlog.ticket.get` answers; only the latest request may fill the detail pane. */
  private loadSequence = 0;
  private navigationSignal: AbortSignal | undefined;
  /** The listed version the newest `backlog.ticket.get` was sent for. */
  private requestedVersion: string | null = null;
  /** Drafts of Tickets not open in the pane (or not loaded yet), oldest first, by Ticket ID. */
  private readonly drafts = new Map<string, Draft>();
  private readonly remember: RememberSink | undefined;
  /** Whether the remembered state was applied or could not be read. */
  private restoreSettled = false;
  /** Remembered parts the Person changed before restore settled. */
  private readonly touched = new Set<RememberedPart>();
  /** Views the Person chose a Ticket in before restore settled. */
  private readonly chosenIn = new Set<View>();
  /** The view a link opened in before restore settled, until another Ticket is chosen. */
  private linkOpenedIn: View | null = null;
  /** The Ticket each view showed when it was last left, or before the Package switch; none if not known. */
  private lastShown: Partial<ViewSelections> = {};
  /** Drafts the Person saved or cancelled before restore settled; their remembered copies stay gone. */
  private readonly forgotten = new Set<string>();

  constructor(client: TypedPackageClient<BacklogContract>, announce: () => void, remember?: RememberSink) {
    this.client = client;
    this.announce = announce;
    this.remember = remember;
    this.writes = new TicketWrites(client, (ticketId) => this.listedBase(ticketId), () => {
      if (!this.disposed) this.announce();
    });
  }

  /**
   * Restores remembered state: the view, the lanes, every filter, show-archived, the panel layout,
   * the drafts, whether the views are linked, and the selected Ticket: each view's own while they
   * are unlinked. A link being opened keeps the current view's Ticket from being restored. The
   * selected Ticket's draft reopens in edit mode once the Ticket is read. A part the Person already
   * changed stays as they set it, and so do their own drafts and open edit. Restore then settles,
   * and held changes may be sent. A view that shows again what it showed before arrives at nothing,
   * so the remembered layout stays.
   */
  restore(state: RememberedState, restoreSelection = true): void {
    if (this.disposed) return;
    this.restoreSettled = true;
    const untouched = (part: RememberedPart) => !this.touched.has(part);
    this.restoreDrafts(state.drafts);
    const { filters } = this._state;
    const remembered = state.filters;
    const pick = <K extends keyof Filters>(key: K, part: RememberedPart): Filters[K] => untouched(part) ? remembered[key] : filters[key];
    const view = untouched("view") ? state.view : this._state.view;
    const selection = this.restoredSelection(state, view, restoreSelection);
    // A state that does not say what each view showed still had its Ticket in the view that was open.
    // A Ticket shown before restore is newer than what is remembered.
    this.lastShown = { ...(state.shownTickets ?? { [state.view]: state.selectedTicketId ?? null }), ...withTicket(this.lastShown) };
    const { selectedTicketId } = this._state;
    this.showTicket({
      view,
      ...selection,
      // A Ticket kept through restore was opened by a link, which is no arrival, or is arriving already.
      arriving: selection.selectedTicketId === selectedTicketId ? this._state.arriving : this.arrivesAt(view, selection.selectedTicketId),
      ...(untouched("lanes") ? { lanes: state.lanes } : {}),
      ...(untouched("showArchived") ? { showArchived: state.showArchived } : {}),
      filters: {
        epicId: pick("epicId", "epicFilter"),
        priority: pick("priority", "priorityFilter"),
        assignee: pick("assignee", "assigneeFilter"),
        status: pick("status", "statusFilter"),
        text: boundFind(pick("text", "textFilter")),
      },
      // One map holds every view's Panels: the Person's own entries win, the others are restored.
      layout: untouched("layout") ? state.layout ?? null : { ...(state.layout ?? {}), ...(this._state.layout ?? {}) },
    });
    this.reopenDraft();
    this.remember?.release();
  }

  /**
   * The Tickets to select on restore, with `view` shown. A Ticket the Person chose stays in the view
   * they chose it in, or in every view when the views are linked. A link that opened, or is about
   * to, belongs to the view shown; the other views restore their own Tickets.
   */
  private restoredSelection(state: RememberedState, view: View, restoreSelection: boolean): Pick<ControllerState, "selectedTicketId" | "viewSelections"> {
    const before = this._state;
    const linkOpened = this.linkOpenedIn === before.view;
    const keepCurrent = linkOpened || !restoreSelection;
    const remembered = (each: View) => (state.viewSelections === undefined ? state.selectedTicketId : state.viewSelections[each]) ?? null;
    const linked = this.touched.has("linked") ? before.viewSelections === null : state.viewSelections === undefined;
    if (linked) {
      return { selectedTicketId: keepCurrent || this.chosenIn.size > 0 ? before.selectedTicketId : remembered(view), viewSelections: null };
    }
    // The link moves to the view shown, so the view it opened in has nothing of the Person's to keep.
    if (linkOpened) this.chosenIn.delete(before.view);
    const pick = (each: View): string | null => {
      if (each === view && keepCurrent) return before.selectedTicketId;
      if (!this.chosenIn.has(each)) return remembered(each);
      return before.viewSelections === null ? before.selectedTicketId : before.viewSelections[each];
    };
    const viewSelections = { board: pick("board"), ticket: pick("ticket"), list: pick("list") };
    return { selectedTicketId: viewSelections[view], viewSelections };
  }

  /**
   * Settles restore when nothing is remembered or it could not be read: what the Person sees is
   * kept, and held changes may be sent.
   */
  settleRestore(): void {
    if (this.disposed) return;
    this.restoreSettled = true;
    this.forgotten.clear();
    this.remember?.release();
  }

  /**
   * Takes in remembered drafts. The Person's own drafts are newer, so they win and stay last; the
   * open edit and drafts the Person saved or cancelled are not brought back.
   */
  private restoreDrafts(remembered: Readonly<Record<string, Draft>>): void {
    const mine = new Map(this.drafts);
    const detail = this._state.detail;
    const open = detail?.edit != null ? detail.ticketId : null;
    this.drafts.clear();
    for (const [key, draft] of Object.entries(remembered)) {
      if (!mine.has(key) && key !== open && !this.forgotten.has(key)) this.drafts.set(key, draft);
    }
    for (const [key, draft] of mine) this.drafts.set(key, draft);
    this.forgotten.clear();
  }

  /** Opens the shown Ticket's remembered draft when the Ticket is already read and not in edit. */
  private reopenDraft(): void {
    const detail = this._state.detail;
    if (detail?.ticket == null || detail.edit !== null) return;
    const stored = this.drafts.get(detail.ticketId);
    if (stored === undefined) return;
    this.drafts.delete(detail.ticketId);
    this.update({ detail: { ...detail, edit: restoreEdit(stored, detail.ticket) } });
  }

  /**
   * The state to remember, and the draft key that must survive trimming (the open Ticket's). The
   * open edit is remembered even without changes, so edit mode survives; other drafts only exist
   * when they hold changes.
   */
  rememberedState(): { state: RememberedState; keep: string | null } {
    const { detail, filters, showArchived, view, lanes, layout, selectedTicketId, viewSelections } = this._state;
    const drafts: Record<string, Draft> = Object.fromEntries(this.drafts);
    const edit = detail?.edit ?? null;
    if (detail !== null && edit !== null) drafts[detail.ticketId] = draftOf(edit);
    const state: RememberedState = {
      view,
      lanes,
      filters: { epicId: filters.epicId, priority: filters.priority, assignee: filters.assignee, status: filters.status,
        text: boundFind(filters.text) },
      showArchived,
      ...(selectedTicketId === null ? {} : { selectedTicketId }),
      // Present, even when empty, means unlinked.
      ...(viewSelections === null ? {}
        : { viewSelections: withTicket(viewSelections) }),
      // Present, even when empty: without it, the open view counts as having shown its Ticket.
      shownTickets: withTicket(this.shownTickets),
      ...(layout === null ? {} : { layout }),
      drafts,
    };
    return { state, keep: selectedTicketId };
  }

  get state(): ControllerState {
    return this._state;
  }

  /** Epics alphabetically, hiding archived ones unless Show archived is on. */
  get visibleEpics(): readonly Epic[] {
    return sortEpics(this._state.snapshot.epics.filter((epic) => this._state.showArchived || !epic.archived));
  }

  /**
   * The Epic dropdown's Epics: those `visibleEpics` lists, and the chosen Epic even when it is
   * archived and hidden, so it shows as chosen.
   */
  get epicChoices(): readonly Epic[] {
    const chosen = this.chosenEpic;
    const epics = this.visibleEpics;
    return chosen === null || epics.includes(chosen) ? epics : sortEpics([...epics, chosen]);
  }

  /** The Epic the Epic filter names, or `null` for All Epics (or an Epic not listed yet). */
  get chosenEpic(): Epic | null {
    const { epicId } = this._state.filters;
    return epicId === null ? null : this._state.snapshot.epics.find((epic) => epic.epicId === epicId) ?? null;
  }

  /**
   * The Tickets every filter lets through, in list order: the Epic, Priority, Assignee, find text
   * and Show archived, and the Status filter unless `status` is `false` (it applies to the List
   * only). An archived Ticket, or one in an archived Epic, shows only with Show archived, except
   * that choosing an archived Epic shows its open Tickets.
   */
  visibleTickets(options: Readonly<{ status?: boolean }> = {}): readonly TicketSummary[] {
    const { showArchived, filters, snapshot } = this._state;
    const archivedEpics = new Set(snapshot.epics.filter((epic) => epic.archived).map((epic) => epic.epicId));
    return sortTickets(snapshot.tickets.filter((ticket) => (filters.epicId === null || ticket.epicId === filters.epicId)
      && (showArchived || (!ticket.archived && (!archivedEpics.has(ticket.epicId) || ticket.epicId === filters.epicId)))
      && (filters.priority === null || ticket.priority === filters.priority)
      && matchesAssignee(filters.assignee, ticket.assignee)
      && (options.status === false || matchesStatus(filters.status, ticket.status))
      && matchesFind(ticket, filters.text)));
  }

  /**
   * `visibleTickets` grouped by Epic, Epics alphabetically. Only Epics with Tickets to show are
   * listed, except that the chosen Epic is always listed.
   */
  ticketGroups(options: Readonly<{ status?: boolean }> = {}): readonly Readonly<{ epic: Epic; tickets: readonly TicketSummary[] }>[] {
    const byEpic = new Map<string, TicketSummary[]>();
    for (const ticket of this.visibleTickets(options)) {
      const list = byEpic.get(ticket.epicId);
      if (list === undefined) byEpic.set(ticket.epicId, [ticket]);
      else list.push(ticket);
    }
    const chosen = this._state.filters.epicId;
    return sortEpics(this._state.snapshot.epics.filter((epic) => byEpic.has(epic.epicId) || epic.epicId === chosen))
      .map((epic) => ({ epic, tickets: byEpic.get(epic.epicId) ?? [] }));
  }

  /**
   * The Board's lanes for the chosen lane kind, over the Tickets every filter but Status lets
   * through, each lane's Tickets in card order:
   * - None: one lane with every Ticket;
   * - Epic: Epics alphabetically, as `ticketGroups` (the chosen Epic is listed even when empty);
   * - Assignee: by name, then Unassigned last;
   * - Priority: high to low, each priority the Priority filter lets through, even when empty.
   */
  boardLanes(): readonly BoardLane[] {
    const kind = this._state.lanes;
    if (kind === "epic") {
      return this.ticketGroups({ status: false }).map(({ epic, tickets }) => ({
        key: `epic:${epic.epicId}`, kind, value: epic.epicId,
        label: epic.archived ? `${epic.title} (archived)` : epic.title, tickets: sortCards(tickets), closed: epic.archived,
      }));
    }
    const tickets = this.visibleTickets({ status: false });
    if (kind === "priority") {
      const { priority } = this._state.filters;
      return PRIORITIES.filter((value) => priority === null || priority === value).map((value) => ({
        key: `priority:${value}`, kind, value, label: PRIORITY_LABEL[value],
        tickets: sortCards(tickets.filter((ticket) => ticket.priority === value)), closed: false,
      }));
    }
    if (kind === "assignee") {
      const byAssignee = new Map<string | null, TicketSummary[]>();
      for (const ticket of tickets) {
        const list = byAssignee.get(ticket.assignee);
        if (list === undefined) byAssignee.set(ticket.assignee, [ticket]);
        else list.push(ticket);
      }
      const named = [...byAssignee.keys()].filter((id): id is string => id !== null)
        .map((id) => ({ id, label: this.labelForAssignee(id) }))
        .sort((a, b) => titleCollator.compare(a.label, b.label) || byText(a.id, b.id));
      // Until the roster is known, the Backend alone can tell a former member.
      const { available, principals } = this._state.names;
      const current = new Set(principals.filter((principal) => principal.kind === "person").map((principal) => principal.principalId));
      const lanes: BoardLane[] = named.map(({ id, label }) => ({
        key: `assignee:${id}`, kind, value: id, label, tickets: sortCards(byAssignee.get(id)!), closed: available && !current.has(id),
      }));
      const unassigned = byAssignee.get(null);
      if (unassigned !== undefined) {
        lanes.push({
          key: `assignee:${UNASSIGNED_FILTER}`, kind, value: null, label: "Unassigned", tickets: sortCards(unassigned), closed: false,
        });
      }
      return lanes;
    }
    return [{ key: "none", kind, value: null, label: "All Tickets", tickets: sortCards(tickets), closed: false }];
  }

  /** Whether any filter, find text or Show archived differs from what Clear returns to. */
  get filtered(): boolean {
    const { filters, showArchived } = this._state;
    return showArchived || (Object.keys(DEFAULT_FILTERS) as (keyof Filters)[]).some((key) => filters[key] !== DEFAULT_FILTERS[key]);
  }

  /** Changes some filters; the others stay. Find text is cut to `MAX_FIND` characters. */
  setFilter(changes: Partial<Filters>): void {
    const next: Filters = { ...this._state.filters, ...changes };
    const filters = changes.text === undefined ? next : { ...next, text: boundFind(changes.text) };
    const current = this._state.filters;
    if ((Object.keys(filters) as (keyof Filters)[]).every((key) => filters[key] === current[key])) return;
    this.update({ filters });
  }

  /** Clears the filters, the Epic, find and Show archived. The view, the lanes and the selected Tickets stay. */
  clearFilters(): void {
    this.update({ filters: DEFAULT_FILTERS, showArchived: false });
  }

  /**
   * Shows another view, with its own Ticket when the views are unlinked. The view and its Ticket
   * change in one update, so no view shows another's Ticket. The view arrives at a Ticket that is
   * not the one it last showed.
   */
  setView(view: View): void {
    const { view: current, viewSelections, selectedTicketId } = this._state;
    if (view === current) return;
    this.lastShown = this.shownTickets;
    const ticketId = viewSelections === null ? selectedTicketId : viewSelections[view];
    this.showTicket({ view, selectedTicketId: ticketId, arriving: this.arrivesAt(view, ticketId) });
  }

  /**
   * The Ticket each view last showed. The current view shows its own, unless it is still arriving at
   * it: left before the Ticket is listed, the view arrives again next time.
   */
  private get shownTickets(): Partial<ViewSelections> {
    const { view, selectedTicketId, arriving } = this._state;
    return arriving ? this.lastShown : { ...this.lastShown, [view]: selectedTicketId };
  }

  /** Whether opening `view` on a Ticket is an arrival: the view last showed another, or none. */
  private arrivesAt(view: View, ticketId: string | null): boolean {
    return ticketId !== null && this.lastShown[view] !== ticketId;
  }

  /**
   * The Ticket the current view just opened on and must bring into view: one chosen in another view.
   * `null` until it is listed. The view calls `arrived` once it has shown it.
   */
  get arrival(): TicketSummary | null {
    return this._state.arriving ? this.selectedTicket : null;
  }

  /** The current view brought its `arrival` into view. A view calls this while it renders. */
  arrived(): void {
    this.apply({ arriving: false });
  }

  /** Whether the views share one selected Ticket. */
  get linked(): boolean {
    return this._state.viewSelections === null;
  }

  /**
   * Links the views, so each shows the current view's Ticket, or unlinks them, so each keeps its
   * own, starting from the current one. Nothing on screen changes but the toggle.
   */
  toggleLinked(): void {
    const { selectedTicketId } = this._state;
    // Either way every view now has the current Ticket, so a choice made before restore is every view's.
    if (this.chosenIn.size > 0) for (const view of VIEWS) this.choseIn(view);
    this.update({ viewSelections: this.linked ? { board: selectedTicketId, ticket: selectedTicketId, list: selectedTicketId } : null });
  }

  /** Groups the Board's cards another way. */
  setLanes(lanes: Lanes): void {
    if (lanes !== this._state.lanes) this.update({ lanes });
  }

  /** Applies a panel layout the person changed. What they did wins over an arrival still waiting. */
  setLayout(layout: PanelLayoutState): void {
    this.update({ layout, arriving: false });
  }

  /** Remembers a panel layout the current view already shows. A view calls this while it renders. */
  keepLayout(layout: PanelLayoutState): void {
    this.apply({ layout });
  }

  get selectedTicket(): TicketSummary | null {
    const id = this._state.selectedTicketId;
    return this._state.snapshot.tickets.find((ticket) => ticket.ticketId === id) ?? null;
  }

  get currentResource(): CurrentResource | null {
    const ticket = this._state.detail?.ticket;
    if (this.disposed || this.navigationSignal?.aborted || !ticket) return null;
    return { target: { segments: ["tickets", ticket.ticketId] }, label: boundedLinkLabel(ticket.title) };
  }

  /** Commit loading immediately; the read remains fenced by selection and cancellation. */
  navigate(target: LinkTarget, signal: AbortSignal): void {
    if (this.disposed || signal.aborted) return;
    const id = target.segments[1];
    if (target.segments.length !== 2 || target.segments[0] !== "tickets"
      || id === undefined || !/^[0-9a-f]{64}$/.test(id) || target.fragment !== undefined) {
      this.selectTicket(null);
      this.update({ error: "Unsupported Backlog link." });
      return;
    }
    this.choseIn(this._state.view);
    if (!this.restoreSettled) this.linkOpenedIn = this._state.view;
    // Re-select even an unchanged failed destination so explicit retry performs a fresh read.
    // The linked Ticket opens whatever the filters, and the filters stay (TEAM.SYS.BACKLOG-R13).
    this.openTicket({ selectedTicketId: id }, signal);
  }

  /**
   * The Epic field's choices: every Epic not archived, alphabetically, and the Ticket's own Epic
   * even when it is archived, so it shows as chosen.
   */
  epicOptions(current: string | null): readonly Epic[] {
    const epics = this._state.snapshot.epics;
    const open = epics.filter((epic) => !epic.archived);
    const own = epics.find((epic) => epic.epicId === current && epic.archived);
    return sortEpics(own === undefined ? open : [...open, own]);
  }

  /**
   * A Ticket's Status, Priority, Assignee and Epic as they are now, with the `version` they belong
   * to: the newest of the listing, the Ticket read for the detail pane, and what its last immediate
   * save learned. Archive and Restore send that `version` as their base version.
   */
  fieldValues(ticketId: string): TicketBase | null {
    const listed = this.listedBase(ticketId);
    const written = this.writes.latest(ticketId);
    if (written === null) return listed;
    return listed === null || written.version > listed.version ? written : listed;
  }

  /** Whether a Ticket (or one of its fields) has an immediate save queued or in flight. */
  pending(ticketId: string, field?: WriteField): boolean {
    if (field === undefined) return this.writes.pending(ticketId);
    return (this.pendingFields.get(ticketId)?.get(field) ?? 0) > 0;
  }

  /**
   * Saves one field at once (TEAM.SYS.BACKLOG-R05), in or out of an edit: Status and Priority with
   * `ticket.update`, Assignee with `ticket.assign`, Epic with `ticket.move`. A stale refusal about
   * other fields is sent again once; one about this field writes nothing and names it. The change
   * becomes the one Undo offers. Resolves `true` when the value is saved.
   */
  async setField<F extends WriteField>(ticketId: string, field: F, value: FieldValues[F]): Promise<boolean> {
    if (this.disposed) return false;
    const current = this.fieldValues(ticketId);
    if (current === null) return false;
    if (current[field] === value && !this.pending(ticketId)) return true;
    return this.save(ticketId, { [field]: value });
  }

  /**
   * Moves a card to another status column and, on a Board with lanes, another lane
   * (TEAM.SYS.BACKLOG-R08). One job of writes, in order: `ticket.update` with the status (and the
   * priority for a priority lane), then `ticket.assign` for an assignee lane or `ticket.move` for an
   * Epic lane. A move to where the card already is writes nothing. While an earlier write to the
   * Ticket is pending, every field the target names is sent, so the last drop wins. When a later
   * write fails, the earlier one stands, the failure is reported, and Undo reverts what was written
   * (TEAM.SYS.BACKLOG-R05). Resolves `true` when the whole move is saved.
   */
  async moveCard(ticketId: string, target: MoveTarget): Promise<boolean> {
    if (this.disposed) return false;
    const current = this.fieldValues(ticketId);
    if (current === null) return false;
    const changes = moveChanges(current, target, this.pending(ticketId));
    if (Object.keys(changes).length === 0) return true;
    return this.save(ticketId, changes);
  }

  /** Queues `changes` as one job, shows its fields pending, and offers the job for Undo. */
  private async save(ticketId: string, changes: FieldChanges): Promise<boolean> {
    const fields = Object.keys(changes) as WriteField[];
    const before = this.ticket(ticketId);
    for (const field of fields) this.trackPending(ticketId, field, 1);
    let result: WriteResult;
    try {
      result = await this.writes.enqueue(ticketId, writesFor(changes));
    } finally {
      for (const field of fields) this.trackPending(ticketId, field, -1);
    }
    if (this.disposed) return false;
    this.advanceEdit(ticketId, result);
    const notice: { undo?: UndoNotice; error?: string } = {};
    if (result.undo !== null) {
      this.undoRecord = result.undo;
      const text = this.describeChange(ticketId, result, before?.ref);
      notice.undo = result.failure === null ? { ticketId, text } : { ticketId, text, partial: true };
    }
    if (result.failure !== null) notice.error = this.describeRefusal(ticketId, result);
    if (notice.undo !== undefined || notice.error !== undefined) this.update(notice);
    else this.announce();
    return result.outcome === "applied";
  }

  /**
   * Reverts the latest immediate change: its inverse writes in reverse order, from the version it
   * produced. Refused, with nothing written, when the Ticket changed since.
   */
  async undo(): Promise<boolean> {
    const record = this.undoRecord;
    if (record === null || this.disposed) return false;
    this.undoRecord = null;
    this.update({ undo: null, error: null });
    const result = await this.writes.undo(record);
    if (this.disposed) return false;
    this.advanceEdit(record.ticketId, result);
    if (result.failure === null) {
      this.announce();
      return true;
    }
    this.update({ error: result.failure.stale ? UNDO_UNAVAILABLE : describeError(result.failure.error) });
    return false;
  }

  /** Hides the Undo notice; the change stays and can no longer be undone. */
  closeUndo(): void {
    if (this._state.undo === null) return;
    this.undoRecord = null;
    this.update({ undo: null });
  }

  /** Closes the notice: the error, and the Undo with it. Nothing is written. */
  closeNotice(): void {
    if (this._state.error === null && this._state.undo === null) return;
    this.undoRecord = null;
    this.update({ error: null, undo: null });
  }

  applySnapshot(snapshot: Snapshot): void {
    if (this.disposed) return;
    let { filters } = this._state;
    if (this.pendingEpicId !== null && snapshot.epics.some((epic) => epic.epicId === this.pendingEpicId)) {
      filters = { ...filters, epicId: this.pendingEpicId };
      this.pendingEpicId = null;
    }
    this.update({ snapshot, loaded: true, filters });
    for (const [view, ticketId] of [...this.pendingTickets]) {
      if (this.ticket(ticketId) === null) continue;
      this.pendingTickets.delete(view);
      this.selectIn(view, ticketId);
    }
    this.refreshDetail();
  }

  /** Applies a roster event, reassembling multi-part rosters by cursor and part order. */
  applyNames(names: Names): void {
    if (this.disposed) return;
    if (!names.available) {
      this.pendingNames = null;
      this.update({ names: { available: false, cursor: "0", principals: [] } });
      return;
    }
    if (this._state.names.available && BigInt(names.cursor) < BigInt(this._state.names.cursor)) return;
    let principals: readonly Principal[] = names.principals;
    if (names.part !== undefined && names.parts !== undefined) {
      if (names.part === 0) this.pendingNames = { cursor: names.cursor, parts: names.parts, nextPart: 0, principals: [] };
      const pending = this.pendingNames;
      if (!pending || pending.cursor !== names.cursor || pending.parts !== names.parts || names.part !== pending.nextPart) return;
      this.pendingNames = { ...pending, nextPart: pending.nextPart + 1, principals: [...pending.principals, ...names.principals] };
      if (names.part !== names.parts - 1) return;
      principals = this.pendingNames.principals;
    }
    this.pendingNames = null;
    this.update({ names: { available: true, cursor: names.cursor, principals } });
  }

  /** A Principal's display name: the name, with its fingerprint when another has the same name. */
  private principalLabel(principal: Principal): string {
    if (principal.name === null) return `${principal.kind === "agent" ? "Agent" : "Person"} · ${principal.fingerprint}`;
    const duplicate = this._state.names.principals.filter((other) => other.name === principal.name).length > 1;
    return duplicate ? `${principal.name} · ${principal.fingerprint}` : principal.name;
  }

  /** A label for an ID missing from the roster: "Former member" once the roster is known. */
  private absentLabel(id: string): string {
    const short = id.slice(0, SHORT_ID);
    return this._state.names.available ? `Former member · ${short}` : short;
  }

  /** Who signed a record (`creator`, `lastEditor`), by signing identity. */
  labelForIdentity(identity: string): string {
    const principal = this._state.names.principals.find((candidate) =>
      (candidate.authorKeys ?? [candidate.identity]).includes(identity));
    return principal ? this.principalLabel(principal) : this.absentLabel(identity);
  }

  /** An assignee by Principal ID; one absent from the roster is a former member. */
  labelForAssignee(principalId: string | null): string {
    if (principalId === null) return "Unassigned";
    const principal = this._state.names.principals.find((candidate) => candidate.principalId === principalId);
    return principal ? this.principalLabel(principal) : this.absentLabel(principalId);
  }

  /**
   * The assignee choices: "Unassigned" and every current Workspace Person, never an Agent. A
   * `current` assignee who is not a current Person (a former member) is listed too, so it shows
   * as chosen and can be changed.
   */
  assigneeOptions(current: string | null): readonly AssigneeOption[] {
    const persons = this._state.names.principals.filter((principal) => principal.kind === "person")
      .map((principal) => ({ value: principal.principalId, label: this.principalLabel(principal) }))
      .sort((a, b) => titleCollator.compare(a.label, b.label) || byText(a.value, b.value));
    const options: AssigneeOption[] = [{ value: UNASSIGNED, label: "Unassigned" }, ...persons];
    if (current !== null && !persons.some((option) => option.value === current)) {
      options.push({ value: current, label: this.labelForAssignee(current) });
    }
    return options;
  }

  /** Reports that live updates stopped; the listing shown may be out of date. */
  updatesStopped(): void {
    this.update({ error: "Backlog updates stopped. Switch to another Package and back to reconnect." });
  }

  toggleArchived(): void {
    this.update({ showArchived: !this._state.showArchived });
  }

  /**
   * Selects a Ticket and reads it in full: in every view while they are linked, or in the current
   * view only. An unsaved edit with changes on the Ticket left behind is kept as its draft and
   * reopens when that Ticket is selected again.
   */
  selectTicket(ticketId: string | null): void {
    if (this.navigationSignal) {
      // Requested versions belong to the old read, even when its answer was cancelled.
      ++this.loadSequence;
      this.requestedVersion = null;
    }
    this.navigationSignal = undefined;
    if (ticketId !== this._state.selectedTicketId) this.choseIn(this._state.view);
    if (ticketId === this._state.selectedTicketId && (ticketId === null || this._state.detail?.ticket != null)) {
      this.refreshDetail();
      this.update({ error: null });
      return;
    }
    this.openTicket({ selectedTicketId: ticketId });
  }

  /** Selects a Ticket in `view`, which need not be the current one; while the views are linked, in all. */
  private selectIn(view: View, ticketId: string): void {
    const { view: current, viewSelections, selectedTicketId } = this._state;
    if (viewSelections === null || view === current) {
      if (ticketId !== selectedTicketId) this.selectTicket(ticketId);
      return;
    }
    this.choseIn(view);
    this.update({ viewSelections: { ...viewSelections, [view]: ticketId } });
  }

  /** Notes a Ticket chosen in `view` before restore settles, so restore keeps it. */
  private choseIn(view: View): void {
    if (this.restoreSettled) return;
    this.chosenIn.add(view);
    if (this.linkOpenedIn === view) this.linkOpenedIn = null;
  }

  /** Applies `changes`, opening their Ticket unless it is the one already shown. */
  private showTicket(changes: TicketChange): void {
    if (changes.selectedTicketId === this._state.selectedTicketId) this.update(changes);
    else this.openTicket(changes);
  }

  /**
   * Applies `changes` with their Ticket not read yet, in one update, and reads it. The edit left
   * behind is kept as a draft, and reads and links still loading no longer matter.
   */
  private openTicket(changes: TicketChange, signal?: AbortSignal): void {
    const { selectedTicketId: ticketId } = changes;
    this.stashEdit();
    this.loadSequence++;
    this.requestedVersion = null;
    this.navigationSignal = signal;
    this.update({ arriving: false, ...changes, detail: ticketId === null ? null : { ticketId, ticket: null, edit: null }, error: null });
    if (ticketId !== null) void this.loadTicket(ticketId, this.ticket(ticketId)?.version ?? null);
  }

  /** Starts editing the selected Ticket from its current values. */
  startEdit(): void {
    const detail = this._state.detail;
    if (detail?.ticket == null || detail.edit !== null) return;
    this.update({ detail: { ...detail, edit: { base: detail.ticket, draft: fieldsOf(detail.ticket), stale: null } } });
  }

  /** Changes the draft, starting an edit first if none is in progress. */
  editDraft(changes: Partial<EditFields>): void {
    this.startEdit();
    const detail = this._state.detail;
    if (detail?.edit == null) return;
    this.update({ detail: { ...detail, edit: { ...detail.edit, draft: { ...detail.edit.draft, ...changes } } } });
  }

  /** Discards the draft, here and in the remembered state. */
  cancelEdit(): void {
    const detail = this._state.detail;
    if (detail?.edit == null) return;
    this.forgetDraft(detail.ticketId);
    this.update({ detail: { ...detail, edit: null }, error: null });
  }

  /**
   * Saves the draft: `backlog.ticket.update` with only the changed title and body, on the version
   * the edit is based on. A stale refusal keeps the draft and records the current Ticket for the
   * notice.
   */
  async saveEdit(): Promise<boolean> {
    const detail = this._state.detail;
    const edit = detail?.edit;
    if (detail == null || edit == null || this.disposed || this._state.busy) return false;
    const title = edit.draft.title.trim();
    if (title.length === 0 || [...title].length > MAX_TITLE) {
      this.update({ error: describeError({ code: "backlog.invalid" }) });
      return false;
    }
    const { ticketId } = detail;
    this.update({ busy: true, error: null });
    let base = edit.base;
    try {
      // After the Ticket's queued immediate saves, which move the edit's base forward.
      const saved = await this.writes.serialize(ticketId, async () => {
        const open = this._state.detail;
        if (open?.ticketId !== ticketId || open.edit === null) return false;
        base = open.edit.base;
        const changes = changedFields(base, { ...open.edit.draft, title });
        if (Object.keys(changes).length === 0) return true;
        const { version } = await this.client.request("backlog.ticket.update", { ticketId, baseVersion: base.version, ...changes });
        base = { ...base, ...changes, version };
        return true;
      });
      if (!saved) {
        this.update({ busy: false });
        return false;
      }
    } catch (error) {
      if (isAbortError(error) || this.disposed) return false;
      const stale = await this.staleTicket(error, ticketId, base);
      const current = this._state.detail;
      if (current?.ticketId === ticketId && current.edit !== null) {
        this.update({
          detail: { ticketId, ticket: stale ?? current.ticket, edit: { ...current.edit, stale } },
          busy: false,
          error: stale === null ? describeError(error) : null,
        });
      } else {
        this.update({ busy: false, error: describeError(error) });
      }
      return false;
    }
    this.forgetDraft(ticketId);
    const current = this._state.detail;
    if (current?.ticketId === ticketId) {
      // `base` now holds the saved values; read the Ticket again for its attribution.
      const fresh = current.ticket !== null && current.ticket.version >= base.version;
      this.update({ detail: { ticketId, ticket: fresh ? current.ticket : base, edit: null }, busy: false });
      if (!fresh) void this.loadTicket(ticketId, base.version);
    } else {
      this.update({ busy: false });
    }
    return true;
  }

  /**
   * After a stale refusal: reads the current Ticket and moves the draft onto it. Fields the Person
   * changed keep the draft value, so the draft text can be saved again.
   */
  async useLatest(): Promise<boolean> {
    const detail = this._state.detail;
    if (detail?.edit == null) return false;
    const { ticketId } = detail;
    const latest = await this.perform(() => this.client.request("backlog.ticket.get", { ticketId }));
    const current = this._state.detail;
    if (latest === null || current?.ticketId !== ticketId || current.edit === null) return false;
    const draft = rebaseDraft(current.edit.draft, current.edit.base, latest);
    this.update({ detail: { ticketId, ticket: latest, edit: { base: latest, draft, stale: null } } });
    return true;
  }

  /** Creates an Epic and chooses it in the Epic filter once it is listed. */
  async createEpic(title: string): Promise<boolean> {
    const created = await this.perform(() => this.client.request("backlog.epic.create", { title: title.trim() }));
    if (created === null) return false;
    if (this._state.snapshot.epics.some((epic) => epic.epicId === created.epicId)) this.setFilter({ epicId: created.epicId });
    else this.pendingEpicId = created.epicId;
    return true;
  }

  async renameEpic(epicId: string, title: string): Promise<boolean> {
    return (await this.perform(() => this.client.request("backlog.epic.rename", { epicId, title: title.trim() }))) !== null;
  }

  async archiveEpic(epicId: string): Promise<boolean> {
    return (await this.perform(() => this.client.request("backlog.epic.archive", { epicId }))) !== null;
  }

  async restoreEpic(epicId: string): Promise<boolean> {
    return (await this.perform(() => this.client.request("backlog.epic.restore", { epicId }))) !== null;
  }

  /**
   * Creates a Ticket with the default priority, and `status` or the default status, and selects it
   * once it is listed, in the view it was created in.
   */
  async createTicket(epicId: string, title: string, status?: Status): Promise<boolean> {
    const { view } = this._state;
    const created = await this.perform(() => this.client.request("backlog.ticket.create",
      { epicId, title: title.trim(), ...(status === undefined ? {} : { status }) }));
    if (created === null) return false;
    // Linked views share one selection, so only the newest Ticket waits for it.
    if (this.linked) this.pendingTickets.clear();
    if (this.ticket(created.ticketId) !== null) this.selectIn(view, created.ticketId);
    else this.pendingTickets.set(view, created.ticketId);
    return true;
  }

  /** Archives a Ticket after its queued immediate saves, on the version they produced. */
  async archiveTicket(ticketId: string): Promise<boolean> {
    return this.archiveOrRestore("backlog.ticket.archive", ticketId);
  }

  /** Restores a Ticket after its queued immediate saves, on the version they produced. */
  async restoreTicket(ticketId: string): Promise<boolean> {
    return this.archiveOrRestore("backlog.ticket.restore", ticketId);
  }

  private async archiveOrRestore(operation: "backlog.ticket.archive" | "backlog.ticket.restore", ticketId: string): Promise<boolean> {
    if (this.ticket(ticketId) === null) return false;
    return (await this.perform(() => this.writes.serialize(ticketId, () => {
      const current = this.fieldValues(ticketId);
      if (current === null) return Promise.reject({ code: "backlog.not_found" });
      return this.client.request(operation, { ticketId, baseVersion: current.version });
    }))) !== null;
  }

  dispose(): void {
    this.disposed = true;
  }

  /** Reads the selected Ticket again when the listing shows a version the pane has not read. */
  private refreshDetail(): void {
    const detail = this._state.detail;
    const summary = this.selectedTicket;
    if (detail === null || summary === null || detail.ticketId !== summary.ticketId) return;
    if (detail.ticket?.version === summary.version || this.requestedVersion === summary.version) return;
    void this.loadTicket(detail.ticketId, summary.version);
  }

  private async loadTicket(ticketId: string, listedVersion: string | null = null): Promise<void> {
    const sequence = ++this.loadSequence;
    const signal = this.navigationSignal;
    this.requestedVersion = listedVersion;
    try {
      const ticket = await this.client.request("backlog.ticket.get", { ticketId });
      const detail = this._state.detail;
      if (this.disposed || signal?.aborted || sequence !== this.loadSequence || detail?.ticketId !== ticketId) return;
      // An answer older than what the pane already shows (a save just landed) changes nothing.
      if (detail.ticket !== null && detail.ticket.version > ticket.version) return;
      const stored = detail.edit === null ? this.drafts.get(ticketId) : undefined;
      if (stored !== undefined) this.drafts.delete(ticketId);
      this.update({ detail: { ...detail, ticket, edit: stored === undefined ? detail.edit : restoreEdit(stored, ticket) }, error: null });
    } catch (error) {
      if (isAbortError(error) || this.disposed || signal?.aborted || sequence !== this.loadSequence) return;
      this.requestedVersion = null;
      const missing = packageErrorCode(error) === "backlog.not_found";
      this.update({
        ...(missing ? { detail: { ticketId, ticket: null, edit: this._state.detail?.edit ?? null } } : {}),
        error: missing ? "Ticket not found." : describeError(error),
      });
    }
  }

  /** The current Ticket a `backlog.stale_version` refusal carries, reading the body if it was left out. */
  private async staleTicket(error: unknown, ticketId: string, base: Ticket): Promise<Ticket | null> {
    if (!isPackageRequestError(error) || error.packageError?.code !== "backlog.stale_version") return null;
    const details = error.packageError.details as unknown as { ticket?: Ticket; bodyOmitted?: boolean };
    const ticket = details.ticket;
    if (ticket === undefined) return null;
    if (details.bodyOmitted !== true) return ticket;
    try {
      return await this.client.request("backlog.ticket.get", { ticketId });
    } catch {
      // Without the body, show the other current values and keep the body the draft started from.
      return { ...ticket, body: base.body };
    }
  }

  /** A Ticket's immediate fields and version from the listing, or the detail pane's read when newer. */
  private listedBase(ticketId: string): TicketBase | null {
    const listed = this.ticket(ticketId);
    const detail = this._state.detail;
    const read = detail?.ticketId === ticketId ? detail.ticket : null;
    const newest = read !== null && (listed === null || read.version > listed.version) ? read : listed;
    if (newest === null) return null;
    return { status: newest.status, priority: newest.priority, assignee: newest.assignee, epicId: newest.epicId, version: newest.version };
  }

  private trackPending(ticketId: string, field: WriteField, delta: 1 | -1): void {
    const fields = this.pendingFields.get(ticketId) ?? new Map<WriteField, number>();
    const count = (fields.get(field) ?? 0) + delta;
    if (count > 0) fields.set(field, count);
    else fields.delete(field);
    if (fields.size > 0) this.pendingFields.set(ticketId, fields);
    else this.pendingFields.delete(ticketId);
  }

  /**
   * Moves an open edit's base past the Person's own accepted writes, so a later Save is not refused
   * because of them. Only a write based on the edit's own version moves it: when someone else's
   * change came between, the base stays and Save still shows the stale notice.
   */
  private advanceEdit(ticketId: string, result: WriteResult): void {
    const detail = this._state.detail;
    const edit = detail?.edit;
    if (detail?.ticketId !== ticketId || edit == null) return;
    let base = edit.base;
    for (const step of result.steps) {
      if (step.baseVersion !== base.version) break;
      base = { ...base, ...step.write.changes, version: step.version };
    }
    if (base !== edit.base) this.update({ detail: { ...detail, edit: { ...edit, base } } });
  }

  /** "Changed Status from Ready to Done on #ref." for what a job wrote. */
  private describeChange(ticketId: string, result: WriteResult, ref: string | undefined): string {
    const all = result.steps.flatMap((step) => (Object.keys(step.write.changes) as WriteField[]).map((field) => {
      const from = this.describeValue(field, step.before[field]);
      const to = this.describeValue(field, (step.write.changes as Partial<FieldValues>)[field]);
      return { from, to, text: `${FIELD_LABEL[field]} from ${from} to ${to}` };
    }));
    // A field sent again while an earlier write was pending may not have changed.
    const changed = all.filter((part) => part.from !== part.to);
    const parts = (changed.length > 0 ? changed : all).map((part) => part.text);
    const reference = ref ?? this.ticket(ticketId)?.ref ?? ticketId.slice(0, 4);
    return `Changed ${parts.join(", ")} on #${reference}.`;
  }

  private describeValue(field: WriteField, value: FieldValues[WriteField] | undefined): string {
    switch (field) {
      case "status": return STATUS_LABEL[value as Status];
      case "priority": return PRIORITY_LABEL[value as Priority];
      case "assignee": return this.labelForAssignee((value ?? null) as string | null);
      case "epicId": return this._state.snapshot.epics.find((epic) => epic.epicId === value)?.title ?? "another Epic";
    }
  }

  /** The notice for a refused immediate save: the field someone else changed, or the error. */
  private describeRefusal(ticketId: string, result: WriteResult): string {
    const failure = result.failure!;
    const ref = this.ticket(ticketId)?.ref ?? ticketId.slice(0, 4);
    if (result.outcome === "partial") {
      const reason = failure.stale ? `someone else changed ${FIELD_LABEL[failure.field]}` : describeError(failure.error);
      return `Only part of the change to #${ref} was saved: ${FIELD_LABEL[failure.field]} was not (${reason.replace(/\.$/, "")}).`;
    }
    if (!failure.stale) return describeError(failure.error);
    return `Someone else changed ${FIELD_LABEL[failure.field]} on #${ref}, so your change was not saved.`;
  }

  /** Keeps the open edit, when it changes anything, as the draft of the Ticket being left. */
  private stashEdit(): void {
    const detail = this._state.detail;
    if (detail?.edit == null) return;
    const draft = draftOf(detail.edit);
    if (!hasChanges(draft)) return;
    this.drafts.delete(detail.ticketId);
    this.drafts.set(detail.ticketId, draft);
    // The newest drafts win; the open Ticket's own draft is added on top when remembered.
    for (const key of this.drafts.keys()) {
      if (this.drafts.size < MAX_DRAFTS) break;
      this.drafts.delete(key);
    }
  }

  private forgetDraft(ticketId: string): void {
    this.drafts.delete(ticketId);
    if (!this.restoreSettled) this.forgotten.add(ticketId);
    this.remember?.clear(ticketId);
  }

  private ticket(ticketId: string): TicketSummary | null {
    return this._state.snapshot.tickets.find((ticket) => ticket.ticketId === ticketId) ?? null;
  }

  private async perform<T>(action: () => Promise<T>): Promise<T | null> {
    if (this.disposed || this._state.busy) return null;
    this.update({ busy: true, error: null });
    try {
      const result = await action();
      this.update({ busy: false });
      return result;
    } catch (error) {
      if (isAbortError(error) || this.disposed) return null;
      this.update({ busy: false, error: describeError(error) });
      return null;
    }
  }

  /** Applies `changes` to the state (`apply`) and announces it, so the page renders. */
  private update(changes: Partial<ControllerState>): void {
    if (this.disposed) return;
    this.apply(changes);
    this.announce();
  }

  /**
   * Applies `changes` to the state and remembers what the Person changed, without a render. While the
   * views are unlinked, the selected Ticket is also recorded as the current view's. One rule:
   * setting a string `error` without an `undo` key in the same `changes` ends the earlier change's
   * Undo (`undo` and its record), because the error is about something else. Pass `undo` with the
   * error to keep it, as a partial save does for the part that was saved.
   */
  private apply(changes: Partial<ControllerState>): void {
    if (this.disposed) return;
    if (typeof changes.error === "string" && !("undo" in changes) && this._state.undo !== null) {
      // An error about something else ends the earlier change's Undo, so clearing the error never
      // brings it back. Only a partial save's own error comes with its Undo.
      this.undoRecord = null;
      changes = { ...changes, undo: null };
    }
    const before = this._state;
    let after: ControllerState = { ...before, ...changes };
    const { view, selectedTicketId, viewSelections } = after;
    if (viewSelections !== null && viewSelections[view] !== selectedTicketId) {
      after = { ...after, viewSelections: { ...viewSelections, [view]: selectedTicketId } };
    }
    this._state = after;
    let remembered = before.detail?.edit !== after.detail?.edit || before.selectedTicketId !== after.selectedTicketId
      || before.viewSelections !== after.viewSelections
      // Ending an arrival changes what the view last showed (`shownTickets`), even when nothing else changes.
      || before.arriving !== after.arriving;
    for (const [part, changed] of Object.entries(REMEMBERED_PARTS)) {
      if (!changed(before, after)) continue;
      remembered = true;
      if (!this.restoreSettled) this.touched.add(part as RememberedPart);
    }
    if (remembered) this.remember?.changed();
  }
}

export function describeError(error: unknown): string {
  const code = packageErrorCode(error) ?? (error as { code?: unknown } | null)?.code;
  switch (code) {
    case "backlog.stale_version":
      return "This Ticket changed since you saw it. Check the current version and try again.";
    case "backlog.not_found":
      return "That Epic or Ticket is no longer available.";
    case "backlog.epic_archived":
      return "That Epic is archived. Restore it first.";
    case "backlog.invalid":
      return "Titles are 1 to 256 characters with no leading or trailing spaces.";
    case "backlog.too_large":
      return "That is too long to save.";
    case "backlog.assignee_invalid":
      return "Only a current Workspace Person can be assigned.";
    case "backlog.unavailable":
      return "The Backlog is unavailable right now. Try again.";
    default:
      return describePackageError(error);
  }
}
