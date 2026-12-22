// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import backlogCss from "./styles.css?raw";
import { NOTICE_HIDE_MS } from "./notice";
import { createFakeBacklog, order, recordId } from "./test-support/fake-backend";
import { backlogMounts, settle } from "./test-support/mount-backlog";
import type { MountedBacklog } from "./test-support/mount-backlog";
import { dragCard, pointer } from "./test-support/pointer";

const ALPHA = recordId(1);
const ALICE = { principalId: "a".repeat(64), identity: "1".repeat(64), kind: "person" as const, name: "Alice", fingerprint: "111111111111" };

function seed() {
  return {
    epics: [{ epicId: ALPHA, title: "Alpha", archived: false, createdOrder: order(1) }],
    tickets: [
      { epicId: ALPHA, title: "Alpha ready", priority: "low" as const, status: "ready" as const },
      { epicId: ALPHA, title: "Alpha done", priority: "high" as const, status: "done" as const, assignee: ALICE.principalId },
    ],
  };
}

const { mounted } = backlogMounts();

afterEach(() => {
  document.body.replaceChildren();
});

async function board() {
  vi.useFakeTimers();
  const view = await mounted(createFakeBacklog(seed()));
  await view.backlog.fake.emit("backlog.names", { available: true, cursor: "1", principals: [ALICE] });
  await settle();
  return view;
}

const cell = (view: MountedBacklog, status: string) => view.q(`.board-cell[data-status="${status}"]`);
const header = (view: MountedBacklog) => view.q(".cloudless-page-header");
const undoNotice = (view: MountedBacklog) => view.q(".cloudless-page-header .backlog-undo");
const alert = (view: MountedBacklog) => view.q(".cloudless-page-header [role=alert]");

/** Moves "Alpha ready" to In progress, which offers Undo. */
async function move(view: MountedBacklog) {
  dragCard(view.card("Alpha ready")!, cell(view, "in_progress"));
  await settle();
  expect(undoNotice(view).hidden).toBe(false);
}

