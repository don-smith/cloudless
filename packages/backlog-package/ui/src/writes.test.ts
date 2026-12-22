import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { describe, expect, it } from "vitest";
import type { BacklogContract, Snapshot } from "./contract.generated";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import { TicketWrites, writesFor } from "./writes";
import type { TicketBase } from "./writes";

const ALPHA = recordId(1);
const BETA = recordId(2);
const BOB = "b".repeat(64);

/** Lets queued jobs reach their next request without any timer. */
async function flush(): Promise<void> {
  for (let round = 0; round < 20; round += 1) await Promise.resolve();
}

/**
 * A write queue over the in-memory Backend. The queue reads Tickets from a listing taken now, as
 * the UI reads its last snapshot, so a later remote change makes that listing stale.
 */
function setup() {
  const backlog = createFakeBacklog({
    epics: [
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
      { epicId: BETA, title: "Beta", archived: false, createdOrder: order(2) },
    ],
    tickets: [
      { epicId: ALPHA, title: "First", status: "ready", priority: "high" },
      { epicId: ALPHA, title: "Second", status: "not_ready", priority: "low" },
    ],
  });
  let listing: Snapshot = backlog.snapshot();
  const lookup = (ticketId: string): TicketBase | null => listing.tickets.find((ticket) => ticket.ticketId === ticketId) ?? null;
  const writes = new TicketWrites(typedPackageClient<BacklogContract>(backlog.client), lookup);
  const [first, second] = [...backlog.tickets.values()].map((ticket) => ticket.ticketId) as [string, string];
  const ticketWrites = () => backlog.requests().filter((call) => call.operation.startsWith("backlog.ticket."));
  return { backlog, writes, first, second, ticketWrites, relist: () => { listing = backlog.snapshot(); } };
}

describe("writesFor", () => {
  // Verifies: TEAM.SYS.BACKLOG-R05 — one job writes update, then assign, then move
  it("orders update (status and priority), then assign, then move", () => {
    expect(writesFor({ epicId: BETA, assignee: null, priority: "low", status: "done" })).toEqual([
      { kind: "update", changes: { status: "done", priority: "low" } },
      { kind: "assign", changes: { assignee: null } },
      { kind: "move", changes: { epicId: BETA } },
    ]);
  });
});

