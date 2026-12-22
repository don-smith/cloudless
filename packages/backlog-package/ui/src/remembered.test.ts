// @vitest-environment happy-dom

import { createTestMountContext } from "@cloudless/package-ui-sdk/testing";
import { typedPackageClient, type LinkTarget } from "@cloudless/package-ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BacklogContract, Draft, RememberedState, Ticket } from "./contract.generated";
import { BacklogController } from "./controller";
import { mount } from "./index";
import { MAX_DRAFTS, REMEMBER_DELAY_MS, REMEMBERED_BUDGET, RememberedStateSync, boundState, draftOf, restoreEdit } from "./remembered";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";

const ALPHA = recordId(1);
const BETA = recordId(2);

function seed() {
  return {
    epics: [
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
      { epicId: BETA, title: "Beta", archived: false, createdOrder: order(2) },
    ],
    tickets: [
      { epicId: ALPHA, title: "Write the guide", body: "Old body", priority: "high" as const, status: "ready" as const },
      { epicId: ALPHA, title: "Fix the build", body: "Build body", priority: "high" as const, status: "ready" as const },
      { epicId: BETA, title: "Beta work", body: "", priority: "low" as const },
    ],
  };
}

let teardown: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const step of teardown) await step();
  teardown = [];
  vi.useRealTimers();
});

/** One zero-delay turn; under fake timers it is a fake turn, so it cannot hang. */
async function tick(): Promise<void> {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise((resolve) => setTimeout(resolve, 0));
}

async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) await tick();
}

function ticketId(backlog: FakeBacklog, title: string): string {
  return [...backlog.tickets.values()].find((ticket) => ticket.title === title)!.ticketId;
}

/** Mounts the Backlog against `backlog` and delivers its first snapshot. */
async function mounted(backlog: FakeBacklog) {
  const view = mounting(backlog);
  await view.ready;
  await backlog.publish();
  await settle();
  return view;
}

/**
 * Starts mounting the Backlog against `backlog` without waiting: the page is built at once, while
 * the mount still waits for the remembered state. `ready` resolves when the mount does.
 */
function mounting(backlog: FakeBacklog) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  const mounted = mount(createTestMountContext({ client: backlog.client, root, displayName: "Backlog" }));
  const ready = mounted.then(() => undefined);
  let unmounted = false;
  const close = async () => {
    if (unmounted) return;
    unmounted = true;
    await (await mounted)();
    host.remove();
  };
  teardown.push(close);
  const q = <E extends Element = HTMLElement>(selector: string) => root.querySelector(selector) as E;
  const labelled = <E extends Element = HTMLButtonElement>(label: string) => q<E>(`[aria-label="${label}"]`);
  const choose = (name: string, label: string) => {
    labelled(name).click();
    const popup = root.getElementById(labelled(name).getAttribute("aria-controls")!)!;
    const option = [...popup.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === label);
    if (!option) throw new Error(`no option ${label} in ${name}`);
    option.click();
  };
  const select = async (title: string) => {
    [...root.querySelectorAll<HTMLButtonElement>(".ticket-title")].find((b) => b.querySelector(".ticket-title-text")?.textContent?.startsWith(title))!.click();
    await settle();
  };
  const epicButton = (title: string) => [...root.querySelectorAll<HTMLButtonElement>(".epic-button")]
    .find((b) => b.querySelector(".epic-title")?.textContent === title)!;
  const panel = (id: string) => q(`.cloudless-panel-side[data-panel-id="${id}"]`);
  const button = (text: string) => [...q(".ticket-detail").querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.textContent === text) ?? null;
  const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const area = () => q<HTMLTextAreaElement>("textarea.ticket-body-input");
  const current = () => q(".ticket-title[aria-current=true]")?.textContent ?? null;
  const operations = () => backlog.fake.calls.map((call) => call.operation);
  return { root, ready, q, labelled, choose, select, epicButton, panel, button, type, area, current, operations, unmount: close };
}

