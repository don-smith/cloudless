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
  // Verifies: TEAM.SYS.BACKLOG-R05 — the notice sits in the header, between the title and the status
  it("matches the Conversations page header: the title, the notice in the middle, then the status on the right", async () => {
    const { q } = await mounted(createFakeBacklog(seed()));
    const header = q(".backlog-page > .cloudless-page-header");
    expect([...header.children].map((child) => child.tagName.toLowerCase() + "." + child.className))
      .toEqual(["h1.cloudless-page-title", "div.backlog-notice", "p.availability"]);
    expect(header.lastElementChild?.getAttribute("role")).toBe("status");
    expect(header.lastElementChild?.textContent).toBe("Up to date");
    const rule = /\.backlog-page \.cloudless-page-header\s*\{([^}]*)\}/.exec(backlogCss)?.[1] ?? "";
    expect(rule).toMatch(/justify-content:\s*space-between/);
    expect(rule).toMatch(/border-bottom:\s*1px solid var\(--cloudless-color-border\)/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the header, the warnings, one filter row, then the view; no notice row
  it("puts one filter row between the header and the current view, with no notice row and no Epics panel", async () => {
    const { q, all } = await mounted(createFakeBacklog(seed()));
    const page = q(".backlog-page");
    expect([...page.children].map((child) => child.className)).toEqual([
      "cloudless-page-header", "backlog-warnings", "backlog-filter-row", "backlog-shell",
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

  // Verifies: TEAM.SYS.BACKLOG-R08 — the Board is the default; every view can be chosen and is remembered
  it("opens on the Board, offers every view, and reopens on the remembered one", async () => {
    const backlog = createFakeBacklog(seed());
    const view = await mounted(backlog);
    const viewButton = (label: string) => viewButtonOf(view.all<HTMLButtonElement>(".backlog-view-button"), label);
    expect(viewButton("Board").disabled).toBe(false);
    expect(viewButton("Ticket").disabled).toBe(false);
    expect(viewButton("List").disabled).toBe(false);
    expect(viewButton("Board").getAttribute("aria-pressed")).toBe("true");
    expect(view.panel("board-ticket")).not.toBeNull();
    viewButton("Ticket").click();
    await settle();
    expect(viewButton("Ticket").getAttribute("aria-pressed")).toBe("true");
    expect(view.panel("col-ready")).not.toBeNull();
    await view.unmount();
    expect(backlog.remembered?.view).toBe("ticket");

    const again = await mounted(backlog);
    const againButton = (label: string) => viewButtonOf(again.all<HTMLButtonElement>(".backlog-view-button"), label);
    expect(againButton("Ticket").getAttribute("aria-pressed")).toBe("true");
    expect(again.panel("col-ready")).not.toBeNull();
    expect(again.panel("list")).toBeNull();
  });

  it("never renders a native select", async () => {
    const { root, labelled, backlog, all } = await mounted(createFakeBacklog(seed()));
    expect(document.querySelector("select")).toBeNull();
    expect(root.querySelector("select")).toBeNull();
    labelled("Lanes").click();
    labelled("Show archived").click();
    viewButtonOf(all<HTMLButtonElement>(".backlog-view-button"), "List").click();
    labelled("Epic filter").click();
    labelled("New Ticket").click();
    expect(root.querySelector("select")).toBeNull();
    expect(backlog.snapshot().tickets.length).toBeGreaterThan(0);
  });

  it("shows a refusal as an alert", async () => {
    const { q, labelled, backlog, all, select } = await mounted(createFakeBacklog(seed()));
    viewButtonOf(all<HTMLButtonElement>(".backlog-view-button"), "List").click();
    const ticket = [...backlog.tickets.values()].find((t) => t.title === "High ready")!;
    await select("High ready");
    backlog.remoteChange(ticket.ticketId, { status: "done" });
    labelled("Archive Ticket").click();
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

  // Verifies: TEAM.SYS.BACKLOG-R08 — one focus ring, from the theme's focus token, for every Backlog control
  it("draws every control's focus ring with one rule on the theme's focus token", () => {
    const rules = [...backlogCss.matchAll(/([^{}]*):focus-visible[^{}]*\{([^}]*)\}/g)];
    // A picked-up card's ring is not a focus ring.
    const rings = rules.filter(([selector, , body]) => !selector!.includes(".is-picked-up") && /(^|[\s;])outline\s*:/.test(body!));
    expect(rings).toHaveLength(1);
    expect(rings[0]![2]).toMatch(/outline:\s*2px solid var\(--cloudless-color-focus\)/);
    expect(rings[0]![0]).toMatch(/button/);
    expect(rings[0]![0]).toMatch(/\.backlog-card/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — the selected Ticket stands out in every view, with theme tokens only
  it("tints the selected card and List row with a bar on the left, and hover does not wash it out", () => {
    const rule = (selector: string) => {
      const found = [...backlogCss.matchAll(/([^{}]*)\{([^}]*)\}/g)]
        .filter(([, selectors]) => selectors!.replace(/\/\*[\s\S]*?\*\//g, "").trim() === selector);
      expect(found, selector).toHaveLength(1);
      return { body: found[0]![2]!, at: found[0]!.index };
    };
    const card = rule('.backlog-card[aria-current="true"]');
    const row = rule('.ticket-title[aria-current="true"]');
    for (const { body } of [card, row]) {
      expect(body).toContain("background: color-mix(in srgb, var(--cloudless-color-accent) 16%, var(--cloudless-color-panel))");
      expect(body).toContain("box-shadow: inset 3px 0 0 var(--cloudless-color-accent)");
      expect(body).not.toMatch(/#[0-9a-f]{3}|rgb\(/i);
    }
    expect(row.body).toMatch(/(^|[\s;])color: var\(--cloudless-color-text\)/);
    expect(row.body).toMatch(/font-weight: 600/);
    // As specific as its hover rule and later, so the selected style also wins under the pointer.
    expect(row.at).toBeGreaterThan(rule(".ticket-title:hover").at);
    expect(rule(".backlog-card:hover").body).not.toMatch(/background/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R02 — Archive and Restore are in the Ticket pane only; the List row menu's styles are gone
  it("keeps no List row actions menu styles", () => {
    expect(backlogCss).not.toMatch(/\.action-menu/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — a picked-up card looks different from a card that only has the focus
  it("draws a picked-up card's ring over the focus ring", () => {
    const picked = [...backlogCss.matchAll(/([^{}]*)\{([^}]*)\}/g)].find(([, selector]) => selector!.includes(".is-picked-up"));
    expect(picked).toBeDefined();
    // As specific as the focus ring and later, and more specific while the card also has the focus.
    expect(picked![1]).toContain(".backlog-page .backlog-card.is-picked-up");
    expect(picked![1]).toContain(".backlog-page .backlog-card.is-picked-up:focus-visible");
    expect(picked![2]).toMatch(/outline: 2px solid var\(--cloudless-color-accent\)/);
    expect(backlogCss.indexOf(".is-picked-up")).toBeGreaterThan(backlogCss.indexOf(":focus-visible { outline: 2px solid var(--cloudless-color-focus)"));
  });

  // Verifies: TEAM.SYS.BACKLOG-R08 — popups have a shadow in a light theme and none in a dark one
  it("draws popup shadows in light themes only", () => {
    const shadows = [...backlogCss.matchAll(/box-shadow:([^;}]*)[;}]/g)].map((match) => match[1]!.trim());
    const fromText = shadows.filter((shadow) => shadow.includes("--cloudless-color-text"));
    expect(fromText.length).toBeGreaterThan(0);
    for (const shadow of fromText) {
      expect(shadow).toMatch(/^\S+ \S+ \S+ light-dark\(color-mix\(in srgb, var\(--cloudless-color-text\) \d+%, transparent\), transparent\)$/);
    }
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
