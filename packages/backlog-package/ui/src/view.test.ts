// @vitest-environment happy-dom

import { createTestMountContext } from "@teamarness/package-ui-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import backlogCss from "./styles.css?raw";
import viewSource from "./view.ts?raw";
import { mount } from "./index";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";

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

let teardown: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const step of teardown) await step();
  teardown = [];
});

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Mounts the Backlog against the in-memory Backend and delivers its first snapshot. */
async function mounted(backlog: FakeBacklog = createFakeBacklog(seed())) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  const unmount = await mount(createTestMountContext({ client: backlog.client, root, displayName: "Backlog" }));
  teardown.push(async () => { await unmount(); host.remove(); });
  await backlog.publish();
  const q = <E extends Element = HTMLElement>(selector: string) => root.querySelector(selector) as E;
  const labelled = (label: string) => q<HTMLButtonElement>(`[aria-label="${label}"]`);
  const texts = (selector: string) => [...root.querySelectorAll(selector)].map((element) => element.textContent ?? "");
  const epicTitles = () => texts(".epic-title");
  const epicButton = (title: string) => [...root.querySelectorAll<HTMLButtonElement>(".epic-button")]
    .find((button) => button.querySelector(".epic-title")?.textContent?.replace(" (archived)", "") === title) ?? null;
  /** Lists `title`'s Tickets in the Tickets panel and returns their titles, or `null` without that Epic. */
  const ticketsIn = (title: string) => {
    const epic = epicButton(title);
    if (epic === null) return null;
    epic.click();
    const list = q(`[aria-label="Tickets in ${title}"]`);
    return list === null ? null : [...list.querySelectorAll(".ticket-title-text")].map((element) => element.textContent);
  };
  const panel = (id: string) => q(`.teamarness-panel-side[data-panel-id="${id}"]`);
  /** Chooses `label` in the listbox whose button is `name`. */
  const choose = (name: string, label: string) => {
    labelled(name).click();
    const popup = root.getElementById(labelled(name).getAttribute("aria-controls")!)!;
    const option = [...popup.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === label);
    if (!option) throw new Error(`no option ${label} in ${name}`);
    option.click();
  };
  return { root, backlog, q, labelled, texts, epicTitles, epicButton, ticketsIn, panel, choose, unmount };
}

