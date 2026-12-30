// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";
import { backlogMounts, scrolledTickets, settle } from "./test-support/mount-backlog";

const ALPHA = recordId(1);
const BETA = recordId(2);
const CLOSED = recordId(3);
const SAME = recordId(4);

function seed() {
  return {
    epics: [
      { epicId: BETA, title: "beta", archived: false, createdOrder: order(2) },
      { epicId: SAME, title: "ALPHA", archived: false, createdOrder: order(4) },
      { epicId: CLOSED, title: "Closed", archived: true, createdOrder: order(3) },
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
    ],
    tickets: [
      { epicId: ALPHA, title: "Low ready", priority: "low" as const, status: "ready" as const },
      { epicId: ALPHA, title: "High done", priority: "high" as const, status: "done" as const },
      { epicId: ALPHA, title: "High ready", priority: "high" as const, status: "ready" as const },
      { epicId: ALPHA, title: "Old high", priority: "high" as const, status: "not_ready" as const, archived: true },
      { epicId: ALPHA, title: "Medium in progress", priority: "medium" as const, status: "in_progress" as const },
      { epicId: BETA, title: "Beta medium", priority: "medium" as const, status: "not_ready" as const },
      { epicId: CLOSED, title: "Closed ticket", priority: "high" as const, status: "ready" as const },
    ],
  };
}

const { mounted } = backlogMounts({ view: "list" });

afterEach(() => {
  vi.restoreAllMocks();
});

function ticketOf(backlog: FakeBacklog, title: string) {
  return [...backlog.tickets.values()].find((ticket) => ticket.title === title)!;
}

