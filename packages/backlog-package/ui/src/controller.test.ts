import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { describe, expect, it } from "vitest";
import type { BacklogContract, Epic, TicketSummary } from "./contract.generated";
import { BacklogController, UNDO_UNAVAILABLE, VIEWS, describeError, matchesFind, sortEpics, sortTickets } from "./controller";
import type { ControllerState } from "./controller";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";

function epic(n: number, title: string, archived = false): Epic {
  return { epicId: recordId(n), title, archived, createdOrder: order(n) };
}

function ticket(n: number, fields: Partial<TicketSummary>): TicketSummary {
  return {
    ticketId: recordId(n), ref: recordId(n), epicId: recordId(1), title: `T${n}`, status: "not_ready", priority: "medium",
    assignee: null, archived: false, version: order(n), createdOrder: order(n), ...fields,
  };
}

describe("tree ordering", () => {
  it("orders Epics alphabetically ignoring case, ties by creation order", () => {
    const sorted = sortEpics([epic(5, "beta"), epic(3, "Alpha"), epic(4, "alpha"), epic(1, "Gamma"), epic(2, "ALPHA")]);
    expect(sorted.map((e) => `${e.title}@${parseInt(e.createdOrder, 16)}`))
      .toEqual(["ALPHA@2", "Alpha@3", "alpha@4", "beta@5", "Gamma@1"]);
  });

  it("orders Tickets by priority, then status order, then creation order", () => {
    const sorted = sortTickets([
      ticket(1, { title: "low ready", priority: "low", status: "ready" }),
      ticket(2, { title: "med done", priority: "medium", status: "done" }),
      ticket(3, { title: "high in progress", priority: "high", status: "in_progress" }),
      ticket(4, { title: "med not ready later", priority: "medium", status: "not_ready" }),
      ticket(5, { title: "high not ready", priority: "high", status: "not_ready" }),
      ticket(0, { title: "med not ready first", priority: "medium", status: "not_ready" }),
      ticket(6, { title: "med ready", priority: "medium", status: "ready" }),
    ]);
    expect(sorted.map((t) => t.title)).toEqual([
      "high not ready", "high in progress",
      "med not ready first", "med not ready later", "med ready", "med done",
      "low ready",
    ]);
  });
});

/** Lets pending requests answer without any timer. */
async function flush(): Promise<void> {
  for (let round = 0; round < 20; round += 1) await Promise.resolve();
}

/** A controller fed from the in-memory Backend, with the first snapshot applied. */
function setup(seed: Parameters<typeof createFakeBacklog>[0]) {
  const backlog = createFakeBacklog(seed);
  const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
  controller.applySnapshot(backlog.snapshot());
  return { backlog, controller };
}

const A = recordId(1);
const B = recordId(2);
const C = recordId(3);

const seed = () => ({
  epics: [epic(1, "Alpha"), epic(2, "beta"), epic(3, "Closed", true)],
  tickets: [
    { epicId: A, title: "A high ready", priority: "high" as const, status: "ready" as const },
    { epicId: A, title: "A low ready", priority: "low" as const, status: "ready" as const },
    { epicId: A, title: "A high done", priority: "high" as const, status: "done" as const },
    { epicId: A, title: "A archived high ready", priority: "high" as const, status: "ready" as const, archived: true },
    { epicId: B, title: "B medium not ready" },
    { epicId: C, title: "C high ready", priority: "high" as const, status: "ready" as const },
  ],
});

/** The titles of the Tickets the filters show in one Epic, in list order. */
function titles(controller: BacklogController, epicId: string): string[] {
  return controller.visibleTickets().filter((t) => t.epicId === epicId).map((t) => t.title);
}