describe("Backlog tree", () => {
  it("matches the Conversations page header: the title, then the status on the right", async () => {
    const { q } = await mounted();
    const header = q(".backlog-page > .teamarness-page-header");
    expect([...header.children].map((child) => child.tagName.toLowerCase() + "." + child.className))
      .toEqual(["h1.teamarness-page-title", "p.availability"]);
    expect(header.lastElementChild?.getAttribute("role")).toBe("status");
    expect(header.lastElementChild?.textContent).toBe("Up to date");
    const rule = /\.backlog-page \.teamarness-page-header\s*\{([^}]*)\}/.exec(backlogCss)?.[1] ?? "";
    expect(rule).toMatch(/justify-content:\s*space-between/);
    expect(rule).toMatch(/border-bottom:\s*1px solid var\(--teamarness-color-border\)/);
  });

  it("orders Epics alphabetically and Tickets by priority, status and creation", async () => {
    const { q, epicTitles, ticketsIn, choose } = await mounted();
    expect(q("h1").textContent).toBe("Backlog");
    expect(q("[role=status]").textContent).toBe("Up to date");
    expect(epicTitles()).toEqual(["Alpha", "ALPHA", "beta"]);
    expect(ticketsIn("Alpha")).toEqual(["High ready", "Medium in progress", "Low ready"]);
    expect(q(".ticket-meta").textContent).toBe("High · Ready");
    choose("Status filter", "All statuses");
    expect(ticketsIn("Alpha")).toEqual(["High ready", "High done", "Medium in progress", "Low ready"]);
    expect(ticketsIn("beta")).toEqual(["Beta medium"]);
  });

  it("shows archived Epics and Tickets behind the eye toggle", async () => {
    const { q, epicTitles, ticketsIn, choose } = await mounted();
    choose("Status filter", "All statuses");
    const toggle = q<HTMLButtonElement>(".archived-toggle");
    expect(toggle.getAttribute("aria-label")).toBe("Show archived");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    toggle.click();
    expect(toggle.getAttribute("aria-label")).toBe("Hide archived");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(epicTitles()).toEqual(["Alpha", "ALPHA", "beta", "Closed (archived)"]);
    expect(ticketsIn("Alpha")).toEqual(["Old high (archived)", "High ready", "High done", "Medium in progress", "Low ready"]);
    // The archived Epic lists, but takes no new Tickets.
    expect(ticketsIn("Closed")).toEqual(["Closed ticket"]);
    expect(q<HTMLButtonElement>('[aria-label="Add Ticket"]').hidden).toBe(true);
    toggle.click();
    expect(epicTitles()).toEqual(["Alpha", "ALPHA", "beta"]);
  });

  it("lists the chosen Epic's Tickets in the Tickets panel, keeping the Ticket shown", async () => {
    const { root, q, epicButton } = await mounted();
    expect(epicButton("Alpha")!.getAttribute("aria-current")).toBe("true");
    expect(q(".tickets-epic").textContent).toBe("Alpha");
    expect(epicButton("Alpha")!.querySelector(".epic-count")!.textContent).toBe("3");
    const choose = (title: string) => [...root.querySelectorAll<HTMLButtonElement>(".ticket-title")]
      .find((button) => button.querySelector(".ticket-title-text")?.textContent === title)!;
    choose("Low ready").click();
    await tick();
    const beta = epicButton("beta")!;
    beta.focus();
    beta.click();
    expect(q(".tickets-epic").textContent).toBe("beta");
    expect(epicButton("beta")!.getAttribute("aria-current")).toBe("true");
    expect(epicButton("Alpha")!.hasAttribute("aria-current")).toBe(false);
    expect([...root.querySelectorAll(".ticket-list .ticket-title-text")].map((e) => e.textContent)).toEqual(["Beta medium"]);
    expect(root.activeElement).toBe(epicButton("beta"));
    expect(q(".ticket-detail-title").textContent).toBe("Low ready");
  });

  it("labels the add-Ticket control \"Add Ticket\" for every Epic, like New Epic", async () => {
    const { root, epicButton } = await mounted();
    for (const title of ["Alpha", "beta"]) {
      epicButton(title)!.click();
      const add = [...root.querySelectorAll<HTMLButtonElement>(".backlog-icon")].filter((control) => control.getAttribute("aria-label")?.startsWith("Add Ticket"));
      expect(add).toHaveLength(1);
      expect(add[0]!.getAttribute("aria-label")).toBe("Add Ticket");
      expect(add[0]!.title).toBe("Add Ticket");
      expect(add[0]!.hidden).toBe(false);
    }
  });

  it("never renders a native select", async () => {
    const { root, q, labelled, backlog } = await mounted();
    expect(document.querySelector("select")).toBeNull();
    expect(root.querySelector("select")).toBeNull();
    q<HTMLButtonElement>(".archived-toggle").click();
    labelled("Actions for High ready").click();
    labelled("Actions for Alpha").click();
    expect(root.querySelector("select")).toBeNull();
    expect(backlog.snapshot().tickets.length).toBeGreaterThan(0);
  });
});

