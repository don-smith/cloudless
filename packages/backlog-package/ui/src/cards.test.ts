// @vitest-environment happy-dom

import { typedPackageClient } from "@cloudless/package-ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CardList } from "./cards";
import type { BacklogContract, Priority, Status, TicketSummary } from "./contract.generated";
import { BacklogController } from "./controller";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import { settle } from "./test-support/mount-backlog";

const EPIC = recordId(1);
const ALICE = "a".repeat(64);

function summary(n: number, changes: Partial<TicketSummary> = {}): TicketSummary {
  return {
    ticketId: recordId(1000 + n), ref: (1000 + n).toString(16), epicId: EPIC, title: `Ticket ${n}`,
    status: "ready", priority: "medium", assignee: null, archived: false,
    version: order(1000 + n), createdOrder: order(1000 + n), ...changes,
  };
}

function setup(controller = new BacklogController(typedPackageClient<BacklogContract>(createFakeBacklog().client), () => undefined)) {
  const host = document.createElement("div");
  document.body.append(host);
  const list = new CardList(controller, "Ready");
  host.append(list.element);
  const cards = () => [...list.element.querySelectorAll<HTMLElement>(".backlog-card")];
  const titles = () => cards().map((card) => card.querySelector(".card-title")!.textContent);
  return { controller, host, list, cards, titles };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("Ticket cards", () => {
  // Verifies: TEAM.SYS.BACKLOG-R08 — a card shows the ref, title, priority, assignee and status icon
  it("shows the ref, status icon, title, priority and assignee, and is a focusable control that selects", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog();
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.applyNames({ available: true, cursor: "1", principals: [
      { principalId: ALICE, identity: "1".repeat(64), kind: "person", name: "Alice", fingerprint: "111111111111" },
    ] });
    const { list, cards } = setup(controller);
    const statuses: Status[] = ["not_ready", "in_progress", "done"];
    list.patch([
      summary(1, { status: statuses[0], priority: "high", assignee: ALICE, title: "Assigned" }),
      summary(2, { status: statuses[1], priority: "medium", title: "Nobody" }),
      summary(3, { status: statuses[2], priority: "low", archived: true, title: "Old" }),
    ]);
    const [first, second, third] = cards();
    expect(first!.dataset.ticketId).toBe(recordId(1001));
    expect(first!.tabIndex).toBe(0);
    expect(first!.getAttribute("role")).toBe("button");
    expect(first!.querySelector(".card-ref")!.textContent).toBe("#3e9");
    expect(first!.querySelector(".card-title")!.textContent).toBe("Assigned");
    expect(first!.querySelector(".card-priority")!.textContent).toBe("High");
    expect(first!.querySelector(".card-assignee")!.textContent).toBe("Alice");
    const icon = first!.querySelector(".status-icon")!;
    expect(icon.classList.contains("status-not-ready")).toBe(true);
    expect(icon.getAttribute("aria-label")).toBe("Not ready");
    expect(second!.querySelector(".card-assignee")!.textContent).toBe("Unassigned");
    expect(second!.querySelector(".status-icon")!.getAttribute("aria-label")).toBe("In progress");
    expect(third!.querySelector(".card-title")!.textContent).toBe("Old (archived)");
    expect(third!.classList.contains("is-archived")).toBe(true);

    second!.click();
    expect(controller.state.selectedTicketId).toBe(recordId(1002));
    third!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(controller.state.selectedTicketId).toBe(recordId(1003));
    list.patch([summary(1, { priority: "high" }), summary(2), summary(3, { priority: "low" })]);
    expect(cards().filter((card) => card.getAttribute("aria-current") === "true").map((card) => card.dataset.ticketId))
      .toEqual([recordId(1003)]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — checklist counts show only when the Ticket has task items
  it("shows checklist counts only when the summary has them", () => {
    const { list, cards } = setup();
    list.patch([summary(1, { priority: "high", checklist: { done: 2, total: 5 } }), summary(2),
      summary(3, { priority: "low", checklist: { done: 3, total: 3 } })]);
    const [some, none, all] = cards();
    expect(some!.querySelector(".card-checklist")!.textContent).toBe("2/5");
    expect(some!.querySelector(".card-checklist")!.getAttribute("aria-label")).toBe("2 of 5 checklist items done");
    expect(none!.querySelector(".card-checklist")).toBeNull();
    expect(all!.querySelector(".card-checklist")!.classList.contains("is-complete")).toBe(true);
    // A Ticket whose task items were removed loses its counts.
    list.patch([summary(1, { priority: "high" }), summary(2), summary(3, { priority: "low", checklist: { done: 3, total: 3 } })]);
    expect(cards()[0]!.querySelector(".card-checklist")).toBeNull();
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — cards are ordered by priority, then by Ticket Version, newest first
  it("orders cards by priority, then by Ticket Version, newest first", () => {
    const { list, titles } = setup();
    const tickets = [
      summary(1, { priority: "low", title: "low old" }),
      summary(2, { priority: "high", title: "high old" }),
      summary(3, { priority: "medium", title: "medium" }),
      summary(4, { priority: "high", title: "high new" }),
      summary(5, { priority: "low", title: "low new" }),
    ];
    list.patch(tickets);
    expect(titles()).toEqual(["high new", "high old", "medium", "low new", "low old"]);
    // A change gives "high old" the newest version: it moves ahead of "high new".
    list.patch(tickets.map((ticket) => ticket.title === "high old" ? { ...ticket, version: order(9999) } : ticket));
    expect(titles()).toEqual(["high old", "high new", "medium", "low new", "low old"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a card shows its Ticket's immediate save in flight
  it("marks a card pending while its Ticket has a save in flight", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog({
      epics: [{ epicId: EPIC, title: "Epic", archived: false, createdOrder: order(1) }],
      tickets: [{ epicId: EPIC, title: "Moving" }],
    });
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.applySnapshot(backlog.snapshot());
    const { list, cards } = setup(controller);
    const ticketId = [...backlog.tickets.keys()][0]!;
    const release = backlog.hold();
    const saved = controller.setField(ticketId, "status", "done");
    list.patch(controller.state.snapshot.tickets);
    expect(cards()[0]!.classList.contains("is-pending")).toBe(true);
    expect(cards()[0]!.getAttribute("aria-busy")).toBe("true");
    release();
    await settle();
    expect(await saved).toBe(true);
    list.patch(controller.state.snapshot.tickets);
    expect(cards()[0]!.classList.contains("is-pending")).toBe(false);
    expect(cards()[0]!.hasAttribute("aria-busy")).toBe(false);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — rendering is keyed: one changed Ticket patches one card of about 500
  it("with 500 Tickets, a snapshot that changes one Ticket keeps every other card and patches one", () => {
    const { list, cards, host } = setup();
    const priorities: Priority[] = ["high", "medium", "low"];
    const tickets = Array.from({ length: 500 }, (_, n) => summary(n, { priority: priorities[n % 3]! }));
    expect(list.patch(tickets)).toBe(500);
    const before = cards();
    const contents = new Map(before.map((card) => [card.dataset.ticketId, card.firstElementChild]));
    const items = [...list.element.children];

    // A fresh snapshot: every summary is a new object, and one Ticket's title changed.
    const changed = recordId(1000 + 250);
    const next = tickets.map((ticket) => ({ ...ticket, ...(ticket.ticketId === changed ? { title: "Renamed", version: ticket.version } : {}) }));
    expect(list.patch(next)).toBe(1);
    const after = cards();
    expect(after).toHaveLength(500);
    expect(after).toEqual(before);
    for (const [index, card] of after.entries()) {
      expect(card).toBe(before[index]);
      if (card.dataset.ticketId === changed) {
        expect(card.querySelector(".card-title")!.textContent).toBe("Renamed");
        expect(card.firstElementChild).not.toBe(contents.get(card.dataset.ticketId));
      } else {
        expect(card.firstElementChild).toBe(contents.get(card.dataset.ticketId));
      }
    }
    expect([...list.element.children]).toEqual(items);
    expect(host.contains(list.element)).toBe(true);

    // The same snapshot again changes nothing.
    expect(list.patch(next.map((ticket) => ({ ...ticket })))).toBe(0);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — patching cards keeps focus; nothing is rebuilt
  it("removes cards that left and keeps focus on a card that moved within the list", () => {
    const { list, cards, titles } = setup();
    const tickets = [summary(1, { priority: "high" }), summary(2), summary(3, { priority: "low" })];
    list.patch(tickets);
    const low = cards()[2]!;
    low.focus();
    // Ticket 3 becomes high priority and newest: it moves to the top; Ticket 2 leaves.
    list.patch([tickets[0]!, { ...tickets[2]!, priority: "high", version: order(5000) }]);
    expect(titles()).toEqual(["Ticket 3", "Ticket 1"]);
    expect(cards()[0]).toBe(low);
    expect(document.activeElement).toBe(low);
    expect(list.card(recordId(1002))).toBeNull();
    expect(list.size).toBe(2);
  });
});