describe("remembered state across a Package switch", () => {
  it("restores selection, edit mode, draft text, filters, show-archived, the Epic and the panel layout", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    first.choose("Priority filter", "High");
    first.choose("Status filter", "Ready");
    first.labelled("Show archived").click();
    await first.select("Write the guide");
    first.button("Edit")!.click();
    first.type(first.area(), "Half-written body");
    // Listing another Epic keeps the Ticket and its draft in the detail pane.
    first.epicButton("Beta").click();
    first.q('.cloudless-panel-handle[data-panel-id="tickets"]')
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    first.panel("epics").querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    // Unmounting before the debounce elapses still sends the state.
    await first.unmount();

    const id = ticketId(backlog, "Write the guide");
    const old = backlog.tickets.get(id)!;
    expect(backlog.remembered).toEqual({
      selectedTicketId: id,
      selectedEpicId: BETA,
      editing: true,
      filters: { priority: "high", status: "ready" },
      showArchived: true,
      layout: { epics: { width: 220, collapsed: true }, tickets: { width: 336, collapsed: false } },
      drafts: { [id]: { body: "Half-written body", baseVersion: old.version } },
    });

    const second = await mounted(backlog);
    expect(second.labelled("Priority filter").textContent).toBe("High");
    expect(second.labelled("Status filter").textContent).toBe("Ready");
    expect(second.labelled("Hide archived").getAttribute("aria-pressed")).toBe("true");
    expect(second.panel("epics").dataset.collapsed).toBe("true");
    expect(second.panel("tickets").dataset.collapsed).toBe("false");
    expect(second.panel("tickets").style.getPropertyValue("--cloudless-panel-width")).toBe("336px");
    expect(second.epicButton("Beta").getAttribute("aria-current")).toBe("true");
    expect(second.q(".tickets-epic").textContent).toBe("Beta");
    expect(second.q<HTMLInputElement>(".ticket-title-input").value).toBe("Write the guide");
    expect(second.area().value).toBe("Half-written body");
    expect(second.button("Save")?.hidden).toBe(false);
    expect(second.q(".ticket-stale").hidden).toBe(true);
    // Save sends only the remembered change, against the version the draft started from.
    second.button("Save")!.click();
    await settle();
    expect(backlog.tickets.get(id)!.body).toBe("Half-written body");
    expect(backlog.tickets.get(id)!.title).toBe("Write the guide");
  });

  it("restores view mode with a remembered selection and no draft", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    await first.select("Fix the build");
    await first.unmount();
    const second = await mounted(backlog);
    expect(second.current()).toContain("Fix the build");
    expect(second.area()).toBeNull();
    expect(second.q(".ticket-body").textContent).toContain("Build body");
  });

  it("shows the stale notice when the Ticket changed while the Person was away, keeping the draft", async () => {
    const backlog = createFakeBacklog(seed());
    const first = await mounted(backlog);
    await first.select("Write the guide");
    first.button("Edit")!.click();
    first.type(first.area(), "My body");
    await first.unmount();

    const id = ticketId(backlog, "Write the guide");
    backlog.remoteChange(id, { title: "Renamed elsewhere", status: "done" });
    const second = await mounted(backlog);
    expect(second.area().value).toBe("My body");
    expect(second.q(".ticket-stale").hidden).toBe(false);
    second.button("Use latest")!.click();
    await settle();
    expect(second.q(".ticket-stale").hidden).toBe(true);
    expect(second.area().value).toBe("My body");
    second.button("Save")!.click();
    await settle();
    // The other change stays; only the Person's body is written.
    expect(backlog.tickets.get(id)).toMatchObject({ title: "Renamed elsewhere", status: "done", body: "My body" });
  });

  it("keeps a draft per Ticket when the Person switches Tickets", async () => {
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    await view.select("Write the guide");
    view.button("Edit")!.click();
    view.type(view.area(), "Guide draft");
    await view.select("Fix the build");
    expect(view.area()).toBeNull();
    await view.select("Write the guide");
    expect(view.area().value).toBe("Guide draft");
  });
});