describe("Backlog filters", () => {
  it("combine, keep every Epic visible and clear in one action each", async () => {
    const { root, labelled, epicTitles, ticketsIn, choose, q } = await mounted();
    expect(labelled("Clear priority filter").hidden).toBe(true);
    expect(labelled("Clear status filter").hidden).toBe(false);
    expect(labelled("Priority filter").textContent).toBe("All priorities");
    expect(labelled("Status filter").textContent).toBe("Not done");

    choose("Priority filter", "High");
    expect(labelled("Priority filter").textContent).toBe("High");
    expect(epicTitles()).toEqual(["Alpha", "ALPHA", "beta"]);
    expect(ticketsIn("Alpha")).toEqual(["High ready"]);
    expect(ticketsIn("beta")).toEqual([]);
    expect(q('[aria-label="Tickets in beta"] .backlog-empty').textContent).toBe("No matching Tickets.");

    choose("Status filter", "Ready");
    expect(ticketsIn("Alpha")).toEqual(["High ready"]);
    expect(epicTitles()).toEqual(["Alpha", "ALPHA", "beta"]);

    labelled("Clear priority filter").click();
    expect(labelled("Priority filter").textContent).toBe("All priorities");
    expect(labelled("Clear priority filter").hidden).toBe(true);
    expect(root.activeElement).toBe(labelled("Priority filter"));
    expect(ticketsIn("Alpha")).toEqual(["High ready", "Low ready"]);

    labelled("Clear status filter").click();
    expect(labelled("Status filter").textContent).toBe("All statuses");
    expect(labelled("Clear status filter").hidden).toBe(true);
    expect(ticketsIn("Alpha")).toEqual(["High ready", "High done", "Medium in progress", "Low ready"]);
  });

  it("chooses All to clear a filter as well", async () => {
    const { choose, ticketsIn } = await mounted();
    choose("Status filter", "Done");
    expect(ticketsIn("Alpha")).toEqual(["High done"]);
    choose("Status filter", "All statuses");
    expect(ticketsIn("Alpha")).toHaveLength(4);
  });

  it("offers every priority and status in order", async () => {
    const { root, labelled } = await mounted();
    const options = (name: string) => {
      labelled(name).click();
      const popup = root.getElementById(labelled(name).getAttribute("aria-controls")!)!;
      const labels = [...popup.querySelectorAll('[role="option"]')].map((item) => item.textContent);
      labelled(name).click();
      return labels;
    };
    expect(options("Priority filter")).toEqual(["All priorities", "High", "Medium", "Low"]);
    expect(options("Status filter"))
      .toEqual(["Not done", "All statuses", "Not ready", "Ready", "In progress", "Done", "Cancelled"]);
  });
});

