/**
 * Immediate Ticket field writes: Status, Priority, Assignee and Epic save at once, without the
 * edit's Save (TEAM.SYS.BACKLOG-R05).
 *
 * Writes to one Ticket run in order, each based on the version the previous one returned. Writes to
 * different Tickets run in parallel. A write refused as stale is sent again once, on the current
 * version, when the other change touched none of the fields this write changes; otherwise the job
 * stops and names the field (ADR 0039: fields converge separately). Each job that writes anything
 * leaves an Undo record. This module holds no DOM and no view state.
 */
import { isPackageRequestError } from "@cloudless/package-ui-sdk";
import type { TypedPackageClient } from "@cloudless/package-ui-sdk";
import type { BacklogContract, Priority, Status } from "./contract.generated";

/** The Ticket fields that save at once. */
export type FieldValues = Readonly<{ status: Status; priority: Priority; assignee: string | null; epicId: string }>;
export type WriteField = keyof FieldValues;
export type FieldChanges = Readonly<Partial<FieldValues>>;

/** A Ticket as a write is based on it: the immediate fields and the version. */
export type TicketBase = Readonly<FieldValues & { version: string }>;

/** One request: `ticket.update` (status, priority), `ticket.assign` or `ticket.move`. */
export type Write =
  | Readonly<{ kind: "update"; changes: Readonly<{ status?: Status; priority?: Priority }> }>
  | Readonly<{ kind: "assign"; changes: Readonly<{ assignee: string | null }> }>
  | Readonly<{ kind: "move"; changes: Readonly<{ epicId: string }> }>;

/** A write the Backend accepted: the version it was based on and the version it produced. */
export type WriteStep = Readonly<{ write: Write; baseVersion: string; version: string; before: FieldChanges }>;

/** Why a job stopped before its last write. */
export type WriteFailure = Readonly<{
  /** The field the refusal is about: one someone else changed, or the first field of the failed write. */
  field: WriteField;
  /** Whether the refusal was `backlog.stale_version`. */
  stale: boolean;
  error: unknown;
  /** The current Ticket from a stale refusal. */
  current: TicketBase | null;
}>;

/** The inverse writes of a job, in the order to send them, and the version the job produced. */
export type UndoRecord = Readonly<{ ticketId: string; version: string; writes: readonly Write[] }>;

export type WriteResult = Readonly<{
  /** `applied`: every write; `partial`: some, then a failure; `refused`: none. */
  outcome: "applied" | "partial" | "refused";
  /** The version after the last accepted write, or `null` when nothing was written. */
  version: string | null;
  steps: readonly WriteStep[];
  failure: WriteFailure | null;
  /** How to revert what was written, or `null` when nothing was (or for an Undo). */
  undo: UndoRecord | null;
}>;

const NOT_FOUND = { code: "backlog.not_found" } as const;

/** The writes that make `changes`, in send order: update (status, priority), then assign, then move. */
export function writesFor(changes: FieldChanges): Write[] {
  const writes: Write[] = [];
  const update: { status?: Status; priority?: Priority } = {};
  if (changes.status !== undefined) update.status = changes.status;
  if (changes.priority !== undefined) update.priority = changes.priority;
  if (Object.keys(update).length > 0) writes.push({ kind: "update", changes: update });
  if (changes.assignee !== undefined) writes.push({ kind: "assign", changes: { assignee: changes.assignee } });
  if (changes.epicId !== undefined) writes.push({ kind: "move", changes: { epicId: changes.epicId } });
  return writes;
}

function fieldsOf(write: Write): WriteField[] {
  return Object.keys(write.changes) as WriteField[];
}

function pick(base: TicketBase, fields: readonly WriteField[]): FieldChanges {
  return Object.fromEntries(fields.map((field) => [field, base[field]])) as FieldChanges;
}

/** The write that restores `step`'s fields to what they were before it. */
function inverse(step: WriteStep): Write {
  return { kind: step.write.kind, changes: step.before } as Write;
}

/** The current Ticket a `backlog.stale_version` refusal carries, or `null` for any other failure. */
function staleCurrent(error: unknown): TicketBase | null {
  if (!isPackageRequestError(error) || error.packageError?.code !== "backlog.stale_version") return null;
  const ticket = (error.packageError.details as { ticket?: unknown } | undefined)?.ticket as Partial<TicketBase> | undefined;
  if (ticket?.version === undefined || ticket.status === undefined || ticket.priority === undefined
    || ticket.epicId === undefined || ticket.assignee === undefined) return null;
  return { status: ticket.status, priority: ticket.priority, assignee: ticket.assignee, epicId: ticket.epicId, version: ticket.version };
}

/** The per-Ticket write queue. */
export class TicketWrites {
  /** The last job of each Ticket with work queued; the next job starts after it. */
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly queued = new Map<string, number>();
  /** What each Ticket's last job learned: the version it produced, or the current Ticket from a refusal. */
  private readonly known = new Map<string, TicketBase>();

  /**
   * @param lookup the Ticket as the UI lists it now, read when a job starts
   * @param changed called when a Ticket's pending state changes
   */
  constructor(
    private readonly client: TypedPackageClient<BacklogContract>,
    private readonly lookup: (ticketId: string) => TicketBase | null,
    private readonly changed: () => void = () => undefined,
  ) {}