describe("BacklogController", () => {
  it("hides archived Epics and Tickets until show archived is on", () => {
    const { controller } = setup(seed());
    controller.setFilter({ status: null });
    expect(controller.visibleEpics.map((e) => e.title)).toEqual(["Alpha", "beta"]);
    expect(titles(controller, A)).toEqual(["A high ready", "A high done", "A low ready"]);
    // A Ticket in an archived Epic is hidden too.
    expect(titles(controller, C)).toEqual([]);
    controller.toggleArchived();
    expect(controller.visibleEpics.map((e) => e.title)).toEqual(["Alpha", "beta", "Closed"]);
    expect(titles(controller, A)).toEqual(["A high ready", "A archived high ready", "A high done", "A low ready"]);
    expect(titles(controller, C)).toEqual(["C high ready"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the defaults with nothing remembered
  it("starts on the Board with no lanes, All Epics and open work", () => {
    const { controller } = setup(seed());
    expect(controller.state.view).toBe("board");
    expect(controller.state.lanes).toBe("none");
    expect(controller.state.filters).toEqual({ epicId: null, priority: null, assignee: null, status: "not_done", text: "" });
    expect(controller.filtered).toBe(false);
    expect(controller.chosenEpic).toBeNull();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Tickets grouped by Epic
  it("groups the shown Tickets by Epic, alphabetically, and always lists the chosen Epic", () => {
    const { controller } = setup(seed());
    expect(controller.ticketGroups().map(({ epic, tickets }) => [epic.title, tickets.map((t) => t.title)])).toEqual([
      ["Alpha", ["A high ready", "A low ready"]],
      ["beta", ["B medium not ready"]],
    ]);
    controller.setFilter({ epicId: B, priority: "high" });
    expect(controller.ticketGroups().map(({ epic, tickets }) => [epic.title, tickets.length])).toEqual([["beta", 0]]);
    // An archived Epic chosen on purpose shows its open Tickets.
    controller.setFilter({ epicId: C, priority: null });
    expect(controller.chosenEpic?.title).toBe("Closed");
    expect(controller.epicChoices.map((e) => e.title)).toEqual(["Alpha", "beta", "Closed"]);
    expect(titles(controller, C)).toEqual(["C high ready"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — find matches the reference or the title
  it("finds Tickets by reference, with or without #, and by title, ignoring case", () => {
    const ticket = { ticketId: "72c17a49".padEnd(64, "0"), ref: "72c1", title: "Write the Guide" };
    expect(matchesFind(ticket, "")).toBe(true);
    expect(matchesFind(ticket, "#72c1")).toBe(true);
    expect(matchesFind(ticket, "72C1")).toBe(true);
    expect(matchesFind(ticket, "#72c17a")).toBe(true);
    expect(matchesFind(ticket, "guide")).toBe(true);
    expect(matchesFind(ticket, " the GUIDE ")).toBe(true);
    expect(matchesFind(ticket, "#guide")).toBe(false);
    expect(matchesFind(ticket, "72c2")).toBe(false);
  });

  it("shows only open work until a status filter is chosen, and Cancelled counts as done", () => {
    const { backlog, controller } = setup(seed());
    expect(titles(controller, A)).toEqual(["A high ready", "A low ready"]);
    const ready = controller.visibleTickets().find((t) => t.title === "A low ready")!;
    backlog.tickets.get(ready.ticketId)!.status = "cancelled";
    controller.applySnapshot(backlog.snapshot());
    expect(titles(controller, A)).toEqual(["A high ready"]);
    controller.setFilter({ status: "cancelled" });
    expect(titles(controller, A)).toEqual(["A low ready"]);
    // The Board ignores the Status filter.
    expect(controller.visibleTickets({ status: false }).filter((t) => t.epicId === A)).toHaveLength(3);
    controller.setFilter({ status: null });
    expect(titles(controller, A)).toEqual(["A high ready", "A high done", "A low ready"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — every view's Panel layout is remembered in one map
  it("remembers every view's panel layout in one map", () => {
    const { controller } = setup(seed());
    expect(controller.state.layout).toBeNull();
    expect(controller.rememberedState().state.layout).toBeUndefined();
    const layout = { list: { width: 400, collapsed: false }, "board-ticket": { width: 300, collapsed: true } };
    controller.setLayout(layout);
    expect(controller.rememberedState().state.layout).toEqual(layout);
    const restored = setup(seed()).controller;
    restored.restore({ ...controller.rememberedState().state });
    expect(restored.state.layout).toEqual(layout);
    expect(restored.rememberedState().state).not.toHaveProperty("navWidth");
    expect(restored.rememberedState().state).not.toHaveProperty("selectedEpicId");
    expect(restored.rememberedState().state).not.toHaveProperty("editing");
  });

  it("sends each Ticket's current version as baseVersion", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    await controller.setField(target.ticketId, "epicId", B);
    expect(backlog.requests().at(-1)).toEqual({
      operation: "backlog.ticket.move", payload: { ticketId: target.ticketId, baseVersion: target.version, epicId: B },
    });
    const movedVersion = backlog.tickets.get(target.ticketId)!.version;
    expect(movedVersion).not.toBe(target.version);
    controller.applySnapshot(backlog.snapshot());
    await controller.archiveTicket(target.ticketId);
    expect(backlog.requests().at(-1)).toEqual({
      operation: "backlog.ticket.archive", payload: { ticketId: target.ticketId, baseVersion: movedVersion },
    });
    controller.applySnapshot(backlog.snapshot());
    await controller.restoreTicket(target.ticketId);
    expect(backlog.requests().at(-1)?.operation).toBe("backlog.ticket.restore");
    expect(controller.state.error).toBeNull();
  });

  it("shows a stale refusal as an error", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    backlog.remoteChange(target.ticketId, { status: "done" });
    expect(await controller.archiveTicket(target.ticketId)).toBe(false);
    expect(controller.state.error).toMatch(/changed since you saw it/);
  });

  it("sends Epic requests with trimmed titles and chooses a new Epic once listed", async () => {
    const { backlog, controller } = setup(seed());
    expect(await controller.createEpic("  Roadmap ")).toBe(true);
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.create", payload: { title: "Roadmap" } });
    controller.applySnapshot(backlog.snapshot());
    const created = controller.visibleEpics.find((e) => e.title === "Roadmap")!;
    expect(controller.state.filters.epicId).toBe(created.epicId);
    expect(controller.chosenEpic?.epicId).toBe(created.epicId);
    await controller.renameEpic(A, " Apex ");
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.rename", payload: { epicId: A, title: "Apex" } });
    await controller.archiveEpic(A);
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.archive", payload: { epicId: A } });
    await controller.restoreEpic(A);
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.restore", payload: { epicId: A } });
  });

  it("creates a Ticket with defaults and selects it once listed", async () => {
    const { backlog, controller } = setup(seed());
    expect(await controller.createTicket(B, " Write docs ")).toBe(true);
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.ticket.create", payload: { epicId: B, title: "Write docs" } });
    expect(controller.state.selectedTicketId).toBeNull();
    controller.applySnapshot(backlog.snapshot());
    expect(controller.selectedTicket?.title).toBe("Write docs");
    expect(controller.selectedTicket?.status).toBe("not_ready");
    expect(controller.selectedTicket?.priority).toBe("medium");
    // Creating a Ticket changes no filter.
    expect(controller.state.filters.epicId).toBeNull();
  });

  describe("linking the views", () => {
    /** A controller with every announced state, and the IDs of three Tickets. */
    function linking() {
      const backlog = createFakeBacklog(seed());
      const states: ControllerState[] = [];
      const controller: BacklogController = new BacklogController(typedPackageClient<BacklogContract>(backlog.client),
        () => states.push(controller.state));
      controller.applySnapshot(backlog.snapshot());
      const [first, second, third] = controller.visibleTickets().map((t) => t.ticketId) as [string, string, string];
      return { backlog, controller, states, first, second, third };
    }

    /** The Ticket each view shows, visiting every view and coming back. */
    function shown(controller: BacklogController): (string | null)[] {
      const { view } = controller.state;
      const tickets = VIEWS.map((each) => {
        controller.setView(each);
        return controller.state.selectedTicketId;
      });
      controller.setView(view);
      return tickets;
    }

    // Verifies: TEAM.SYS.BACKLOG-R08 — linked by default: one Ticket in every view
    it("starts linked, and a Ticket chosen in one view is selected in all", () => {
      const { controller, first } = linking();
      expect(controller.linked).toBe(true);
      controller.selectTicket(first);
      expect(shown(controller)).toEqual([first, first, first]);
      expect(controller.rememberedState().state).not.toHaveProperty("viewSelections");
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — unlinked, each view keeps its own Ticket, read in full on return
    it("keeps a Ticket per view while unlinked", async () => {
      const { controller, first, second, third } = linking();
      controller.selectTicket(first);
      controller.toggleLinked();
      controller.setView("ticket");
      controller.selectTicket(second);
      controller.setView("list");
      controller.selectTicket(third);
      expect(shown(controller)).toEqual([first, second, third]);
      controller.setView("board");
      await flush();
      expect(controller.state.detail).toMatchObject({ ticketId: first, ticket: { ticketId: first } });
      controller.selectTicket(null);
      expect(shown(controller)).toEqual([null, second, third]);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — unlinking changes nothing shown; linking applies the current view's Ticket
    it("starts every view from the current Ticket when unlinked, and applies the current one when linked", async () => {
      const { controller, first, second } = linking();
      controller.selectTicket(first);
      await flush();
      const before = controller.state;
      controller.toggleLinked();
      expect(controller.linked).toBe(false);
      expect(controller.state).toEqual({ ...before, viewSelections: { board: first, ticket: first, list: first } });
      expect(shown(controller)).toEqual([first, first, first]);
      controller.setView("list");
      controller.selectTicket(second);
      await flush();
      const { detail } = controller.state;
      controller.toggleLinked();
      expect(controller.linked).toBe(true);
      expect(controller.state.detail).toBe(detail);
      expect(shown(controller)).toEqual([second, second, second]);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — no view ever shows another view's Ticket
    it("changes the view, the Ticket and its detail in one update", async () => {
      const { controller, states, first, second } = linking();
      controller.selectTicket(first);
      controller.toggleLinked();
      controller.setView("list");
      controller.selectTicket(second);
      await flush();
      states.length = 0;
      controller.setView("board");
      expect(states).toHaveLength(1);
      expect(states[0]).toMatchObject({ view: "board", selectedTicketId: first, detail: { ticketId: first, ticket: null, edit: null } });
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — an answer for the view left behind does not fill the next view's Ticket
    it("ignores the read of the view left behind, and reads a Ticket shown in both views once", async () => {
      const { backlog, controller, first, second } = linking();
      controller.selectTicket(first);
      controller.toggleLinked();
      controller.setView("list");
      controller.selectTicket(second);
      controller.setView("board");
      await flush();
      expect(controller.state.detail?.ticket?.ticketId).toBe(first);
      const reads = backlog.reads().length;
      controller.setView("ticket");
      await flush();
      expect(controller.state.detail?.ticket?.ticketId).toBe(first);
      expect(backlog.reads()).toHaveLength(reads);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — a created Ticket is selected in the view it was created in
    it("selects a created Ticket only in its view, even when listed after the Person changed view", async () => {
      const { backlog, controller, first } = linking();
      controller.selectTicket(first);
      controller.toggleLinked();
      await controller.createTicket(B, "From the Board");
      controller.setView("list");
      await controller.createTicket(B, "From the List");
      controller.setView("ticket");
      await flush();
      const { detail } = controller.state;
      controller.applySnapshot(backlog.snapshot());
      const id = (title: string) => backlog.snapshot().tickets.find((t) => t.title === title)!.ticketId;
      expect(controller.state.selectedTicketId).toBe(first);
      expect(controller.state.detail).toBe(detail);
      expect(shown(controller)).toEqual([id("From the Board"), first, id("From the List")]);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — the same when the Ticket is listed before the create is answered
    it("selects a created Ticket in its view when it is listed before the answer", async () => {
      const { backlog, controller, first } = linking();
      controller.selectTicket(first);
      controller.toggleLinked();
      const release = backlog.hold();
      const creating = controller.createTicket(B, "Early");
      controller.setView("list");
      backlog.beforeNext("backlog.ticket.create", () => {
        // The listing arrives while the answer is still on its way.
        void Promise.resolve().then(() => controller.applySnapshot(backlog.snapshot()));
      });
      release();
      expect(await creating).toBe(true);
      const created = backlog.snapshot().tickets.find((t) => t.title === "Early")!.ticketId;
      expect(shown(controller)).toEqual([created, first, first]);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — linked, a created Ticket is selected in every view
    it("selects a created Ticket in every view while linked", async () => {
      const { backlog, controller } = linking();
      await controller.createTicket(B, "New");
      controller.setView("list");
      controller.applySnapshot(backlog.snapshot());
      const created = backlog.snapshot().tickets.find((t) => t.title === "New")!.ticketId;
      expect(shown(controller)).toEqual([created, created, created]);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — linked, the newest created Ticket is the one selected
    it("selects the newest of several Tickets created in different views while linked", async () => {
      const { backlog, controller } = linking();
      await controller.createTicket(B, "One");
      controller.setView("list");
      await controller.createTicket(B, "Two");
      controller.setView("board");
      await controller.createTicket(B, "Three");
      controller.applySnapshot(backlog.snapshot());
      const newest = backlog.snapshot().tickets.find((t) => t.title === "Three")!.ticketId;
      expect(shown(controller)).toEqual([newest, newest, newest]);
    });
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — an immediate save moves the open edit's base forward
  it("saves a status change at once while a title edit is open, then the title Save succeeds", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    controller.selectTicket(target.ticketId);
    await flush();
    controller.editDraft({ title: "Renamed by me" });
    expect(await controller.setField(target.ticketId, "status", "in_progress")).toBe(true);
    const afterStatus = backlog.tickets.get(target.ticketId)!.version;
    expect(controller.state.detail?.edit?.base).toMatchObject({ status: "in_progress", version: afterStatus });
    expect(controller.state.detail?.edit?.draft).toEqual({ title: "Renamed by me", body: "" });
    expect(await controller.saveEdit()).toBe(true);
    expect(backlog.requests().filter((call) => call.operation.startsWith("backlog.ticket.")).map((call) => call.payload)).toEqual([
      { ticketId: target.ticketId, baseVersion: target.version, status: "in_progress" },
      { ticketId: target.ticketId, baseVersion: afterStatus, title: "Renamed by me" },
    ]);
    expect(controller.state.detail?.edit).toBeNull();
    expect(controller.state.error).toBeNull();
    expect(backlog.tickets.get(target.ticketId)).toMatchObject({ status: "in_progress", title: "Renamed by me" });
  });

  // Verifies: TEAM.SYS.BACKLOG-R04 — someone else's change still makes the open edit stale
  it("keeps the edit's base when someone else changed the Ticket first, so Save still shows the stale notice", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    controller.selectTicket(target.ticketId);
    await flush();
    controller.editDraft({ body: "Mine" });
    backlog.remoteChange(target.ticketId, { title: "Theirs" });
    // The status save is retried on the current version, since the title is another field.
    expect(await controller.setField(target.ticketId, "status", "done")).toBe(true);
    expect(controller.state.detail?.edit?.base.version).toBe(target.version);
    expect(await controller.saveEdit()).toBe(false);
    expect(controller.state.detail?.edit?.stale).toMatchObject({ title: "Theirs", status: "done" });
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — the edit is title and body only
  it("holds only title and body in an edit, and remembers no other field", async () => {
    const { controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    controller.selectTicket(target.ticketId);
    await flush();
    controller.startEdit();
    expect(Object.keys(controller.state.detail!.edit!.draft).sort()).toEqual(["body", "title"]);
    await controller.setField(target.ticketId, "priority", "low");
    controller.editDraft({ body: "Changed" });
    expect(controller.rememberedState().state.drafts[target.ticketId]).toEqual({
      baseVersion: controller.state.detail!.edit!.base.version, body: "Changed",
    });
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a title Save waits for the Ticket's queued immediate saves
  it("starts a title Save after the Ticket's queued immediate saves", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    controller.selectTicket(target.ticketId);
    await flush();
    controller.editDraft({ title: "Mine" });
    const release = backlog.hold();
    const status = controller.setField(target.ticketId, "status", "done");
    const save = controller.saveEdit();
    await flush();
    expect(controller.pending(target.ticketId)).toBe(true);
    expect(controller.pending(target.ticketId, "status")).toBe(true);
    release();
    expect(await status).toBe(true);
    expect(await save).toBe(true);
    expect(controller.pending(target.ticketId)).toBe(false);
    expect(backlog.tickets.get(target.ticketId)).toMatchObject({ status: "done", title: "Mine" });
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — busy guards Epic actions and Save only
  it("keeps Epic actions behind busy while immediate saves still go out", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    const release = backlog.hold();
    const creating = controller.createEpic("Roadmap");
    expect(controller.state.busy).toBe(true);
    expect(await controller.renameEpic(A, "Other")).toBe(false);
    const saving = controller.setField(target.ticketId, "priority", "low");
    await flush();
    expect(backlog.requests().map((call) => call.operation)).toEqual(["backlog.epic.create", "backlog.ticket.update"]);
    release();
    expect(await creating).toBe(true);
    expect(await saving).toBe(true);
    expect(controller.state.busy).toBe(false);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — Undo covers the latest immediate change only
  it("undoes only the latest immediate change, and refuses once the Ticket changed", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets()[0]!;
    await controller.setField(target.ticketId, "status", "done");
    await controller.setField(target.ticketId, "priority", "low");
    expect(controller.state.undo?.text).toBe(`Changed Priority from High to Low on #${target.ref}.`);
    expect(await controller.undo()).toBe(true);
    expect(backlog.tickets.get(target.ticketId)).toMatchObject({ status: "done", priority: "high" });
    expect(controller.state.undo).toBeNull();
    expect(await controller.undo()).toBe(false);

    await controller.setField(target.ticketId, "assignee", null);
    expect(controller.state.undo).toBeNull();
    await controller.setField(target.ticketId, "status", "ready");
    backlog.remoteChange(target.ticketId, { title: "Elsewhere" });
    expect(await controller.undo()).toBe(false);
    expect(controller.state.error).toBe(UNDO_UNAVAILABLE);
    expect(backlog.tickets.get(target.ticketId)!.status).toBe("ready");
  });

  describe("a move while an earlier one is still saving", () => {
    const ALICE = "a".repeat(64);
    const BOB = "b".repeat(64);
    const one = (fields: Partial<{ epicId: string; assignee: string }>) => setup({
      epics: [epic(1, "Alpha"), epic(2, "beta")],
      tickets: [{ epicId: A, title: "Moving", status: "ready" as const, assignee: ALICE, ...fields }],
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — the last drop wins even when an earlier drop's writes are still pending
    it("ends where the last drop put the card when the second drop equals what is already saved", async () => {
      const { backlog, controller } = one({});
      const id = controller.visibleTickets({ status: false })[0]!.ticketId;
      let release = () => undefined as void;
      // The first move's status lands; its assign is held.
      backlog.beforeNext("backlog.ticket.update", () => { release = backlog.hold(); });
      const first = controller.moveCard(id, { status: "done", lane: { kind: "assignee", value: BOB } });
      await flush();
      expect(backlog.tickets.get(id)).toMatchObject({ status: "done", assignee: ALICE });
      // Against the finished values (Done, Alice) this drop changes nothing, yet it must still write.
      const second = controller.moveCard(id, { status: "done", lane: { kind: "assignee", value: ALICE } });
      release();
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(backlog.tickets.get(id)).toMatchObject({ status: "done", assignee: ALICE });
      expect(controller.state.undo?.text).toBe(`Changed Assignee from ${controller.labelForAssignee(BOB)} to ${controller.labelForAssignee(ALICE)} on #${controller.visibleTickets({ status: false })[0]!.ref}.`);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — a drop back to where the card was, while the first move is held, still wins
    it("moves the card back when the second drop is where the card was before the first", async () => {
      const { backlog, controller } = one({});
      const id = controller.visibleTickets({ status: false })[0]!.ticketId;
      const release = backlog.hold();
      const first = controller.moveCard(id, { status: "done", lane: { kind: "assignee", value: BOB } });
      const second = controller.moveCard(id, { status: "ready", lane: { kind: "assignee", value: ALICE } });
      await flush();
      release();
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(backlog.tickets.get(id)).toMatchObject({ status: "ready", assignee: ALICE });
      // Not pending: a drop where the card is writes nothing.
      const count = backlog.requests().length;
      expect(await controller.moveCard(id, { status: "ready", lane: { kind: "assignee", value: ALICE } })).toBe(true);
      expect(backlog.requests()).toHaveLength(count);
    });

    // Verifies: TEAM.SYS.BACKLOG-R08 — the same holds for an Epic lane
    it("ends in the last drop's Epic", async () => {
      const { backlog, controller } = one({});
      const id = controller.visibleTickets({ status: false })[0]!.ticketId;
      let release = () => undefined as void;
      backlog.beforeNext("backlog.ticket.update", () => { release = backlog.hold(); });
      const first = controller.moveCard(id, { status: "done", lane: { kind: "epic", value: B } });
      await flush();
      expect(backlog.tickets.get(id)).toMatchObject({ status: "done", epicId: A });
      const second = controller.moveCard(id, { status: "done", lane: { kind: "epic", value: A } });
      release();
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(backlog.tickets.get(id)).toMatchObject({ status: "done", epicId: A });
    });
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — lanes no card can move into: archived Epics and former members
  it("marks archived-Epic lanes and lanes of assignees who are not current Persons as closed", () => {
    const ALICE = "a".repeat(64);
    const FORMER = "f".repeat(64);
    const { controller } = setup({
      epics: [epic(1, "Alpha"), epic(2, "Closed", true)],
      tickets: [
        { epicId: A, title: "Open", status: "ready" as const, assignee: ALICE },
        { epicId: B, title: "In closed Epic", status: "ready" as const, assignee: FORMER },
        { epicId: A, title: "Nobody", status: "ready" as const },
      ],
    });
    controller.toggleArchived();
    controller.setLanes("epic");
    expect(controller.boardLanes().map((lane) => [lane.label, lane.closed])).toEqual([["Alpha", false], ["Closed (archived)", true]]);
    controller.setLanes("assignee");
    // Until the roster is known, no assignee lane is closed: the Backend decides.
    expect(controller.boardLanes().map((lane) => lane.closed)).toEqual([false, false, false]);
    controller.applyNames({ available: true, cursor: "1", principals: [
      { principalId: ALICE, identity: "1".repeat(64), kind: "person", name: "Alice", fingerprint: "111111111111" },
    ] });
    expect(controller.boardLanes().map((lane) => [lane.value, lane.closed])).toEqual([[ALICE, false], [FORMER, true], [null, false]]);
  });

  it("describes Backlog error codes", () => {
    const error = (code: string) => ({ code });
    expect(describeError(error("backlog.epic_archived"))).toMatch(/archived/);
    expect(describeError(error("backlog.not_found"))).toMatch(/no longer available/);
    expect(describeError(error("backlog.invalid"))).toMatch(/1 to 256/);
  });
});
