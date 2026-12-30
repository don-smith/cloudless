// @vitest-environment happy-dom

import { typedPackageClient } from "@cloudless/package-ui-sdk";
import type { PackageValue } from "@cloudless/package-ui-sdk";
import { describe, expect, it } from "vitest";
import backlogCss from "./styles.css?raw";
import type { BacklogContract } from "./contract.generated";
import { BacklogController } from "./controller";
import type { Filters } from "./controller";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import type { FakeBacklog } from "./test-support/fake-backend";
import { backlogMounts, settle } from "./test-support/mount-backlog";

const ALPHA = recordId(1);
const BETA = recordId(2);
const CLOSED = recordId(3);
const ALICE = { principalId: "a".repeat(64), identity: "1".repeat(64), kind: "person", name: "Alice", fingerprint: "111111111111" };
const BOB = { principalId: "b".repeat(64), identity: "2".repeat(64), kind: "person", name: "Bob", fingerprint: "222222222222" };

function seed() {
  return {
    epics: [
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
      { epicId: BETA, title: "Beta", archived: false, createdOrder: order(2) },
      { epicId: CLOSED, title: "Closed", archived: true, createdOrder: order(3) },
    ],
    tickets: [
      { epicId: ALPHA, title: "Write the guide", priority: "high" as const, status: "ready" as const, assignee: ALICE.principalId },
      { epicId: ALPHA, title: "Fix the build", priority: "low" as const, status: "in_progress" as const, assignee: BOB.principalId },
      { epicId: ALPHA, title: "Ship the guide", priority: "high" as const, status: "done" as const },
      { epicId: ALPHA, title: "Old guide", priority: "high" as const, status: "ready" as const, archived: true },
      { epicId: BETA, title: "Plan beta", priority: "medium" as const, status: "not_ready" as const, assignee: ALICE.principalId },
      { epicId: BETA, title: "Cancelled idea", priority: "low" as const, status: "cancelled" as const },
      { epicId: CLOSED, title: "Closed guide", priority: "high" as const, status: "ready" as const },
    ],
  };
}

const { mounted } = backlogMounts({ view: "list" });

function ticketOf(backlog: FakeBacklog, title: string) {
  return [...backlog.tickets.values()].find((ticket) => ticket.title === title)!;
}

const ANY: Filters = { epicId: null, priority: null, assignee: null, status: null, text: "" };

describe("filters combine", () => {
  const backlog = createFakeBacklog(seed());
  const ref = (title: string) => backlog.snapshot().tickets.find((ticket) => ticket.ticketId === ticketOf(backlog, title).ticketId)!.ref;

  // Verifies: TEAM.SYS.BACKLOG-R08 — every filter combines with the others
  it.each<[string, Partial<Filters>, boolean, string[]]>([
    ["nothing", {}, false, ["Write the guide", "Ship the guide", "Plan beta", "Fix the build", "Cancelled idea"]],
    ["the default Not done", { status: "not_done" }, false, ["Write the guide", "Plan beta", "Fix the build"]],
    ["an Epic", { epicId: BETA }, false, ["Plan beta", "Cancelled idea"]],
    ["an Epic and a priority", { epicId: ALPHA, priority: "high" }, false, ["Write the guide", "Ship the guide"]],
    ["a priority and a status", { priority: "high", status: "ready" }, false, ["Write the guide"]],
    ["an assignee", { assignee: ALICE.principalId }, false, ["Write the guide", "Plan beta"]],
    ["unassigned", { assignee: "unassigned" }, false, ["Ship the guide", "Cancelled idea"]],
    ["unassigned and Not done", { assignee: "unassigned", status: "not_done" }, false, []],
    ["an assignee and an Epic", { assignee: ALICE.principalId, epicId: BETA }, false, ["Plan beta"]],
    ["find in titles", { text: "GUIDE" }, false, ["Write the guide", "Ship the guide"]],
    ["find with a priority and Not done", { text: "guide", priority: "high", status: "not_done" }, false, ["Write the guide"]],
    ["find and Show archived", { text: "guide" }, true, ["Write the guide", "Old guide", "Closed guide", "Ship the guide"]],
    ["an Epic and Show archived", { epicId: ALPHA, status: "ready" }, true, ["Write the guide", "Old guide"]],
    ["an archived Epic chosen", { epicId: CLOSED }, false, ["Closed guide"]],
    ["everything at once", { epicId: ALPHA, priority: "low", assignee: BOB.principalId, status: "in_progress", text: "build" }, false,
      ["Fix the build"]],
    ["everything, one mismatch", { epicId: ALPHA, priority: "low", assignee: ALICE.principalId, status: "in_progress", text: "build" }, false,
      []],
  ])("by %s", (_name, filters, showArchived, expected) => {
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.applySnapshot(backlog.snapshot());
    controller.setFilter({ ...ANY, ...filters });
    if (showArchived) controller.toggleArchived();
    expect(controller.visibleTickets().map((ticket) => ticket.title)).toEqual(expected);
  });

  it("finds by reference with or without #", () => {
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.applySnapshot(backlog.snapshot());
    for (const text of [ref("Plan beta"), `#${ref("Plan beta")}`, `#${ref("Plan beta").toUpperCase()}`]) {
      controller.setFilter({ text });
      expect(controller.visibleTickets().map((ticket) => ticket.title)).toEqual(["Plan beta"]);
    }
  });

  // Verifies: TEAM.SYS.BACKLOG-R07 — the remembered find text is bounded
  it("bounds the find text to 256 characters", () => {
    const controller = new BacklogController(typedPackageClient<BacklogContract>(backlog.client), () => undefined);
    controller.setFilter({ text: "é".repeat(300) });
    expect([...controller.state.filters.text]).toHaveLength(256);
    expect([...controller.rememberedState().state.filters.text]).toHaveLength(256);
  });
});

