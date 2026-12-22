// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import backlogCss from "./styles.css?raw";
import filtersSource from "./filters.ts?raw";
import listViewSource from "./list-view.ts?raw";
import viewSource from "./view.ts?raw";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import { backlogMounts, settle } from "./test-support/mount-backlog";

const ALPHA = recordId(1);
const BETA = recordId(2);

function seed() {
  return {
    epics: [
      { epicId: BETA, title: "beta", archived: false, createdOrder: order(2) },
      { epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) },
    ],
    tickets: [
      { epicId: ALPHA, title: "High ready", priority: "high" as const, status: "ready" as const },
      { epicId: BETA, title: "Beta medium", priority: "medium" as const, status: "not_ready" as const },
    ],
  };
}

const { mounted } = backlogMounts();

describe("Backlog page", () => {
  it("matches the Conversations page header: the title, then the status on the right", async () => {
    const { q } = await mounted(createFakeBacklog(seed()));
    const header = q(".backlog-page > .cloudless-page-header");
    expect([...header.children].map((child) => child.tagName.toLowerCase() + "." + child.className))
      .toEqual(["h1.cloudless-page-title", "p.availability"]);
    expect(header.lastElementChild?.getAttribute("role")).toBe("status");
    expect(header.lastElementChild?.textContent).toBe("Up to date");
    const rule = /\.backlog-page \.cloudless-page-header\s*\{([^}]*)\}/.exec(backlogCss)?.[1] ?? "";
    expect(rule).toMatch(/justify-content:\s*space-between/);
    expect(rule).toMatch(/border-bottom:\s*1px solid var\(--cloudless-color-border\)/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the header, the notices, one filter row, then the view
  it("puts one filter row between the notices and the current view, and no Epics panel", async () => {
    const { q, all } = await mounted(createFakeBacklog(seed()));
    const page = q(".backlog-page");
    expect([...page.children].map((child) => child.className)).toEqual([
      "cloudless-page-header", "backlog-warnings", "cloudless-notice cloudless-notice--danger", "cloudless-notice backlog-undo",
      "backlog-filter-row", "backlog-shell",
    ]);
    const row = q(".backlog-filter-row");
    expect(row.querySelector('[aria-label="View"]')).not.toBeNull();
    for (const label of ["Find Tickets", "Epic filter", "Priority filter", "Assignee filter", "Status filter", "Lanes", "Show archived", "Clear filters"]) {
      expect(row.querySelector(`[aria-label="${label}"]`), label).not.toBeNull();
    }
    // A fresh Backlog opens on the Board, with the Ticket in a right Panel.
    expect(all(".cloudless-panel-side").map((side) => [side.dataset.panelId, side.dataset.side])).toEqual([["board-ticket", "right"]]);
    expect(q('[data-panel-id="epics"]')).toBeNull();
    expect(q(".cloudless-panels__main").classList.contains("board")).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Board is the default; the Ticket view is a placeholder until it is built
  it("opens on the Board, and shows the List while the remembered view is not built yet, remembering the choice as it is", async () => {
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    const viewButton = (label: string) => viewButtonOf(view.all<HTMLButtonElement>(".backlog-view-button"), label);
    expect(viewButton("Board").disabled).toBe(false);
    expect(viewButton("Ticket").disabled).toBe(true);
    expect(viewButton("List").disabled).toBe(false);
    expect(viewButton("Board").getAttribute("aria-pressed")).toBe("true");
    expect(view.panel("board-ticket")).not.toBeNull();
    view.choose("Priority filter", "High");
    await view.unmount();
    expect(backlog.remembered?.view).toBe("board");

    backlog.remembered = { ...backlog.remembered!, view: "ticket" };
    const again = await mounted(backlog);
    const againButton = (label: string) => viewButtonOf(again.all<HTMLButtonElement>(".backlog-view-button"), label);
    expect(againButton("List").getAttribute("aria-pressed")).toBe("true");
    expect(again.panel("list")).not.toBeNull();
    again.choose("Priority filter", "Medium");
    await again.unmount();
    // The Ticket view was chosen, so it is remembered, not the List shown in its place.
    expect(backlog.remembered?.view).toBe("ticket");
  });

  it("never renders a native select", async () => {
    const { root, labelled, backlog, all } = await mounted(createFakeBacklog(seed()));
    expect(document.querySelector("select")).toBeNull();
    expect(root.querySelector("select")).toBeNull();
    labelled("Lanes").click();
    labelled("Show archived").click();
    viewButtonOf(all<HTMLButtonElement>(".backlog-view-button"), "List").click();
    labelled("Actions for High ready").click();
    labelled("Epic filter").click();
    labelled("New Ticket").click();
    expect(root.querySelector("select")).toBeNull();
    expect(backlog.snapshot().tickets.length).toBeGreaterThan(0);
  });

  it("shows a refusal as an alert", async () => {
    const { q, labelled, backlog, all } = await mounted(createFakeBacklog(seed()));
    viewButtonOf(all<HTMLButtonElement>(".backlog-view-button"), "List").click();
    const ticket = [...backlog.tickets.values()].find((t) => t.title === "High ready")!;
    backlog.remoteChange(ticket.ticketId, { status: "done" });
    labelled("Actions for High ready").click();
    [...q(".ticket-actions").querySelectorAll("button")].find((b) => b.textContent === "Archive")!.click();
    await settle();
    expect(q("[role=alert]").hidden).toBe(false);
    expect(q("[role=alert]").textContent).toMatch(/changed since you saw it/);
  });

  it("keeps no resize code of its own", () => {
    for (const source of [viewSource, listViewSource, filtersSource]) {
      for (const pattern of [/pointerdown/, /setPointerCapture/, /navWidth/, /resizer/i, /"separator"/]) {
        expect(source).not.toMatch(pattern);
      }
    }
    expect(backlogCss).not.toMatch(/col-resize|epic-rail|epic-list/);
  });

  it("removes its DOM on unmount", async () => {
    const { root, unmount } = await mounted(createFakeBacklog(seed()));
    await unmount();
    expect(root.querySelector(".backlog-page")).toBeNull();
  });
});

function viewButtonOf(buttons: HTMLButtonElement[], label: string): HTMLButtonElement {
  return buttons.find((b) => b.textContent === label)!;
}
