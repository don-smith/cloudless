// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { BrowserApplicationUpdateView, type ApplicationUpdateController, type ApplicationUpdateView } from "./application-update";
import type { ApplicationUpdateSnapshot } from "./application-update-contracts";

const idle: ApplicationUpdateSnapshot = {
  revision: 1,
  update: { revision: 1, state: "idle", installedVersion: "0.1.0", candidateVersion: null, downloadedBytes: 0, archiveLimit: 100, error: null, pendingGeneration: null, notes: null },
  lifecycle: { revision: 1, shutdown: { host: false, core: false, uncertain: false }, phase: "running", failure: null, previousApp: null, guidance: null },
};

function setup() {
  const notice = document.createElement("aside");
  const terminal = document.createElement("main");
  const footer = document.createElement("div");
  const outside = document.createElement("button");
  document.body.append(notice, terminal, footer, outside);
  const view = new BrowserApplicationUpdateView(notice, terminal, () => undefined);
  const state: ApplicationUpdateView = { snapshot: idle, updating: false, dismissed: false, unavailable: false };
  const actions = { showReady: () => undefined } as unknown as ApplicationUpdateController;
  view.mountFooter(footer);
  view.render(state, actions);
  const version = (): HTMLButtonElement => footer.querySelector<HTMLButtonElement>('[data-update-action="menu-version"]')!;
  const popover = (): HTMLElement | null => footer.querySelector("#application-update-popover");
  const open = (): void => {
    version().click();
    expect(popover()).not.toBeNull();
  };
  return { view, footer, outside, version, popover, open };
}

afterEach(() => { document.body.innerHTML = ""; });

describe("application update popover", () => {
  it("closes on a press, focus or window blur outside it, without moving focus", () => {
    const { outside, popover, open, view } = setup();
    open();
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(popover()).toBeNull();
    open();
    outside.focus();
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(outside);
    open();
    // A click inside a Package frame reaches the Shell only as the window losing focus.
    window.dispatchEvent(new Event("blur"));
    expect(popover()).toBeNull();
    view.dispose();
  });

  it("stays open for presses inside it, closes on Escape with focus back on the version, and toggles from its button", () => {
    const { footer, version, popover, open, view } = setup();
    open();
    footer.querySelector("#application-update-popover")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(popover()).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(version());
    open();
    version().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    version().click();
    expect(popover()).toBeNull();
    view.dispose();
  });

  it("stops listening once disposed", () => {
    const { popover, open, view } = setup();
    open();
    view.dispose();
    window.dispatchEvent(new Event("blur"));
    expect(popover()).not.toBeNull();
  });
});
