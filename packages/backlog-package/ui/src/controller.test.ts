import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { describe, expect, it } from "vitest";
import type { BacklogContract, Epic, TicketSummary } from "./contract.generated";
import { BacklogController, UNDO_UNAVAILABLE, describeError, sortEpics, sortTickets } from "./controller";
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

describe("BacklogController", () => {
  it("hides archived Epics and Tickets until show archived is on", () => {
    const { controller } = setup(seed());
    controller.setStatusFilter(null);
    expect(controller.visibleEpics.map((e) => e.title)).toEqual(["Alpha", "beta"]);
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A high ready", "A high done", "A low ready"]);
    controller.toggleArchived();
    expect(controller.visibleEpics.map((e) => e.title)).toEqual(["Alpha", "beta", "Closed"]);
    expect(controller.visibleTickets(A).map((t) => t.title))
      .toEqual(["A high ready", "A archived high ready", "A high done", "A low ready"]);
  });

  it("lists the chosen Epic, else the selected Ticket's Epic, else the first Epic", () => {
    const { backlog, controller } = setup(seed());
    expect(controller.currentEpic?.epicId).toBe(A);
    const inB = backlog.snapshot().tickets.find((t) => t.epicId === B)!;
    controller.selectTicket(inB.ticketId);
    expect(controller.state.selectedEpicId).toBe(B);
    expect(controller.currentEpic?.epicId).toBe(B);
    controller.selectEpic(A);
    expect(controller.currentEpic?.epicId).toBe(A);
    // Choosing an Epic keeps the Ticket in the detail pane.
    expect(controller.state.selectedTicketId).toBe(inB.ticketId);
    // An Epic hidden by the archive toggle falls back to the first listed Epic.
    controller.toggleArchived();
    controller.selectEpic(C);
    controller.toggleArchived();
    expect(controller.currentEpic?.epicId).toBe(B);
    expect(controller.rememberedState().state.selectedEpicId).toBe(C);
  });

  it("shows only open work until a status filter is chosen, and Cancelled counts as done", () => {
    const { backlog, controller } = setup(seed());
    expect(controller.state.filters).toEqual({ priority: null, status: "not_done" });
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A high ready", "A low ready"]);
    const ready = controller.visibleTickets(A)[1]!;
    backlog.tickets.get(ready.ticketId)!.status = "cancelled";
    controller.applySnapshot(backlog.snapshot());
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A high ready"]);
    controller.setStatusFilter("cancelled");
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A low ready"]);
    controller.setStatusFilter(null);
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A high ready", "A high done", "A low ready"]);
  });

  it("remembers the panel layout, and reads a remembered rail width as the Tickets panel's width", () => {
    const { controller } = setup(seed());
    expect(controller.state.layout).toBeNull();
    expect(controller.rememberedState().state.layout).toBeUndefined();
    const layout = { epics: { width: 200, collapsed: true }, tickets: { width: 400, collapsed: false } };
    controller.setLayout(layout);
    expect(controller.rememberedState().state.layout).toEqual(layout);
    const base = { filters: { priority: null, status: null }, showArchived: false, drafts: {} };
    // A layout the Person set before restore stays (CR-004).
    controller.restore({ ...base, navWidth: 512 });
    expect(controller.state.layout).toEqual(layout);
    const fromWidth = setup(seed()).controller;
    fromWidth.restore({ ...base, navWidth: 512 });
    expect(fromWidth.state.layout).toEqual({ tickets: { width: 512, collapsed: false } });
    expect(fromWidth.rememberedState().state).not.toHaveProperty("navWidth");
    expect(fromWidth.rememberedState().state).not.toHaveProperty("expandedEpicIds");
    const fromLayout = setup(seed()).controller;
    fromLayout.restore({ ...base, navWidth: 512, layout });
    expect(fromLayout.state.layout).toEqual(layout);
  });

  it("combines filters, keeps every Epic and clears each filter on its own", () => {
    const { controller } = setup(seed());
    controller.setStatusFilter(null);
    controller.setPriorityFilter("high");
    expect(controller.visibleEpics.map((e) => e.title)).toEqual(["Alpha", "beta"]);
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A high ready", "A high done"]);
    expect(controller.visibleTickets(B)).toEqual([]);
    controller.setStatusFilter("ready");
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A high ready"]);
    controller.setPriorityFilter(null);
    expect(controller.state.filters).toEqual({ priority: null, status: "ready" });
    expect(controller.visibleTickets(A).map((t) => t.title)).toEqual(["A high ready", "A low ready"]);
    controller.setStatusFilter(null);
    expect(controller.visibleTickets(A)).toHaveLength(3);
  });

  it("sends each Ticket's current version as baseVersion", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets(A)[0]!;
    await controller.moveTicket(target.ticketId, B);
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
    const target = controller.visibleTickets(A)[0]!;
    backlog.remoteChange(target.ticketId, { status: "done" });
    expect(await controller.archiveTicket(target.ticketId)).toBe(false);
    expect(controller.state.error).toMatch(/changed since you saw it/);
  });

  it("sends Epic requests with trimmed titles and lists a new Epic once listed", async () => {
    const { backlog, controller } = setup(seed());
    expect(await controller.createEpic("  Roadmap ")).toBe(true);
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.create", payload: { title: "Roadmap" } });
    controller.applySnapshot(backlog.snapshot());
    const created = controller.visibleEpics.find((e) => e.title === "Roadmap")!;
    expect(controller.currentEpic?.epicId).toBe(created.epicId);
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
  });

  it("offers every other non-archived Epic as a move destination", () => {
    const { controller } = setup(seed());
    const target = controller.visibleTickets(A)[0]!;
    expect(controller.moveDestinations(target).map((e) => e.epicId)).toEqual([B]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — an immediate save moves the open edit's base forward
  it("saves a status change at once while a title edit is open, then the title Save succeeds", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets(A)[0]!;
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
    const target = controller.visibleTickets(A)[0]!;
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
    const target = controller.visibleTickets(A)[0]!;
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

  it("starts a title Save after the Ticket's queued immediate saves", async () => {
    const { backlog, controller } = setup(seed());
    const target = controller.visibleTickets(A)[0]!;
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
    const target = controller.visibleTickets(A)[0]!;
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
    const target = controller.visibleTickets(A)[0]!;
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

  it("describes Backlog error codes", () => {
    const error = (code: string) => ({ code });
    expect(describeError(error("backlog.epic_archived"))).toMatch(/archived/);
    expect(describeError(error("backlog.not_found"))).toMatch(/no longer available/);
    expect(describeError(error("backlog.invalid"))).toMatch(/1 to 256/);
  });
});
