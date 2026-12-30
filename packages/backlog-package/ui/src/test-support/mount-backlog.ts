/**
 * Mounts the Backlog UI against the in-memory Backend for view tests, with small query helpers.
 * Call {@link backlogMounts} at the top of a test file: it unmounts everything after each test.
 */
import { createTestMountContext } from "@cloudless/package-ui-sdk/testing";
import { afterEach, vi } from "vitest";
import type { View } from "../controller";
import { VIEW_LABEL } from "../controller";
import { mount } from "../index";
import type { FakeBacklog } from "./fake-backend";

/** One zero-delay turn; under fake timers it is a fake turn, so it cannot hang. */
export async function tick(): Promise<void> {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A few zero-delay turns, so requests and the snapshots they publish are answered. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) await tick();
}

/**
 * Records the Ticket ID of every card or List row scrolled into view from now on. Each call of the
 * function it returns gives those since the call before. There is no layout in the tests, so nothing
 * really scrolls; `vi.restoreAllMocks()` ends the recording.
 */
export function scrolledTickets(): () => string[] {
  const scrolled: string[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    const ticketId = this.closest<HTMLElement>("[data-ticket-id]")?.dataset.ticketId;
    if (ticketId !== undefined) scrolled.push(ticketId);
  });
  return () => scrolled.splice(0);
}

/**
 * `view`: the view `mounted` switches to once the first snapshot is shown, as a Person would with
 * the view switch. A fresh Backlog opens on the Board.
 */
export function backlogMounts(options: Readonly<{ view?: View }> = {}) {
  let teardown: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const step of teardown) await step();
    teardown = [];
    vi.useRealTimers();
  });

  /**
   * Starts mounting the Backlog without waiting: the page is built at once, while the mount still
   * waits for the remembered state. `ready` resolves when the mount does.
   */
  function mounting(backlog: FakeBacklog) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const mounted = mount(createTestMountContext({ client: backlog.client, root, displayName: "Backlog" }));
    const ready = mounted.then(() => undefined);
    let unmounted = false;
    const unmount = async () => {
      if (unmounted) return;
      unmounted = true;
      await (await mounted)();
      host.remove();
    };
    teardown.push(unmount);
    const q = <E extends Element = HTMLElement>(selector: string) => root.querySelector(selector) as E;
    const all = <E extends Element = HTMLElement>(selector: string) => [...root.querySelectorAll<E>(selector)];
    const labelled = <E extends Element = HTMLButtonElement>(label: string) => q<E>(`[aria-label="${label}"]`);
    const texts = (selector: string) => all(selector).map((element) => element.textContent ?? "");
    /** The options of the listbox whose button is `name`. */
    const options = (name: string) => {
      const popup = root.getElementById(labelled(name).getAttribute("aria-controls")!)!;
      return [...popup.querySelectorAll<HTMLElement>('[role="option"]')];
    };
    /** Chooses `label` in the listbox whose button is `name`. */
    const choose = (name: string, label: string) => {
      labelled(name).click();
      const option = options(name).find((item) => item.textContent === label);
      if (!option) throw new Error(`no option ${label} in ${name}`);
      option.click();
    };
    /** The List's groups: each Epic title with its Tickets' titles. */
    const groups = () => all(".ticket-group").map((group) => [group.querySelector(".epic-title")!.textContent,
      [...group.querySelectorAll(".ticket-title-text")].map((element) => element.textContent)]);
    /** The titles the List shows, in order. */
    const listed = () => texts(".ticket-list .ticket-title-text");
    const row = (title: string) => all(".ticket-row")
      .find((item) => item.querySelector(".ticket-title-text")?.textContent?.startsWith(title)) ?? null;
    /** The Board card whose title starts with `title`. */
    const card = (title: string) => all(".backlog-card")
      .find((item) => item.querySelector(".card-title")?.textContent?.startsWith(title)) ?? null;
    /** Selects a Ticket by its List row or, on the Board, its card. */
    const select = async (title: string) => {
      const listed = row(title);
      if (listed !== null) listed.querySelector<HTMLButtonElement>(".ticket-title")!.click();
      else card(title)!.click();
      await settle();
    };
    const panel = (id: string) => q(`.cloudless-panel-side[data-panel-id="${id}"]`);
    /** Opens the Epic dropdown and returns its popup. */
    const epicMenu = () => {
      if (labelled("Epic filter").getAttribute("aria-expanded") !== "true") labelled("Epic filter").click();
      return root.getElementById(labelled("Epic filter").getAttribute("aria-controls")!)!;
    };
    const epicChoices = () => [...epicMenu().querySelectorAll(".epic-choice")].map((choice) => choice.textContent);
    const chooseEpic = (title: string) => {
      const choice = [...epicMenu().querySelectorAll<HTMLButtonElement>(".epic-choice")].find((item) => item.textContent === title);
      if (!choice) throw new Error(`no Epic ${title}`);
      choice.click();
    };
    const detailButton = (text: string) => [...q(".ticket-detail").querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent === text || b.getAttribute("aria-label") === text) ?? null;
    const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      element.value = value;
      element.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const area = () => q<HTMLTextAreaElement>("textarea.ticket-body-input");
    /** The selected Ticket's List row or Board card text. */
    const current = () => q(".ticket-title[aria-current=true], .backlog-card[aria-current=true]")?.textContent ?? null;
    const operations = () => backlog.fake.calls.map((call) => call.operation);
    return {
      root, backlog, ready, unmount, q, all, labelled, texts, options, choose, groups, listed, row, card, select, panel, epicMenu,
      epicChoices, chooseEpic, detailButton, type, area, current, operations,
    };
  }

  /** Mounts the Backlog against `backlog` and delivers its first snapshot. */
  async function mounted(backlog: FakeBacklog) {
    const view = mounting(backlog);
    await view.ready;
    await backlog.publish();
    await settle();
    if (options.view !== undefined) {
      const choice = view.all<HTMLButtonElement>(".backlog-view-button").find((b) => b.textContent === VIEW_LABEL[options.view!])!;
      if (choice.getAttribute("aria-pressed") !== "true") {
        choice.click();
        await settle();
      }
    }
    return view;
  }

  return { mounting, mounted };
}

export type MountedBacklog = ReturnType<ReturnType<typeof backlogMounts>["mounting"]>;