describe("TicketWrites", () => {
  // Verifies: TEAM.SYS.BACKLOG-R05 — writes to one Ticket run in order, versions chained
  it("queues one Ticket's writes in order, each on the version the previous one returned", async () => {
    const { backlog, writes, first, ticketWrites } = setup();
    const start = backlog.tickets.get(first)!.version;
    const release = backlog.hold();
    const one = writes.enqueue(first, writesFor({ status: "in_progress" }));
    const two = writes.enqueue(first, writesFor({ priority: "low" }));
    await flush();
    expect(writes.pending(first)).toBe(true);
    // The second job waits for the first.
    expect(ticketWrites()).toHaveLength(1);
    release();
    const [a, b] = await Promise.all([one, two]);
    expect(a.outcome).toBe("applied");
    expect(b.outcome).toBe("applied");
    expect(ticketWrites().map((call) => call.payload)).toEqual([
      { ticketId: first, baseVersion: start, status: "in_progress" },
      { ticketId: first, baseVersion: a.version, priority: "low" },
    ]);
    expect(b.version).toBe(backlog.tickets.get(first)!.version);
    expect(backlog.tickets.get(first)).toMatchObject({ status: "in_progress", priority: "low" });
    expect(writes.pending(first)).toBe(false);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — writes to different Tickets run in parallel
  it("runs two Tickets' writes in parallel", async () => {
    const { backlog, writes, first, second, ticketWrites } = setup();
    const release = backlog.hold();
    const one = writes.enqueue(first, writesFor({ status: "done" }));
    const two = writes.enqueue(second, writesFor({ status: "done" }));
    await flush();
    // Both requests are out before either is answered.
    expect(ticketWrites().map((call) => (call.payload as { ticketId: string }).ticketId)).toEqual([first, second]);
    release();
    expect((await one).outcome).toBe("applied");
    expect((await two).outcome).toBe("applied");
  });

  // Verifies: TEAM.SYS.BACKLOG-R04 — a stale write about other fields is sent again once
  it("retries an unrelated stale change once on the current version and applies it", async () => {
    const { backlog, writes, first, ticketWrites } = setup();
    const listed = backlog.tickets.get(first)!.version;
    backlog.remoteChange(first, { title: "Renamed elsewhere", priority: "low" });
    const remote = backlog.tickets.get(first)!.version;
    const result = await writes.enqueue(first, writesFor({ status: "done" }));
    expect(result.outcome).toBe("applied");
    expect(ticketWrites().map((call) => call.payload)).toEqual([
      { ticketId: first, baseVersion: listed, status: "done" },
      { ticketId: first, baseVersion: remote, status: "done" },
    ]);
    expect(backlog.tickets.get(first)).toMatchObject({ title: "Renamed elsewhere", priority: "low", status: "done" });
  });

  // Verifies: TEAM.SYS.BACKLOG-R04 — a stale write to the same field is refused, nothing written
  it("refuses a stale change to the same field, writing nothing", async () => {
    const { backlog, writes, first, ticketWrites } = setup();
    backlog.remoteChange(first, { status: "cancelled" });
    const remote = backlog.tickets.get(first)!.version;
    const result = await writes.enqueue(first, writesFor({ status: "done" }));
    expect(result).toMatchObject({ outcome: "refused", version: null, steps: [], undo: null });
    expect(result.failure).toMatchObject({ field: "status", stale: true, current: { status: "cancelled", version: remote } });
    expect(ticketWrites()).toHaveLength(1);
    expect(backlog.tickets.get(first)).toMatchObject({ status: "cancelled", version: remote });
  });

  // Verifies: TEAM.SYS.BACKLOG-R04 — only one retry
  it("refuses when the retry is also stale", async () => {
    const { backlog, writes, first, ticketWrites } = setup();
    backlog.remoteChange(first, { title: "Once" });
    backlog.beforeNext("backlog.ticket.update", () => undefined);
    backlog.beforeNext("backlog.ticket.update", () => backlog.remoteChange(first, { title: "Twice" }));
    const result = await writes.enqueue(first, writesFor({ priority: "medium" }));
    expect(result.outcome).toBe("refused");
    expect(result.failure).toMatchObject({ field: "priority", stale: true });
    expect(ticketWrites()).toHaveLength(2);
    expect(backlog.tickets.get(first)).toMatchObject({ title: "Twice", priority: "high" });
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a multi-write job that fails part way stands as partial
  it("runs status and assignee as update then assign; a failed assign is partial and Undo reverts only the update", async () => {
    const { backlog, writes, first, ticketWrites } = setup();
    const start = backlog.tickets.get(first)!.version;
    backlog.refuseNext("backlog.ticket.assign", "backlog.assignee_invalid");
    const result = await writes.enqueue(first, writesFor({ status: "in_progress", assignee: BOB }));
    expect(ticketWrites().map((call) => call.operation)).toEqual(["backlog.ticket.update", "backlog.ticket.assign"]);
    const afterUpdate = backlog.tickets.get(first)!.version;
    expect(ticketWrites()[1]!.payload).toEqual({ ticketId: first, baseVersion: afterUpdate, assignee: BOB });
    expect(result).toMatchObject({ outcome: "partial", version: afterUpdate });
    expect(result.failure).toMatchObject({ field: "assignee", stale: false });
    expect(backlog.tickets.get(first)).toMatchObject({ status: "in_progress", assignee: null });
    expect(result.steps.map((step) => step.baseVersion)).toEqual([start]);
    expect(result.undo).toEqual({ ticketId: first, version: afterUpdate, writes: [{ kind: "update", changes: { status: "ready" } }] });

    const undone = await writes.undo(result.undo!);
    expect(undone.outcome).toBe("applied");
    expect(ticketWrites().at(-1)!.payload).toEqual({ ticketId: first, baseVersion: afterUpdate, status: "ready" });
    expect(backlog.tickets.get(first)).toMatchObject({ status: "ready", assignee: null });
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — Undo sends the inverse writes in reverse order
  it("Undo sends the inverse writes in reverse order from the version the job produced", async () => {
    const { backlog, writes, first, ticketWrites } = setup();
    const result = await writes.enqueue(first, writesFor({ status: "done", epicId: BETA }));
    expect(result.outcome).toBe("applied");
    expect(result.undo?.version).toBe(backlog.tickets.get(first)!.version);
    const undone = await writes.undo(result.undo!);
    expect(undone).toMatchObject({ outcome: "applied", undo: null });
    expect(ticketWrites().slice(2).map((call) => [call.operation, call.payload])).toEqual([
      ["backlog.ticket.move", { ticketId: first, baseVersion: result.version, epicId: ALPHA }],
      ["backlog.ticket.update", { ticketId: first, baseVersion: undone.steps[0]!.version, status: "ready" }],
    ]);
    expect(backlog.tickets.get(first)).toMatchObject({ status: "ready", epicId: ALPHA });
  });

  // Verifies: TEAM.SYS.BACKLOG-R04 — Undo never retries and is refused once the Ticket changed
  it("refuses Undo once the Ticket changed, even in an unrelated field", async () => {
    const { backlog, writes, first, ticketWrites } = setup();
    const result = await writes.enqueue(first, writesFor({ priority: "low" }));
    backlog.remoteChange(first, { title: "Someone else" });
    const changed = backlog.tickets.get(first)!.version;
    const undone = await writes.undo(result.undo!);
    expect(undone).toMatchObject({ outcome: "refused", version: null, undo: null });
    expect(undone.failure).toMatchObject({ stale: true });
    expect(ticketWrites()).toHaveLength(2);
    expect(backlog.tickets.get(first)).toMatchObject({ priority: "low", version: changed });
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — immediate saves chain from the newest version
  it("starts a later job from the newest version it learned, not an older listing", async () => {
    const { backlog, writes, first, ticketWrites, relist } = setup();
    const one = await writes.enqueue(first, writesFor({ status: "done" }));
    // The listing still shows the version before the first job.
    await writes.enqueue(first, writesFor({ priority: "low" }));
    expect((ticketWrites()[1]!.payload as { baseVersion: string }).baseVersion).toBe(one.version);
    relist();
    await writes.enqueue(first, writesFor({ priority: "medium" }));
    expect(ticketWrites()).toHaveLength(3);
    expect(backlog.tickets.get(first)!.priority).toBe("medium");
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a save for an unknown Ticket writes nothing
  it("refuses a Ticket it cannot find, sending nothing", async () => {
    const { writes, ticketWrites } = setup();
    const result = await writes.enqueue(recordId(99), writesFor({ status: "done" }));
    expect(result).toMatchObject({ outcome: "refused", failure: { field: "status", stale: false } });
    expect(ticketWrites()).toEqual([]);
  });
});