/** Types at the caret one key at a time, then delivers a remote snapshot, checking focus throughout. */
async function typeThroughRemoteChange(root: ShadowRoot, backlog: FakeBacklog, input: HTMLInputElement, expected: string) {
  input.setSelectionRange(1, 1);
  const ticket = ticketOf(backlog, "Low ready");
  for (const [index, key] of [..."xyz"].entries()) {
    const at = input.selectionStart!;
    input.value = input.value.slice(0, at) + key + input.value.slice(at);
    input.setSelectionRange(at + 1, at + 1);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    if (index === 1) {
      backlog.remoteChange(ticket.ticketId, { status: "done" });
      await backlog.publish();
      await settle();
    }
    expect(root.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([at + 1, at + 1]);
  }
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe(expected);
}

describe("List view", () => {
  // Verifies: TEAM.SYS.BACKLOG-R08 — the List groups the filtered Tickets by Epic
  it("groups Tickets by Epic alphabetically, each by priority, status and creation", async () => {
    const { groups, choose } = await mounted(createFakeBacklog(seed()));
    expect(groups()).toEqual([
      ["Alpha", ["High ready", "Medium in progress", "Low ready"]],
      ["beta", ["Beta medium"]],
    ]);
    choose("Status filter", "All statuses");
    expect(groups()).toEqual([
      ["Alpha", ["High ready", "High done", "Medium in progress", "Low ready"]],
      ["beta", ["Beta medium"]],
    ]);
  });

  it("shows each Ticket's reference, status icon, title and priority", async () => {
    const { row, backlog, select, q } = await mounted(createFakeBacklog(seed()));
    const ticket = ticketOf(backlog, "Medium in progress");
    const summary = backlog.snapshot().tickets.find((item) => item.ticketId === ticket.ticketId)!;
    const shown = row("Medium in progress")!;
    expect(shown.querySelector(".ticket-ref")!.textContent).toBe(`#${summary.ref}`);
    const icon = shown.querySelector(".status-icon")!;
    expect(icon.getAttribute("aria-label")).toBe("In progress");
    expect(icon.classList.contains("status-in-progress")).toBe(true);
    expect(shown.querySelector(".ticket-meta")!.textContent).toBe("Medium");
    await select("Medium in progress");
    expect(q(".ticket-detail-ref").textContent).toBe(`#${summary.ref}`);
    expect(q(".ticket-detail-title").textContent).toBe("Medium in progress");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — archived Tickets and Epics only with Show archived
  it("lists archived Tickets, and Tickets of archived Epics, only with Show archived", async () => {
    const { labelled, groups, choose } = await mounted(createFakeBacklog(seed()));
    choose("Status filter", "All statuses");
    expect(groups().map(([title]) => title)).toEqual(["Alpha", "beta"]);
    labelled("Show archived").click();
    expect(labelled("Hide archived").getAttribute("aria-pressed")).toBe("true");
    expect(groups()).toEqual([
      ["Alpha", ["Old high (archived)", "High ready", "High done", "Medium in progress", "Low ready"]],
      ["beta", ["Beta medium"]],
      ["Closed (archived)", ["Closed ticket"]],
    ]);
    labelled("Hide archived").click();
    expect(groups().map(([title]) => title)).toEqual(["Alpha", "beta"]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — selection is patched in place, keeping rows and scroll
  it("selecting a Ticket keeps the list, its scroll position and its rows in place", async () => {
    const { all, q, select } = await mounted(createFakeBacklog(seed()));
    const list = q(".ticket-list");
    list.scrollTop = 120;
    const rows = all(".ticket-row");
    await select("Low ready");
    await select("High ready");
    expect(all(".ticket-row")).toEqual(rows);
    expect(list.scrollTop).toBe(120);
    expect(all('.ticket-title[aria-current="true"]')).toHaveLength(1);
    expect(q('.ticket-title[aria-current="true"] .ticket-title-text').textContent).toBe("High ready");
    expect(q(".ticket-detail-title").textContent).toBe("High ready");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the List scrolls to a Ticket chosen in another view, and only then
  it("scrolls to the row of a Ticket chosen on the Board, but not on a return or a choice in the List", async () => {
    const view = await mounted(createFakeBacklog(seed()));
    const show = async (label: string) => {
      view.all<HTMLButtonElement>(".backlog-view-button").find((button) => button.textContent === label)!.click();
      await settle();
    };
    const scrolled = scrolledTickets();
    await view.select("High ready");
    expect(scrolled()).toEqual([]);
    await show("Board");
    scrolled();
    await show("List");
    expect(scrolled()).toEqual([]);
    await show("Board");
    await view.select("Low ready");
    const switcher = view.all<HTMLButtonElement>(".backlog-view-button").find((button) => button.textContent === "List")!;
    switcher.focus();
    await show("List");
    const low = ticketOf(view.backlog, "Low ready").ticketId;
    expect(scrolled()).toEqual([low]);
    expect(view.root.activeElement).toBe(switcher);
    // A later snapshot rebuilds the rows without scrolling again.
    view.backlog.remoteChange(low, { title: "Low ready, renamed" });
    await view.backlog.publish();
    await settle();
    expect(scrolled()).toEqual([]);
    // The Status filter hides a done Ticket: the filter stays, and there is no row to scroll to.
    await show("Board");
    await view.select("High done");
    scrolled();
    await show("List");
    expect(view.current()).toBeNull();
    expect(view.labelled("Status filter").textContent).toBe("Not done");
    expect(scrolled()).toEqual([]);
  });

  it("keeps the scroll position and focus when a remote change rebuilds the list", async () => {
    const { root, q, backlog, row } = await mounted(createFakeBacklog(seed()));
    const list = q(".ticket-list");
    list.scrollTop = 80;
    row("Beta medium")!.querySelector<HTMLButtonElement>(".ticket-title")!.focus();
    backlog.remoteChange(ticketOf(backlog, "Low ready").ticketId, { title: "Low ready, renamed" });
    await backlog.publish();
    await settle();
    expect(row("Low ready, renamed")).not.toBeNull();
    expect(list.scrollTop).toBe(80);
    expect(root.activeElement).toBe(row("Beta medium")!.querySelector(".ticket-title"));
  });

  it("creates a Ticket in the chosen Epic and selects it", async () => {
    const { q, labelled, backlog, chooseEpic, current } = await mounted(createFakeBacklog(seed()));
    chooseEpic("beta");
    labelled("New Ticket").click();
    expect(q<HTMLElement>(".ticket-create-epic").hidden).toBe(true);
    const input = labelled<HTMLInputElement>("New Ticket title in beta");
    input.value = "First step";
    q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.ticket.create", payload: { epicId: BETA, title: "First step" } });
    expect(q(".ticket-create")).toBeNull();
    expect(current()).toContain("First step");
    expect(q(".ticket-detail-title").textContent).toBe("First step");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — New Ticket opens empty after a Ticket was created
  it("opens New Ticket empty after a create, so Enter creates no second Ticket", async () => {
    const { q, labelled, backlog, chooseEpic } = await mounted(createFakeBacklog(seed()));
    chooseEpic("beta");
    labelled("New Ticket").click();
    labelled<HTMLInputElement>("New Ticket title in beta").value = "Only once";
    q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    labelled("New Ticket").click();
    expect(labelled<HTMLInputElement>("New Ticket title in beta").value).toBe("");
    q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(backlog.requests().filter((request) => request.operation === "backlog.ticket.create")).toHaveLength(1);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — New Ticket under All Epics asks for the Epic
  it("asks for an Epic when New Ticket is used under All Epics", async () => {
    const { root, q, labelled, backlog, choose, options, groups } = await mounted(createFakeBacklog(seed()));
    labelled("New Ticket").click();
    const epic = labelled("Epic for the new Ticket");
    expect(root.activeElement).toBe(epic);
    expect(epic.textContent).toBe("Choose an Epic…");
    epic.click();
    // Only Epics that take new Tickets.
    expect(options("Epic for the new Ticket").map((option) => option.textContent)).toEqual(["Alpha", "ALPHA", "beta"]);
    epic.click();
    labelled<HTMLInputElement>("New Ticket title").value = "Somewhere";
    q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(backlog.requests()).toEqual([]);
    expect(epic.getAttribute("aria-invalid")).toBe("true");
    expect(root.activeElement).toBe(epic);
    choose("Epic for the new Ticket", "ALPHA");
    expect(root.activeElement).toBe(labelled("New Ticket title"));
    q<HTMLFormElement>(".ticket-create").requestSubmit();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.ticket.create", payload: { epicId: SAME, title: "Somewhere" } });
    expect(groups().map(([title]) => title)).toEqual(["Alpha", "ALPHA", "beta"]);
  });

  it("offers no New Ticket for an archived Epic", async () => {
    const { labelled, chooseEpic } = await mounted(createFakeBacklog(seed()));
    labelled("Show archived").click();
    chooseEpic("Closed (archived)");
    expect(labelled("New Ticket").hidden).toBe(true);
    chooseEpic("beta");
    expect(labelled("New Ticket").hidden).toBe(false);
  });

  // Verifies: TEAM.SYS.BACKLOG-R02 — in the List, Archive and Restore are in the Ticket pane only, with the current baseVersion
  it("archives and restores a Ticket from its pane, and its row offers no actions menu", async () => {
    const { q, all, labelled, backlog, listed, select } = await mounted(createFakeBacklog(seed()));
    expect(all(".ticket-row button:not(.ticket-title)")).toEqual([]);
    expect(q('[aria-label^="Actions for"]')).toBeNull();
    const ticket = ticketOf(backlog, "Low ready");
    const first = ticket.version;
    await select("Low ready");
    labelled("Archive Ticket").click();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({
      operation: "backlog.ticket.archive", payload: { ticketId: ticket.ticketId, baseVersion: first },
    });
    expect(listed()).not.toContain("Low ready");
    const second = ticket.version;
    labelled("Show archived").click();
    labelled("Restore Ticket").click();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({
      operation: "backlog.ticket.restore", payload: { ticketId: ticket.ticketId, baseVersion: second },
    });
  });

  it("keeps focus, text and caret in New Ticket through a remote change", async () => {
    const { root, labelled, backlog, chooseEpic } = await mounted(createFakeBacklog(seed()));
    chooseEpic("beta");
    labelled("New Ticket").click();
    const input = labelled<HTMLInputElement>("New Ticket title in beta");
    expect(root.activeElement).toBe(input);
    input.value = "ab";
    await typeThroughRemoteChange(root, backlog, input, "axyzb");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the list Panel's width and collapse survive a remount
  it("restores the list Panel's width and collapse after a remount", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    const handle = first.q('.cloudless-panel-handle[data-panel-id="list"]');
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    first.panel("list").querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    await first.unmount();
    expect(backlog.remembered?.layout).toEqual({ list: { width: 308, collapsed: true } });

    const again = await mounted(backlog);
    expect(again.panel("list").dataset.collapsed).toBe("true");
    expect(again.panel("list").style.getPropertyValue("--cloudless-panel-width")).toBe("308px");
    // A click anywhere on the collapsed strip expands the Panel.
    again.panel("list").querySelector<HTMLButtonElement>(".cloudless-panel-strip")!.click();
    expect(again.panel("list").dataset.collapsed).toBe("false");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — each view's Panel layout is remembered in one map
  it("keeps the remembered layout of other views' Panels when the list Panel changes", async () => {
    const backlog = createFakeBacklog(seed());
    await backlog.client.request("backlog.draft.put", { state: {
      view: "list", lanes: "none", filters: { epicId: null, priority: null, assignee: null, status: "not_done", text: "" },
      showArchived: false, layout: { "board-ticket": { width: 420, collapsed: false } }, drafts: {},
    } });
    const view = await mounted(backlog);
    view.panel("list").querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    await view.unmount();
    expect(backlog.remembered?.layout).toEqual({ "board-ticket": { width: 420, collapsed: false }, list: { width: 340, collapsed: true } });
  });
});