describe("the filter row", () => {
  async function withNames(backlog = createFakeBacklog(seed())) {
    const view = await mounted(backlog);
    await backlog.fake.emit("backlog.names", { available: true, cursor: "2", part: 0, parts: 1, principals: [BOB, ALICE] } as unknown as PackageValue);
    return view;
  }

  // Verifies: TEAM.SYS.BACKLOG-R08 — the filter row's controls filter the List
  it("filters the List from the row's controls", async () => {
    const view = await withNames();
    const { choose, chooseEpic, labelled, listed, options, type } = view;
    expect(listed()).toEqual(["Write the guide", "Fix the build", "Plan beta"]);
    labelled("Assignee filter").click();
    expect(options("Assignee filter").map((option) => option.textContent)).toEqual(["All assignees", "Unassigned", "Alice", "Bob"]);
    labelled("Assignee filter").click();
    choose("Assignee filter", "Alice");
    expect(listed()).toEqual(["Write the guide", "Plan beta"]);
    chooseEpic("Alpha");
    expect(labelled("Epic filter").textContent).toBe("Alpha");
    expect(listed()).toEqual(["Write the guide"]);
    choose("Assignee filter", "All assignees");
    choose("Priority filter", "Low");
    expect(listed()).toEqual(["Fix the build"]);
    choose("Priority filter", "All priorities");
    type(labelled<HTMLInputElement>("Find Tickets"), "guide");
    expect(listed()).toEqual(["Write the guide"]);
    choose("Status filter", "All statuses");
    expect(listed()).toEqual(["Write the guide", "Ship the guide"]);
    chooseEpic("All Epics");
    expect(labelled("Epic filter").textContent).toBe("All Epics");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the row's order: views, Find, the dropdowns ending with Assignee, Link views, Clear, then Show archived
  it("orders the row: view buttons, Find, the dropdowns ending with Assignee, Link views, a link-style Clear, and Show archived last", async () => {
    const { q } = await mounted(createFakeBacklog(seed()));
    const name = (element: Element) => element.getAttribute("aria-label") ?? element.querySelector("[aria-label]")?.getAttribute("aria-label");
    expect([...q(".backlog-filter-row").children].map(name)).toEqual([
      "View", "Find Tickets", "Epic filter", "Priority filter", "Status filter", "Lanes", "Assignee filter", "Link views", "Clear filters", "Show archived",
    ]);
    const clear = q<HTMLButtonElement>('[aria-label="Clear filters"]');
    expect(clear.tagName).toBe("BUTTON");
    expect(clear.className).toBe("backlog-link backlog-clear");
    // The view buttons are as tall as Find and the dropdowns: the kit input's vertical padding.
    expect(/\.backlog-view-button \{([^}]*)\}/.exec(backlogCss)?.[1]).toMatch(/padding:\s*\.55rem/);
    // Show archived sits at the far right, and on hover or focus turns primary with a heavier stroke and no border.
    expect(/\.backlog-page \.archived-toggle \{([^}]*)\}/.exec(backlogCss)?.[1]).toMatch(/margin-left:\s*auto/);
    expect(backlogCss).toMatch(/:is\(\.archived-toggle[^)]*\):is\(:hover, :focus-visible[^)]*\) \{[^}]*border-color:\s*transparent/);
    expect(backlogCss).toMatch(/:is\(\.archived-toggle[^)]*\):is\(:hover, :focus-visible\) \{\s*color:\s*var\(--cloudless-color-accent\)/);
    expect(backlogCss).toMatch(/\.archived-toggle:hover svg, [^{]*\{\s*stroke-width:\s*2\.6/);
    // Its focus ring is the one every Backlog button has.
    expect(backlogCss).toMatch(/\.backlog-page :is\(button[^)]*\):focus-visible \{\s*outline:\s*2px solid var\(--cloudless-color-focus\)/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Link views toggle: its place, name, tooltip, state and icon in every view
  it("shows Link views between Assignee and Clear in every view, with a chain link or a broken link", async () => {
    const view = await mounted(createFakeBacklog(seed()));
    const toggle = view.labelled("Link views");
    const drawn = () => toggle.querySelector("path")!.getAttribute("d");
    const linkedIcon = drawn();
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.type).toBe("button");
    for (const name of ["Board", "Ticket", "List"]) {
      view.all<HTMLButtonElement>(".backlog-view-button").find((button) => button.textContent === name)!.click();
      await settle();
      expect(view.labelled("Link views")).toBe(toggle);
      expect(toggle.previousElementSibling!.contains(view.labelled("Assignee filter"))).toBe(true);
      expect(toggle.nextElementSibling).toBe(view.labelled("Clear filters"));
      expect(toggle.title).toBe("Link views\nApply the selected ticket to the board, ticket and list views.");
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      expect(drawn()).toBe(linkedIcon);
      // The keyboard's Enter and Space click a button; focus stays on it.
      toggle.focus();
      toggle.click();
      expect(view.root.activeElement).toBe(toggle);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
      expect(toggle.getAttribute("aria-label")).toBe("Link views");
      expect(toggle.title).toBe("Link views\nApply the selected ticket to the board, ticket and list views.");
      expect(drawn()).not.toBe(linkedIcon);
      toggle.click();
    }
  });

  it("shows status icons in the Status filter", async () => {
    const { labelled, options } = await mounted(createFakeBacklog(seed()));
    labelled("Status filter").click();
    const shown = options("Status filter");
    expect(shown.map((option) => option.textContent))
      .toEqual(["Not done", "All statuses", "Not ready", "Ready", "In progress", "Done", "Cancelled"]);
    expect(shown.map((option) => option.querySelector(".status-icon")?.getAttribute("data-status") ?? null))
      .toEqual([null, null, "not_ready", "ready", "in_progress", "done", "cancelled"]);
    shown[4]!.click();
    expect(labelled("Status filter").querySelector(".status-icon")?.getAttribute("data-status")).toBe("in_progress");
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — Clear resets the filters, the Epic, find and Show archived, not the view, lanes or linking
  it("Clear resets the filters, the Epic, find and Show archived, and leaves the view, the lanes and each view's Ticket", async () => {
    const backlog = createFakeBacklog(seed());
    const viewSelections = { board: ticketOf(backlog, "Plan beta").ticketId, list: ticketOf(backlog, "Cancelled idea").ticketId };
    await backlog.client.request("backlog.draft.put", { state: {
      view: "list", lanes: "assignee",
      filters: { epicId: BETA, priority: "low", assignee: "unassigned", status: "cancelled", text: "idea" },
      showArchived: true, selectedTicketId: viewSelections.list, viewSelections, drafts: {},
    } });
    const view = await withNames(backlog);
    const { labelled, listed } = view;
    expect(listed()).toEqual(["Cancelled idea"]);
    expect(labelled("Clear filters").disabled).toBe(false);
    labelled("Clear filters").click();
    expect(labelled("Epic filter").textContent).toBe("All Epics");
    expect(labelled("Priority filter").textContent).toBe("All priorities");
    expect(labelled("Assignee filter").textContent).toBe("All assignees");
    expect(labelled("Status filter").textContent).toBe("Not done");
    expect(labelled<HTMLInputElement>("Find Tickets").value).toBe("");
    expect(labelled("Show archived").getAttribute("aria-pressed")).toBe("false");
    expect(labelled("Clear filters").disabled).toBe(true);
    expect(labelled("Link views").getAttribute("aria-pressed")).toBe("false");
    expect(view.root.activeElement).toBe(labelled("Find Tickets"));
    expect(listed()).toEqual(["Write the guide", "Fix the build", "Plan beta"]);
    await view.unmount();
    expect(backlog.remembered).toMatchObject({
      view: "list", lanes: "assignee", showArchived: false, selectedTicketId: viewSelections.list, viewSelections,
      filters: { epicId: null, priority: null, assignee: null, status: "not_done", text: "" },
    });
  });
});

describe("the Epic dropdown", () => {
  it("lists All Epics and the Epics, archived ones only with Show archived", async () => {
    const { epicChoices, labelled, root } = await mounted(createFakeBacklog(seed()));
    expect(labelled("Epic filter").textContent).toBe("All Epics");
    expect(epicChoices()).toEqual(["All Epics", "Alpha", "Beta"]);
    // Escape closes it and returns focus to its button.
    (root.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    expect(labelled("Epic filter").getAttribute("aria-expanded")).toBe("false");
    expect(root.activeElement).toBe(labelled("Epic filter"));
    labelled("Show archived").click();
    expect(epicChoices()).toEqual(["All Epics", "Alpha", "Beta", "Closed (archived)"]);
    // A click outside closes it.
    document.body.click();
    expect(labelled("Epic filter").getAttribute("aria-expanded")).toBe("false");
  });

  it("moves between Epics with the arrow keys", async () => {
    const { epicMenu, root } = await mounted(createFakeBacklog(seed()));
    const popup = epicMenu();
    const choices = [...popup.querySelectorAll<HTMLButtonElement>(".epic-choice")];
    expect(root.activeElement).toBe(choices[0]);
    choices[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(root.activeElement).toBe(choices[1]);
    choices[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(root.activeElement).toBe(choices[0]);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — Epics are created, renamed, archived and restored from the Epic dropdown
  it("creates, renames, archives and restores Epics", async () => {
    const backlog = createFakeBacklog(seed());
    const { q, root, labelled, epicMenu, epicChoices, groups } = await mounted(backlog);
    const popup = epicMenu();
    const action = (label: string) => popup.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;

    [...popup.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "New Epic")!.click();
    const create = q<HTMLInputElement>(".epic-create input");
    expect(root.activeElement).toBe(create);
    create.value = "  Roadmap ";
    q<HTMLFormElement>(".epic-create").requestSubmit();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.create", payload: { title: "Roadmap" } });
    // The new Epic is chosen, and the dropdown closes.
    expect(labelled("Epic filter").textContent).toBe("Roadmap");
    expect(labelled("Epic filter").getAttribute("aria-expanded")).toBe("false");
    expect(groups()).toEqual([["Roadmap", []]]);
    expect(epicChoices()).toEqual(["All Epics", "Alpha", "Beta", "Roadmap"]);

    action("Rename Beta").click();
    const rename = q<HTMLInputElement>(".epic-rename input");
    expect(rename.value).toBe("Beta");
    expect(root.activeElement).toBe(rename);
    rename.value = "Beta two";
    q<HTMLFormElement>(".epic-rename").requestSubmit();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.rename", payload: { epicId: BETA, title: "Beta two" } });
    expect(epicChoices()).toEqual(["All Epics", "Alpha", "Beta two", "Roadmap"]);

    action("Archive Beta two").click();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.archive", payload: { epicId: BETA } });
    expect(epicChoices()).toEqual(["All Epics", "Alpha", "Roadmap"]);

    labelled("Show archived").click();
    epicMenu().querySelector<HTMLButtonElement>('[aria-label="Restore Beta two"]')!.click();
    await settle();
    expect(backlog.requests().at(-1)).toEqual({ operation: "backlog.epic.restore", payload: { epicId: BETA } });
    expect(epicChoices()).toEqual(["All Epics", "Alpha", "Beta two", "Closed (archived)", "Roadmap"]);
  });

  it("keeps focus, text and caret in New Epic and Rename through a remote change", async () => {
    const backlog = createFakeBacklog(seed());
    const { q, root, epicMenu } = await mounted(backlog);
    const typeThrough = async (input: HTMLInputElement, expected: string) => {
      input.setSelectionRange(1, 1);
      for (const [index, key] of [..."xyz"].entries()) {
        const at = input.selectionStart!;
        input.value = input.value.slice(0, at) + key + input.value.slice(at);
        input.setSelectionRange(at + 1, at + 1);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        if (index === 1) {
          backlog.epics.get(ALPHA)!.title = "Alpha, renamed elsewhere";
          await backlog.publish();
          await settle();
        }
        expect(root.activeElement).toBe(input);
        expect([input.selectionStart, input.selectionEnd]).toEqual([at + 1, at + 1]);
      }
      expect(input.value).toBe(expected);
    };
    [...epicMenu().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "New Epic")!.click();
    const create = q<HTMLInputElement>(".epic-create input");
    create.value = "ab";
    await typeThrough(create, "axyzb");

    epicMenu().querySelector<HTMLButtonElement>('[aria-label="Rename Beta"]')!.click();
    await typeThrough(q<HTMLInputElement>(".epic-rename input"), "Bxyzeta");
  });
});