  /** The newest state of a Ticket that a write learned: what it produced, or what refused it. */
  latest(ticketId: string): TicketBase | null {
    return this.known.get(ticketId) ?? null;
  }

  /** Whether a Ticket has a write queued or in flight. */
  pending(ticketId: string): boolean {
    return (this.queued.get(ticketId) ?? 0) > 0;
  }

  /**
   * Queues `writes` for one Ticket. They start after the Ticket's earlier jobs, on the newest
   * version known, and retry once when a stale refusal is about other fields.
   */
  enqueue(ticketId: string, writes: readonly Write[]): Promise<WriteResult> {
    return this.schedule(ticketId, () => {
      const base = this.baseOf(ticketId);
      if (base === null) return Promise.resolve(this.notFound(writes));
      return this.run(ticketId, base, writes, "change");
    });
  }

  /**
   * Sends an Undo record's inverse writes, based on the version its job produced. Never retries:
   * when the Ticket changed since, the Backend refuses and nothing is written.
   */
  undo(record: UndoRecord): Promise<WriteResult> {
    return this.schedule(record.ticketId, () => {
      const base = this.baseOf(record.ticketId);
      if (base === null) return Promise.resolve(this.notFound(record.writes));
      return this.run(record.ticketId, { ...base, version: record.version }, record.writes, "undo");
    });
  }

  /**
   * Runs other work on a Ticket in its queue, such as a title and body Save, so it starts after the
   * Ticket's queued writes and the next write waits for it.
   */
  serialize<T>(ticketId: string, task: () => Promise<T>): Promise<T> {
    return this.schedule(ticketId, task);
  }

  private notFound(writes: readonly Write[]): WriteResult {
    const field = writes[0] === undefined ? "status" : fieldsOf(writes[0])[0] ?? "status";
    return { outcome: "refused", version: null, steps: [], failure: { field, stale: false, error: NOT_FOUND, current: null }, undo: null };
  }

  /** The newer of the listed Ticket and what the last job learned. */
  private baseOf(ticketId: string): TicketBase | null {
    const listed = this.lookup(ticketId);
    const known = this.known.get(ticketId);
    if (known === undefined) return listed;
    if (listed === null) return known;
    return known.version > listed.version ? known : listed;
  }

  private schedule<T>(ticketId: string, run: () => Promise<T>): Promise<T> {
    this.queued.set(ticketId, (this.queued.get(ticketId) ?? 0) + 1);
    this.changed();
    const job = (this.tails.get(ticketId) ?? Promise.resolve()).then(async () => {
      try {
        return await run();
      } finally {
        const left = (this.queued.get(ticketId) ?? 1) - 1;
        if (left > 0) this.queued.set(ticketId, left);
        else {
          this.queued.delete(ticketId);
          this.tails.delete(ticketId);
        }
        this.changed();
      }
    });
    this.tails.set(ticketId, job.catch(() => undefined));
    return job;
  }

  /** Sends `writes` in order. A change retries once when unrelated and leaves an Undo record; an Undo does neither. */
  private async run(ticketId: string, base: TicketBase, writes: readonly Write[], mode: "change" | "undo"): Promise<WriteResult> {
    const retry = mode === "change";
    const steps: WriteStep[] = [];
    let current = base;
    const finish = (failure: WriteFailure | null): WriteResult => {
      const last = steps.at(-1);
      const version = last?.version ?? null;
      const undo = retry && last !== undefined ? { ticketId, version: last.version, writes: steps.map(inverse).reverse() } : null;
      const outcome = failure === null ? "applied" : steps.length > 0 ? "partial" : "refused";
      return { outcome, version, steps, failure, undo };
    };
    for (const write of writes) {
      const fields = fieldsOf(write);
      let attempt = current;
      let retried = false;
      for (;;) {
        try {
          const { version } = await this.send(ticketId, write, attempt.version);
          steps.push({ write, baseVersion: attempt.version, version, before: pick(attempt, fields) });
          current = { ...attempt, ...write.changes, version };
          this.known.set(ticketId, current);
          break;
        } catch (error) {
          const latest = staleCurrent(error);
          if (latest !== null) this.known.set(ticketId, latest);
          const differing = latest === null ? undefined : fields.find((field) => latest[field] !== attempt[field]);
          if (latest !== null && retry && !retried && differing === undefined) {
            retried = true;
            attempt = latest;
            continue;
          }
          return finish({ field: differing ?? fields[0] ?? "status", stale: latest !== null, error, current: latest });
        }
      }
    }
    return finish(null);
  }

  private send(ticketId: string, write: Write, baseVersion: string): Promise<{ version: string }> {
    switch (write.kind) {
      case "update":
        return this.client.request("backlog.ticket.update", { ticketId, baseVersion, ...write.changes });
      case "assign":
        return this.client.request("backlog.ticket.assign", { ticketId, baseVersion, assignee: write.changes.assignee });
      case "move":
        return this.client.request("backlog.ticket.move", { ticketId, baseVersion, epicId: write.changes.epicId });
    }
  }
}