describe("The header notice", () => {
  // Verifies: TEAM.SYS.BACKLOG-R05 — the change notice is in the header, centred, text only, with a link-style Undo
  it("shows the change in the header with a link-style Undo, no background and no close button", async () => {
    const view = await board();
    await move(view);
    expect(header(view).contains(undoNotice(view))).toBe(true);
    expect(undoNotice(view).querySelector(".backlog-undo-text")!.textContent).toMatch(/^Changed Status from Ready to In progress on #/);
    const undo = undoNotice(view).querySelector<HTMLButtonElement>("button")!;
    expect(undo.tagName).toBe("BUTTON");
    expect(undo.textContent).toBe("Undo");
    expect(undo.className).toBe("backlog-link backlog-undo-action");
    expect(view.q(".backlog-notice-close").hidden).toBe(true);
    const rule = /\n\.backlog-notice \{([^}]*)\}/.exec(backlogCss)?.[1] ?? "";
    expect(rule).toMatch(/justify-content:\s*center/);
    expect(rule).not.toMatch(/background/);
    expect(/\.backlog-link \{([^}]*)\}/.exec(backlogCss)?.[1]).toMatch(/text-decoration:\s*underline/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — the change notice hides itself after 8 seconds
  it("hides the change notice after 8 seconds, and then offers no Undo", async () => {
    const view = await board();
    await move(view);
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS - 1);
    expect(undoNotice(view).hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(undoNotice(view).hidden).toBe(true);
    expect(NOTICE_HIDE_MS).toBe(8000);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a newer change starts the full time again
  it("starts the full time again for each newer change", async () => {
    const view = await board();
    await move(view);
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS - 1000);
    dragCard(view.card("Alpha done")!, cell(view, "ready"));
    await settle();
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS - 1);
    expect(undoNotice(view).textContent).toMatch(/Changed Status from Done to Ready/);
    expect(undoNotice(view).hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(undoNotice(view).hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — the pointer over the notice stops the time; leaving starts the full time
  it("stays while the pointer is over it, and hides 8 seconds after the pointer leaves", async () => {
    const view = await board();
    await move(view);
    const notice = view.q(".backlog-notice");
    await vi.advanceTimersByTimeAsync(5000);
    pointer(notice, "pointerenter", 0, 0, { bubbles: false });
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 3);
    expect(undoNotice(view).hidden).toBe(false);
    pointer(notice, "pointerleave", 0, 0, { bubbles: false });
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS - 1);
    expect(undoNotice(view).hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(undoNotice(view).hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — focus inside the notice stops the time; leaving starts the full time
  it("stays while the focus is on Undo, and hides 8 seconds after the focus leaves", async () => {
    const view = await board();
    await move(view);
    const undo = undoNotice(view).querySelector<HTMLButtonElement>("button")!;
    undo.focus();
    expect(view.root.activeElement).toBe(undo);
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 3);
    expect(undoNotice(view).hidden).toBe(false);
    // The pointer passing over and away does not start the time while the focus is inside.
    const notice = view.q(".backlog-notice");
    pointer(notice, "pointerenter", 0, 0, { bubbles: false });
    pointer(notice, "pointerleave", 0, 0, { bubbles: false });
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 3);
    expect(undoNotice(view).hidden).toBe(false);
    // Both the pointer and the focus must leave.
    pointer(notice, "pointerenter", 0, 0, { bubbles: false });
    view.labelled<HTMLInputElement>("Find Tickets").focus();
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 2);
    expect(undoNotice(view).hidden).toBe(false);
    pointer(notice, "pointerleave", 0, 0, { bubbles: false });
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS - 1);
    expect(undoNotice(view).hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(undoNotice(view).hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — an error stays until its X closes it, and offers no unrelated Undo
  it("keeps an error until its X closes it", async () => {
    const view = await board();
    await move(view);
    view.backlog.refuseNext("backlog.ticket.update", "backlog.unavailable");
    dragCard(view.card("Alpha done")!, cell(view, "ready"));
    await settle();
    expect(alert(view).hidden).toBe(false);
    expect(alert(view).textContent).toBe("The Backlog is unavailable right now. Try again.");
    // The earlier change's Undo is not offered beside an error about something else.
    expect(undoNotice(view).hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 5);
    expect(alert(view).hidden).toBe(false);
    const close = view.q<HTMLButtonElement>(".backlog-notice-close");
    expect(close.hidden).toBe(false);
    expect(close.getAttribute("aria-label")).toBe("Close");
    expect(close.querySelector("svg")).not.toBeNull();
    expect(close.textContent).not.toContain("Dismiss");
    close.click();
    expect(alert(view).hidden).toBe(true);
    expect(undoNotice(view).hidden).toBe(true);
    expect(close.hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — an error about something else ends the earlier change's Undo
  it("does not bring back an earlier change's Undo when an unrelated error is cleared", async () => {
    const view = await board();
    await move(view);
    view.backlog.refuseNext("backlog.ticket.update", "backlog.unavailable");
    dragCard(view.card("Alpha done")!, cell(view, "ready"));
    await settle();
    expect(alert(view).hidden).toBe(false);
    // Selecting a card clears the error.
    view.card("Alpha done")!.click();
    await settle();
    expect(alert(view).hidden).toBe(true);
    expect(undoNotice(view).hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 2);
    expect(undoNotice(view).hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a partial save's Undo is not offered beside a later, unrelated error
  it("drops a partial save's Undo when a later, unrelated error shows", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Assignee");
    await settle();
    view.backlog.refuseNext("backlog.ticket.assign", "backlog.assignee_invalid");
    dragCard(view.card("Alpha ready")!, view.q(`.board-cell[data-lane-value="${ALICE.principalId}"][data-status="in_progress"]`));
    await settle();
    expect(undoNotice(view).hidden).toBe(false);
    view.backlog.refuseNext("backlog.ticket.update", "backlog.unavailable");
    dragCard(view.card("Alpha done")!, view.q(`.board-cell[data-lane-value="${ALICE.principalId}"][data-status="ready"]`));
    await settle();
    expect(alert(view).textContent).toBe("The Backlog is unavailable right now. Try again.");
    expect(undoNotice(view).hidden).toBe(true);
    view.q<HTMLButtonElement>(".backlog-notice-close").click();
    expect(undoNotice(view).hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a long notice stays on one line, so the header keeps its height
  it("keeps a long notice to one line, with the full text in its title", async () => {
    const view = await board();
    await move(view);
    const text = undoNotice(view).querySelector<HTMLElement>(".backlog-undo-text")!;
    expect(text.title).toBe(text.textContent);
    view.backlog.refuseNext("backlog.ticket.update", "backlog.unavailable");
    dragCard(view.card("Alpha done")!, cell(view, "ready"));
    await settle();
    expect(alert(view).title).toBe("The Backlog is unavailable right now. Try again.");
    for (const selector of [".backlog-error", ".backlog-undo-text"]) {
      const rule = new RegExp(`\\n[^{}]*\\${selector}[^{}]*\\{([^}]*)\\}`).exec(backlogCss)?.[1] ?? "";
      expect(rule, selector).toMatch(/white-space:\s*nowrap/);
      expect(rule, selector).toMatch(/overflow:\s*hidden/);
      expect(rule, selector).toMatch(/text-overflow:\s*ellipsis/);
    }
    expect(backlogCss).not.toMatch(/\.backlog-error[^{}]*\{[^}]*overflow-wrap/);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a partial save stays, with Undo for the part that was saved
  it("keeps a partial save's notice, with Undo for the part that was saved, until it is closed or undone", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Assignee");
    await settle();
    view.backlog.refuseNext("backlog.ticket.assign", "backlog.assignee_invalid");
    const id = [...view.backlog.tickets.values()].find((ticket) => ticket.title === "Alpha ready")!.ticketId;
    dragCard(view.card("Alpha ready")!, view.q(`.board-cell[data-lane-value="${ALICE.principalId}"][data-status="in_progress"]`));
    await settle();
    expect(alert(view).hidden).toBe(false);
    expect(alert(view).textContent).toMatch(/^Only part of the change to #\w+ was saved: Assignee was not/);
    expect(undoNotice(view).hidden).toBe(false);
    expect(undoNotice(view).querySelector<HTMLElement>(".backlog-undo-text")!.hidden).toBe(true);
    expect(view.q(".backlog-notice-close").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 5);
    expect(alert(view).hidden).toBe(false);
    expect(undoNotice(view).hidden).toBe(false);
    view.q<HTMLButtonElement>(".backlog-undo-action").click();
    await settle();
    expect(view.backlog.tickets.get(id)!.status).toBe("ready");
    expect(alert(view).hidden).toBe(true);
    expect(undoNotice(view).hidden).toBe(true);
  });

  // Verifies: TEAM.SYS.BACKLOG-R05 — a partial save's notice never hides itself, even once its error is cleared
  it("keeps a partial save's Undo until it is closed, after selecting a card clears its error", async () => {
    const view = await board();
    view.choose("Lanes", "Lanes by Assignee");
    await settle();
    view.backlog.refuseNext("backlog.ticket.assign", "backlog.assignee_invalid");
    dragCard(view.card("Alpha ready")!, view.q(`.board-cell[data-lane-value="${ALICE.principalId}"][data-status="in_progress"]`));
    await settle();
    expect(alert(view).hidden).toBe(false);
    await view.select("Alpha done");
    expect(alert(view).hidden).toBe(true);
    expect(undoNotice(view).hidden).toBe(false);
    expect(view.q(".backlog-notice-close").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(NOTICE_HIDE_MS * 5);
    expect(undoNotice(view).hidden).toBe(false);
    view.q<HTMLButtonElement>(".backlog-notice-close").click();
    expect(undoNotice(view).hidden).toBe(true);
    expect(view.q(".backlog-notice-close").hidden).toBe(true);
  });
});