describe("Backlog actions", () => {
  it("creates an Epic and a Ticket from the inline forms", async () => {
    const { q, labelled, backlog, epicTitles, ticketsIn } = await mounted();
    labelled("New Epic").click();
    const epicInput = q<HTMLInputElement>(".epic-create input");
    epicInput.value = "  Roadmap ";
    q<HTMLFormElement>(".epic-create").requestSubmit();
    await tick();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.create", payload: { title: "Roadmap" } });
    expect(q(".epic-create")).toBeNull();
    expect(epicTitles()).toEqual(["Alpha", "ALPHA", "beta", "Roadmap"]);

    labelled("Add Ticket").click();
    const ticketInput = q<HTMLInputElement>(".ticket-create input");
    ticketInput.value = "First step";
    q<HTMLFormElement>(".ticket-create").requestSubmit();
    await tick();
    const [epicId] = [...backlog.epics.values()].filter((epic) => epic.title === "Roadmap").map((epic) => epic.epicId);
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.ticket.create", payload: { epicId, title: "First step" } });
    expect(ticketsIn("Roadmap")).toEqual(["First step"]);
    // The new Ticket is selected.
    expect(q('.ticket-title[aria-current="true"]').textContent).toContain("First step");
    expect(q(".ticket-detail-title").textContent).toBe("First step");
  });

  it("renames, archives and restores an Epic through its menu", async () => {
    const { q, labelled, backlog } = await mounted();
    labelled("Actions for beta").click();
    expect(labelled("Actions for beta").getAttribute("aria-expanded")).toBe("true");
    [...q(".epic-actions").querySelectorAll("button")].find((b) => b.textContent === "Rename")!.click();
    const input = q<HTMLInputElement>(".epic-rename input");
    expect(input.value).toBe("beta");
    input.value = "Beta two";
    q<HTMLFormElement>(".epic-rename").requestSubmit();
    await tick();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.rename", payload: { epicId: BETA, title: "Beta two" } });

    labelled("Actions for Beta two").click();
    [...q(".epic-actions").querySelectorAll("button")].find((b) => b.textContent === "Archive")!.click();
    await tick();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.archive", payload: { epicId: BETA } });
    expect(labelled("Actions for Beta two")).toBeNull();

    q<HTMLButtonElement>(".archived-toggle").click();
    labelled("Actions for Beta two").click();
    [...q(".epic-actions").querySelectorAll("button")].find((b) => b.textContent === "Restore")!.click();
    await tick();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.restore", payload: { epicId: BETA } });
  });

  it("moves a Ticket through the Move dropdown with its baseVersion", async () => {
    const { root, q, labelled, backlog, choose, ticketsIn } = await mounted();
    const ticket = [...backlog.tickets.values()].find((t) => t.title === "High ready")!;
    const version = ticket.version;
    labelled("Actions for High ready").click();
    const move = labelled("Move High ready to");
    expect(move.getAttribute("role")).toBe("combobox");
    expect(move.textContent).toBe("Move to…");
    expect(root.activeElement).toBe(move);
    move.click();
    const popup = root.getElementById(move.getAttribute("aria-controls")!)!;
    // Every other Epic that is not archived, alphabetically.
    expect([...popup.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(["ALPHA", "beta"]);
    move.click();
    choose("Move High ready to", "beta");
    await tick();
    expect(backlog.requests().at(-1)).toEqual({
      operation: "backlog.ticket.move", payload: { ticketId: ticket.ticketId, baseVersion: version, epicId: BETA },
    });
    expect(q(".ticket-actions")).toBeNull();
    expect(ticketsIn("beta")).toEqual(["High ready", "Beta medium"]);
  });

  it("archives and restores a Ticket with its current baseVersion", async () => {
    const { q, labelled, backlog, ticketsIn } = await mounted();
    const ticket = [...backlog.tickets.values()].find((t) => t.title === "Low ready")!;
    const first = ticket.version;
    labelled("Actions for Low ready").click();
    [...q(".ticket-actions").querySelectorAll("button")].find((b) => b.textContent === "Archive")!.click();
    await tick();
    expect(backlog.requests().at(-1)).toEqual({
      operation: "backlog.ticket.archive", payload: { ticketId: ticket.ticketId, baseVersion: first },
    });
    expect(ticketsIn("Alpha")).not.toContain("Low ready");
    const second = ticket.version;
    expect(second).not.toBe(first);
    q<HTMLButtonElement>(".archived-toggle").click();
    labelled("Actions for Low ready").click();
    [...q(".ticket-actions").querySelectorAll("button")].find((b) => b.textContent === "Restore")!.click();
    await tick();
    expect(backlog.requests().at(-1)).toEqual({
      operation: "backlog.ticket.restore", payload: { ticketId: ticket.ticketId, baseVersion: second },
    });
  });

  it("closes an action menu on Escape and an outside click", async () => {
    const { root, q, labelled } = await mounted();
    const trigger = labelled("Actions for Alpha");
    trigger.click();
    expect(q(".epic-actions")).not.toBeNull();
    (root.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    expect(q(".epic-actions")).toBeNull();
    expect(root.activeElement).toBe(trigger);
    trigger.click();
    document.body.click();
    expect(q(".epic-actions")).toBeNull();
  });

  it("keeps the Ticket menu open when Escape closes its Move dropdown", async () => {
    const { q, labelled } = await mounted();
    labelled("Actions for High ready").click();
    const move = labelled("Move High ready to");
    move.click();
    move.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true }));
    expect(move.getAttribute("aria-expanded")).toBe("false");
    expect(q(".ticket-actions")).not.toBeNull();
  });

  it("selects a Ticket and shows it in the detail pane", async () => {
    const { root, q } = await mounted();
    expect(q(".ticket-detail-placeholder").hidden).toBe(false);
    expect(q(".ticket-detail-content").hidden).toBe(true);
    const title = [...root.querySelectorAll<HTMLButtonElement>(".ticket-title")].find((b) => b.querySelector(".ticket-title-text")?.textContent?.startsWith("Medium in progress"))!;
    title.click();
    expect(q('.ticket-title[aria-current="true"]').textContent).toContain("Medium in progress");
    expect(q(".ticket-detail-placeholder").hidden).toBe(true);
    expect(q(".ticket-detail-title").textContent).toBe("Medium in progress");
  });

  it("shows a refusal as an alert", async () => {
    const { q, labelled, backlog } = await mounted();
    const ticket = [...backlog.tickets.values()].find((t) => t.title === "Low ready")!;
    backlog.remoteChange(ticket.ticketId, { status: "done" });
    labelled("Actions for Low ready").click();
    [...q(".ticket-actions").querySelectorAll("button")].find((b) => b.textContent === "Archive")!.click();
    await tick();
    expect(q("[role=alert]").hidden).toBe(false);
    expect(q("[role=alert]").textContent).toMatch(/changed since you saw it/);
  });

  it("removes its DOM on unmount", async () => {
    const { root, unmount } = await mounted();
    teardown = [];
    await unmount();
    expect(root.querySelector(".backlog-page")).toBeNull();
  });
});