describe("remembered state is sent debounced", () => {
  it("coalesces rapid typing into one put and flushes a pending put on unmount", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    await view.select("Write the guide");
    // Let the selection's own put go out first.
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    const puts = () => view.operations().filter((operation) => operation === "backlog.draft.put").length;
    const before = puts();
    view.button("Edit")!.click();
    for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
      view.type(view.area(), text);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(puts()).toBe(before);
    await vi.advanceTimersByTimeAsync(300);
    expect(puts()).toBe(before + 1);
    expect(Object.values(backlog.remembered!.drafts)[0]?.body).toBe("Hello");

    view.type(view.area(), "Hello there");
    expect(puts()).toBe(before + 1);
    vi.useRealTimers();
    await view.unmount();
    expect(puts()).toBe(before + 2);
    expect(Object.values(backlog.remembered!.drafts)[0]?.body).toBe("Hello there");
  });
});

describe("changes the Person makes before the remembered state loads", () => {
  const puts = (backlog: FakeBacklog) => backlog.fake.calls.filter((call) => call.operation === "backlog.draft.put");

  function staleState(backlog: FakeBacklog): RememberedState {
    const guide = ticketId(backlog, "Write the guide");
    return {
      selectedTicketId: guide, selectedEpicId: BETA, editing: true,
      filters: { priority: "low", status: "ready" }, showArchived: true,
      layout: { epics: { width: 260, collapsed: false }, tickets: { width: 300, collapsed: true } },
      drafts: { [guide]: { baseVersion: backlog.tickets.get(guide)!.version, body: "Remembered body" } },
    };
  }

  // Verifies: TEAM.SYS.BACKLOG-R07 — a layout or filter changed before restore is kept (CR-004)
  it("keeps the Person's layout and filter, restores the rest, and sends one put after restore", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    backlog.remembered = staleState(backlog);
    const release = backlog.holdRemembered();
    teardown.push(async () => release());
    const view = mounting(backlog);
    await tick();
    view.panel("epics").querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    view.choose("Priority filter", "High");
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(puts(backlog)).toEqual([]);

    // The remembered state, now stale, arrives after the Person's changes.
    release();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.panel("epics").dataset.collapsed).toBe("true");
    expect(view.panel("tickets").dataset.collapsed).toBe("false");
    expect(view.labelled("Priority filter").textContent).toBe("High");
    expect(view.labelled("Status filter").textContent).toBe("Ready");
    expect(view.labelled("Hide archived").getAttribute("aria-pressed")).toBe("true");
    expect(view.epicButton("Beta").getAttribute("aria-current")).toBe("true");
    expect(view.area().value).toBe("Remembered body");

    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(puts(backlog)).toHaveLength(1);
    expect(backlog.remembered).toMatchObject({
      selectedTicketId: guide, selectedEpicId: BETA, editing: true,
      filters: { priority: "high", status: "ready" }, showArchived: true,
      layout: { epics: { collapsed: true } },
      drafts: { [guide]: { body: "Remembered body" } },
    });
    expect(backlog.remembered!.layout!.tickets?.collapsed).not.toBe(true);
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(puts(backlog)).toHaveLength(1);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — an untouched layout still restores
  it("restores an untouched layout and filter beside a filter the Person changed", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    backlog.remembered = staleState(backlog);
    const release = backlog.holdRemembered();
    teardown.push(async () => release());
    const view = mounting(backlog);
    await tick();
    view.choose("Status filter", "Done");
    release();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.panel("epics").dataset.collapsed).toBe("false");
    expect(view.panel("epics").style.getPropertyValue("--cloudless-panel-width")).toBe("260px");
    expect(view.panel("tickets").dataset.collapsed).toBe("true");
    expect(view.labelled("Status filter").textContent).toBe("Done");
    expect(view.labelled("Priority filter").textContent).toBe("Low");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a failed read still settles restore and lets puts go out
  it("settles restore when the read fails, then sends the Person's changes once", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    backlog.remembered = staleState(backlog);
    const release = backlog.holdRemembered();
    teardown.push(async () => release());
    backlog.refuseNext("backlog.draft.get", "backlog.unavailable");
    const view = mounting(backlog);
    await tick();
    view.panel("epics").querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(puts(backlog)).toEqual([]);
    release();
    await view.ready;
    await backlog.publish();
    await settle();
    expect(view.panel("epics").dataset.collapsed).toBe("true");
    expect(view.labelled("Priority filter").textContent).not.toBe("Low");
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(puts(backlog)).toHaveLength(1);
    expect(backlog.remembered).toMatchObject({ layout: { epics: { collapsed: true } }, showArchived: false, drafts: {} });
    view.labelled("Show archived").click();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(puts(backlog)).toHaveLength(2);
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the Person's open edit and forgotten drafts win over remembered drafts
  it("keeps the Person's open edit and does not bring back a draft they cancelled", async () => {
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    const build = ticketId(backlog, "Fix the build");
    const cleared: string[] = [];
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined,
      { changed: () => undefined, clear: (key) => cleared.push(key), release: () => undefined });
    controller.applySnapshot(backlog.snapshot());
    controller.selectTicket(build);
    await settle();
    controller.editDraft({ body: "Build, cancelled" });
    controller.cancelEdit();
    controller.selectTicket(guide);
    await settle();
    controller.editDraft({ body: "Mine" });
    const version = (id: string) => backlog.tickets.get(id)!.version;
    controller.restore({ ...staleState(backlog), selectedTicketId: build, drafts: {
      [guide]: { baseVersion: version(guide), body: "Remembered" },
      [build]: { baseVersion: version(build), body: "Build remembered" },
    } });
    expect(cleared).toEqual([build]);
    expect(controller.state.selectedTicketId).toBe(guide);
    expect(controller.state.detail?.edit?.draft.body).toBe("Mine");
    controller.selectTicket(build);
    await settle();
    expect(controller.state.detail?.edit).toBeNull();
    expect(controller.rememberedState().state.drafts).toEqual({ [guide]: { baseVersion: version(guide), body: "Mine" } });
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the selected Ticket's draft restores even when the Person chose that Ticket first
  it("reopens the remembered draft of a Ticket the Person selected before restore", async () => {
    const backlog = createFakeBacklog(seed());
    const guide = ticketId(backlog, "Write the guide");
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.applySnapshot(backlog.snapshot());
    controller.selectTicket(guide);
    await settle();
    controller.restore({ ...staleState(backlog), selectedTicketId: ticketId(backlog, "Beta work") });
    expect(controller.state.selectedTicketId).toBe(guide);
    expect(controller.state.detail?.edit?.draft.body).toBe("Remembered body");
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — a held sync sends nothing until released, then clears in order and one put
  it("holds puts and clears until released, and a sync closed while held sends no put", async () => {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const state: RememberedState = { filters: { priority: null, status: null }, showArchived: true, drafts: {} };
    const client = typedPackageClient<BacklogContract>(backlog.client);
    const sync = new RememberedStateSync(client, () => ({ state, keep: null }));
    sync.hold();
    sync.changed();
    sync.clear(recordId(1));
    sync.changed();
    await sync.flush();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS * 4);
    expect(backlog.fake.calls).toEqual([]);
    sync.release();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    await sync.flush();
    expect(backlog.fake.calls.map((call) => call.operation)).toEqual(["backlog.draft.clear", "backlog.draft.put"]);
    sync.release();
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(backlog.fake.calls).toHaveLength(2);

    const held = new RememberedStateSync(client, () => ({ state, keep: null }));
    held.hold();
    held.changed();
    held.clear(recordId(2));
    await held.close();
    expect(backlog.fake.calls.slice(2).map((call) => call.operation)).toEqual(["backlog.draft.clear"]);
  });
});

describe("Save and Cancel clear the Ticket's draft only", () => {
  async function twoDrafts() {
    vi.useFakeTimers();
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    const guide = ticketId(backlog, "Write the guide");
    const build = ticketId(backlog, "Fix the build");
    await view.select("Fix the build");
    view.button("Edit")!.click();
    view.type(view.area(), "Build draft");
    await view.select("Write the guide");
    view.button("Edit")!.click();
    view.type(view.area(), "Guide draft");
    await vi.advanceTimersByTimeAsync(REMEMBER_DELAY_MS);
    expect(Object.keys(backlog.remembered!.drafts).sort()).toEqual([guide, build].sort());
    return { backlog, view, guide, build };
  }

  it("Cancel clears the open Ticket's draft and keeps the other", async () => {
    const { backlog, view, guide, build } = await twoDrafts();
    view.button("Cancel")!.click();
    await settle();
    const clears = backlog.fake.calls.filter((call) => call.operation === "backlog.draft.clear");
    expect(clears.map((call) => call.payload)).toEqual([{ key: guide }]);
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
    await view.unmount();
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
    expect(backlog.remembered!.editing).toBe(false);
  });

  it("Save clears the saved Ticket's draft and keeps the other", async () => {
    const { backlog, view, guide, build } = await twoDrafts();
    view.button("Save")!.click();
    await settle();
    const clears = backlog.fake.calls.filter((call) => call.operation === "backlog.draft.clear");
    expect(clears.map((call) => call.payload)).toEqual([{ key: guide }]);
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
    expect(backlog.tickets.get(guide)!.body).toBe("Guide draft");
    await view.unmount();
    expect(Object.keys(backlog.remembered!.drafts)).toEqual([build]);
  });

  it("a stale refusal keeps the draft remembered", async () => {
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    const guide = ticketId(backlog, "Write the guide");
    await view.select("Write the guide");
    view.button("Edit")!.click();
    view.type(view.area(), "Mine");
    backlog.remoteChange(guide, { status: "done" });
    view.button("Save")!.click();
    await settle();
    expect(backlog.fake.calls.some((call) => call.operation === "backlog.draft.clear")).toBe(false);
    await view.unmount();
    expect(backlog.remembered!.drafts[guide]?.body).toBe("Mine");
  });
});

describe("remembered helpers", () => {
  const ticket: Ticket = {
    ticketId: recordId(9), ref: recordId(9), epicId: ALPHA, title: "T", body: "B", status: "ready", priority: "high", assignee: null,
    archived: false, version: order(9), creator: "c", createdAt: 1, lastEditor: "c", lastAt: 1,
  };

  // Verifies: TEAM.SYS.BACKLOG-R05 — a draft holds only the title and body; other fields save at once
  it("remembers only the changed title and body", () => {
    expect(draftOf({ base: ticket, draft: { title: "T", body: "New" }, stale: null })).toEqual({ baseVersion: order(9), body: "New" });
    expect(draftOf({ base: ticket, draft: { title: "T2", body: "B" }, stale: null })).toEqual({ baseVersion: order(9), title: "T2" });
  });

  it("restores onto the current Ticket, stale only when it changed and the draft has changes", () => {
    const stored: Draft = { baseVersion: order(9), body: "Mine" };
    expect(restoreEdit(stored, ticket)).toEqual({ base: ticket, draft: { title: "T", body: "Mine" }, stale: null });
    const latest = { ...ticket, title: "Other", version: order(10) };
    const restored = restoreEdit(stored, latest);
    expect(restored.stale).toBe(latest);
    expect(restored.base.version).toBe(order(9));
    expect(restored.draft).toMatchObject({ title: "Other", body: "Mine" });
    expect(restoreEdit({ baseVersion: order(9) }, latest).stale).toBeNull();
  });

  it("drops the oldest drafts first to stay within the count and size bounds, keeping the open one", () => {
    const drafts: Record<string, Draft> = {};
    for (let n = 1; n <= MAX_DRAFTS + 2; n += 1) drafts[recordId(n)] = { baseVersion: order(n), body: "x" };
    const state: RememberedState = { filters: { priority: null, status: null }, showArchived: false, drafts };
    const counted = boundState(state, recordId(1));
    expect(Object.keys(counted.drafts)).toHaveLength(MAX_DRAFTS);
    expect(counted.drafts[recordId(1)]).toBeDefined();
    expect(counted.drafts[recordId(2)]).toBeUndefined();
    expect(counted.drafts[recordId(3)]).toBeUndefined();

    const big = "é".repeat(30_000);
    const large: Record<string, Draft> = {};
    for (let n = 1; n <= 8; n += 1) large[recordId(n)] = { baseVersion: order(n), body: big, title: "t".repeat(300) };
    const sized = boundState({ ...state, drafts: large }, recordId(8));
    expect(new TextEncoder().encode(JSON.stringify(sized)).length).toBeLessThanOrEqual(REMEMBERED_BUDGET);
    expect(sized.drafts[recordId(8)]).toBeDefined();
    expect(sized.drafts[recordId(1)]).toBeUndefined();
    expect([...sized.drafts[recordId(8)]!.title!]).toHaveLength(256);
  });

  it("restoring before the first listing keeps the remembered Epic", () => {
    const backlog = createFakeBacklog(seed());
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.restore({ filters: { priority: null, status: null }, showArchived: false, selectedEpicId: BETA, drafts: {} });
    controller.applySnapshot(backlog.snapshot());
    expect(controller.currentEpic?.epicId).toBe(BETA);
  });

  it("a link the mount opens wins over the remembered Epic and Ticket, but not the layout", async () => {
    const backlog = createFakeBacklog(seed());
    const linked = ticketId(backlog, "Write the guide");
    await backlog.client.request("backlog.draft.put", { state: {
      selectedTicketId: ticketId(backlog, "Beta work"), selectedEpicId: BETA, filters: { priority: null, status: null },
      showArchived: false, layout: { epics: { width: 300, collapsed: true } }, drafts: {},
    } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const target = { segments: ["tickets", linked] };
    let navigate: ((target: LinkTarget, signal: AbortSignal) => void | Promise<void>) | undefined;
    const links = { initialTarget: target, onNavigate: (handler: typeof navigate) => { navigate = handler; return () => undefined; },
      setCurrentResource: () => undefined, follow: () => undefined, copyLink: async () => ({ ok: true as const }) };
    const unmount = await mount(createTestMountContext({ client: backlog.client, root, links }));
    teardown.push(async () => { await unmount(); host.remove(); });
    await backlog.publish();
    await navigate!(target, new AbortController().signal);
    await settle();
    const epics = root.querySelector<HTMLElement>('.cloudless-panel-side[data-panel-id="epics"]')!;
    expect(epics.dataset.collapsed).toBe("true");
    expect(epics.style.getPropertyValue("--cloudless-panel-width")).toBe("300px");
    expect(root.querySelector(".ticket-detail-title")?.textContent).toBe("Write the guide");
    expect(root.querySelector('.epic-button[aria-current="true"] .epic-title')?.textContent).toBe("Alpha");
  });

  it("a closed sync sends nothing more", async () => {
    const backlog = createFakeBacklog(seed());
    const state: RememberedState = { filters: { priority: null, status: null }, showArchived: true, drafts: {} };
    const sync = new RememberedStateSync(typedPackageClient<BacklogContract>(backlog.client), () => ({ state, keep: null }));
    await sync.close();
    sync.changed();
    sync.clear(recordId(1));
    await sync.flush();
    expect(backlog.fake.calls).toEqual([]);
  });
});