describe("Typing in inline forms", () => {
  /** Types at the caret one key at a time, then delivers a remote snapshot, checking focus throughout. */
  async function typeThroughRemoteChange(root: ShadowRoot, backlog: FakeBacklog, input: HTMLInputElement, expected: string) {
    input.setSelectionRange(1, 1);
    const ticket = [...backlog.tickets.values()].find((t) => t.title === "Low ready")!;
    for (const [index, key] of [..."xyz"].entries()) {
      const at = input.selectionStart!;
      input.value = input.value.slice(0, at) + key + input.value.slice(at);
      input.setSelectionRange(at + 1, at + 1);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (index === 1) {
        backlog.remoteChange(ticket.ticketId, { status: "done" });
        await backlog.publish();
        await tick();
      }
      expect(root.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([at + 1, at + 1]);
    }
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe(expected);
  }

  it("keep focus, text and caret in New Epic, Add Ticket and Rename", async () => {
    const { root, q, labelled, backlog, epicButton } = await mounted();
    labelled("New Epic").click();
    const epicInput = q<HTMLInputElement>(".epic-create input");
    expect(root.activeElement).toBe(epicInput);
    epicInput.value = "ab";
    await typeThroughRemoteChange(root, backlog, epicInput, "axyzb");

    epicButton("beta")!.click();
    labelled("Add Ticket").click();
    const ticketInput = q<HTMLInputElement>(".ticket-create input");
    expect(root.activeElement).toBe(ticketInput);
    ticketInput.value = "ab";
    await typeThroughRemoteChange(root, backlog, ticketInput, "axyzb");

    labelled("Actions for beta").click();
    [...q(".epic-actions").querySelectorAll("button")].find((b) => b.textContent === "Rename")!.click();
    const renameInput = q<HTMLInputElement>(".epic-rename input");
    expect(root.activeElement).toBe(renameInput);
    await typeThroughRemoteChange(root, backlog, renameInput, "bxyzeta");
  });
});

describe("Backlog navigation polish", () => {
  it("shows each Ticket's reference in its row and in the detail pane", async () => {
    const { root, q, backlog } = await mounted();
    const row = [...root.querySelectorAll<HTMLElement>(".ticket-row")]
      .find((item) => item.querySelector(".ticket-title-text")?.textContent === "High ready")!;
    const summary = backlog.snapshot().tickets.find((ticket) => ticket.ticketId === row.dataset.ticketId)!;
    expect(row.querySelector(".ticket-ref")!.textContent).toBe(`#${summary.ref}`);
    row.querySelector<HTMLButtonElement>(".ticket-title")!.click();
    await tick();
    expect(q(".ticket-detail-ref").textContent).toBe(`#${summary.ref}`);
  });

  it("selecting a Ticket keeps the lists, their scroll positions and their rows in place", async () => {
    const { root, q } = await mounted();
    const list = q(".ticket-list");
    list.scrollTop = 120;
    const rows = [...root.querySelectorAll(".ticket-row")];
    const choose = (title: string) => [...root.querySelectorAll<HTMLButtonElement>(".ticket-title")]
      .find((button) => button.querySelector(".ticket-title-text")?.textContent === title)!;
    choose("Low ready").click();
    await tick();
    choose("High ready").click();
    await tick();
    expect([...root.querySelectorAll(".ticket-row")]).toEqual(rows);
    expect(list.scrollTop).toBe(120);
    expect(root.querySelectorAll('.ticket-title[aria-current="true"]')).toHaveLength(1);
    expect(q('.ticket-title[aria-current="true"] .ticket-title-text').textContent).toBe("High ready");
  });

  it("keeps the scroll positions when the lists are rebuilt", async () => {
    const { q, backlog } = await mounted();
    const epics = q(".epic-list");
    const tickets = q(".ticket-list");
    epics.scrollTop = 40;
    tickets.scrollTop = 80;
    const ticket = [...backlog.tickets.values()].find((t) => t.title === "Low ready")!;
    backlog.remoteChange(ticket.ticketId, { title: "Low ready, renamed" });
    await tick();
    expect(epics.scrollTop).toBe(40);
    expect(tickets.scrollTop).toBe(80);
  });

});

describe("Backlog panels", () => {
  it("lays out Epics and Tickets as SDK panels beside the Ticket", async () => {
    const { root, q, panel } = await mounted();
    const sides = [...root.querySelectorAll<HTMLElement>(".teamarness-panels > .teamarness-panel-side")];
    expect(sides.map((side) => [side.dataset.panelId, side.dataset.side])).toEqual([["epics", "left"], ["tickets", "left"]]);
    expect(panel("epics").querySelector(".teamarness-panel-side__title")!.textContent).toBe("Epics");
    expect(panel("tickets").querySelector(".teamarness-panel-side__title")!.textContent).toBe("Tickets");
    expect(panel("epics").querySelector(".archived-toggle")).not.toBeNull();
    expect(panel("tickets").querySelector(".backlog-filters")).not.toBeNull();
    expect(q(".teamarness-panels__main").classList.contains("ticket-detail")).toBe(true);
    expect(root.querySelectorAll('[role="separator"]')).toHaveLength(2);
    expect(root.querySelectorAll('[role="separator"]:not(.teamarness-panel-handle)')).toHaveLength(0);
  });

  it("keeps no resize code of its own", () => {
    for (const pattern of [/pointerdown/, /setPointerCapture/, /navWidth/, /resizer/i, /"separator"/]) {
      expect(viewSource).not.toMatch(pattern);
    }
    expect(backlogCss).not.toMatch(/col-resize|epic-rail/);
  });

  it("restores collapsed panels and widths after a remount", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    first.panel("epics").querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!.click();
    const handle = first.q('.teamarness-panel-handle[data-panel-id="tickets"]');
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await first.unmount();
    teardown = [];
    expect(backlog.remembered?.layout).toEqual({ epics: { width: 220, collapsed: true }, tickets: { width: 288, collapsed: false } });

    const again = await mounted(backlog);
    await tick();
    expect(again.panel("epics").dataset.collapsed).toBe("true");
    expect(again.panel("tickets").style.getPropertyValue("--teamarness-panel-width")).toBe("288px");
    // A click anywhere on the collapsed strip expands the panel.
    again.panel("epics").querySelector<HTMLButtonElement>(".teamarness-panel-strip")!.click();
    expect(again.panel("epics").dataset.collapsed).toBe("false");
  });

  it("opens a remembered rail width as the Tickets panel's width", async () => {
    const backlog = createFakeBacklog(seed());
    await backlog.client.request("backlog.draft.put", { state: {
      filters: { priority: null, status: null }, showArchived: false, expandedEpicIds: [ALPHA], navWidth: 400, drafts: {},
    } });
    const { panel } = await mounted(backlog);
    await tick();
    expect(panel("tickets").style.getPropertyValue("--teamarness-panel-width")).toBe("400px");
    expect(backlog.remembered).not.toHaveProperty("layout");
  });

  it("opens one panel at a time over the Ticket in a narrow frame", async () => {
    const observers: ((width: number) => void)[] = [];
    vi.stubGlobal("ResizeObserver", class {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe() { observers.push((width) => this.callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver)); }
      disconnect() {}
      unobserve() {}
    });
    try {
      const { panel } = await mounted();
      for (const report of observers) report(600);
      panel("epics").querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!.click();
      panel("tickets").querySelector<HTMLButtonElement>(".teamarness-panel-chevron")!.click();
      panel("epics").querySelector<HTMLButtonElement>(".teamarness-panel-strip")!.click();
      expect(panel("epics").dataset.collapsed).toBe("false");
      panel("tickets").querySelector<HTMLButtonElement>(".teamarness-panel-strip")!.click();
      expect(panel("tickets").dataset.collapsed).toBe("false");
      expect(panel("epics").dataset.collapsed).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
