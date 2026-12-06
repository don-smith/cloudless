// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import type { NavigationEntry } from "./shell-navigation";
import { HISTORY_LONG_PRESS_MS, installShellShortcuts, isMacPlatform, Toolbar, type ToolbarModel } from "./toolbar";

const entry = (address: string, label: string, packageName: string | null = null): NavigationEntry =>
  ({ address, label, packageName, tier: packageName ? "team" : null });
const HISTORY = [
  entry("teamarness://shell/home", "Home"),
  entry("teamarness://com.example.one.team/", "One", "One"),
  entry("teamarness://com.example.one.team/widgets/one", "Widget one", "One"),
  entry("teamarness://shell/settings", "Workspace settings"),
];

function model(overrides: Partial<ToolbarModel> = {}): ToolbarModel {
  return {
    workspaces: [
      { name: "Design team", current: true, unread: false },
      { name: "Other", current: false, unread: true },
    ],
    chooserCurrent: false,
    theme: "system",
    history: { entries: HISTORY, index: 2 },
    copyEnabled: true,
    settings: { enabled: true, current: false },
    address: {
      location: { address: HISTORY[2]!.address, title: "One", detail: "Widget one", tier: "team", icon: "package" },
      packages: [{ id: "0", name: "One", tier: "team" }],
      workspacePages: true,
      recent: [],
    },
    ...overrides,
  };
}

function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  return {
    setTimeout: (callback: () => void) => { const handle = next++; pending.set(handle, callback); return handle; },
    clearTimeout: (handle: unknown) => { pending.delete(handle as number); },
    fire: () => { for (const [handle, callback] of [...pending]) { pending.delete(handle); callback(); } },
    pending: () => pending.size,
  };
}

function setup(overrides: Partial<ToolbarModel> = {}) {
  const root = document.createElement("header");
  document.body.append(root);
  const calls: string[] = [];
  const timers = manualTimers();
  const toolbar = new Toolbar(root, {
    selectWorkspace: (index) => { calls.push(`workspace:${index}`); },
    addWorkspace: () => { calls.push("add"); },
    selectTheme: (preference) => { calls.push(`theme:${preference}`); },
    back: () => { calls.push("back"); },
    forward: () => { calls.push("forward"); },
    goToHistory: (index) => { calls.push(`go:${index}`); },
    copyLink: () => { calls.push("copy"); },
    openSettings: () => { calls.push("settings"); },
    openAddress: (input) => { calls.push(`address:${input}`); },
    openPackage: (id) => { calls.push(`package:${id}`); },
  }, { timers });
  toolbar.update(model(overrides));
  const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => root.querySelector<T>(selector)!;
  const menu = (): HTMLElement => $("[data-toolbar-menu]");
  const items = (): HTMLElement[] => [...menu().querySelectorAll<HTMLElement>("[data-menu-key]")];
  return { root, toolbar, calls, timers, $, menu, items };
}

afterEach(() => { document.body.innerHTML = ""; });

describe("Shell toolbar", () => {
  it("lays out the Workspace menu, Back and Forward, address bar, Copy link, gear and update control in order", () => {
    const { root } = setup();
    const order = [...root.querySelectorAll("[data-workspace-menu-button], [data-history-back], [data-history-forward], [data-address-bar], [data-copy-link], [data-workspace-settings], [data-application-update-footer]")]
      .map((element) => element.getAttributeNames().find((name) => name.startsWith("data-"))!);
    expect(order).toEqual(["data-workspace-menu-button", "data-history-back", "data-history-forward", "data-address-bar", "data-copy-link", "data-workspace-settings", "data-application-update-footer"]);
  });

  it("names the current Workspace on the chip and marks unread activity in another one", () => {
    const { $ } = setup();
    const chip = $("[data-workspace-menu-button]");
    expect(chip.textContent).toContain("Design team");
    expect(chip.querySelector(".toolbar-unread")).not.toBeNull();
    expect(chip.getAttribute("aria-label")).toContain("unread");
    expect(chip.getAttribute("aria-haspopup")).toBe("menu");
  });

  it("lists Workspaces with the current one checked, unread markers and Ctrl+n hints, then Join or create and the theme", () => {
    const { $, menu, items, calls } = setup();
    $("[data-workspace-menu-button]").click();
    expect(menu().hidden).toBe(false);
    expect(menu().getAttribute("role")).toBe("menu");
    expect($("[data-workspace-menu-button]").getAttribute("aria-expanded")).toBe("true");
    const [design, other, add, light, dark, auto] = items();
    expect(design!.getAttribute("aria-checked")).toBe("true");
    expect(design!.querySelector(".toolbar-unread")).toBeNull();
    expect(other!.getAttribute("aria-checked")).toBe("false");
    expect(other!.querySelector(".toolbar-unread")).not.toBeNull();
    expect(other!.textContent).toContain(", unread");
    expect(design!.textContent).toContain("Ctrl+1");
    expect(other!.textContent).toContain("Ctrl+2");
    expect(other!.getAttribute("aria-keyshortcuts")).toBe("Control+2");
    expect(add!.textContent).toContain("Join or create a Workspace");
    expect([light, dark, auto].map((item) => [item!.textContent, item!.getAttribute("aria-checked")])).toEqual([["Light", "false"], ["Dark", "false"], ["Auto", "true"]]);
    // Opening focuses the first Workspace that is not current.
    expect(document.activeElement).toBe(other);

    other!.click();
    expect(calls).toEqual(["workspace:1"]);
    expect(menu().hidden).toBe(true);
    expect(document.activeElement).toBe($("[data-workspace-menu-button]"));
  });

  it("opens the Workspace chooser from the menu and marks it current there", () => {
    const { $, items, calls, toolbar } = setup();
    toolbar.update(model({ chooserCurrent: true }));
    $("[data-workspace-menu-button]").click();
    const add = items().find((item) => item.dataset.workspaceAdd !== undefined)!;
    expect(add.getAttribute("aria-current")).toBe("page");
    add.click();
    expect(calls).toEqual(["add"]);
  });

  it("selects a theme, keeping the menu open and focus on the choice after the Shell re-renders", () => {
    const { $, items, calls, toolbar, menu } = setup();
    $("[data-workspace-menu-button]").click();
    const dark = items().find((item) => item.dataset.themePreference === "dark")!;
    dark.focus();
    dark.click();
    expect(calls).toEqual(["theme:dark"]);
    toolbar.update(model({ theme: "dark" }));
    expect(menu().hidden).toBe(false);
    const rendered = items().find((item) => item.dataset.themePreference === "dark")!;
    expect(rendered.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(rendered);
  });

  it("moves through menu items with the arrow keys and closes on Escape, returning focus to the chip", () => {
    const { $, items, menu } = setup();
    $("[data-workspace-menu-button]").click();
    const press = (key: string): void => { (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); };
    press("ArrowDown");
    expect(document.activeElement).toBe(items()[2]);
    press("End");
    expect(document.activeElement).toBe(items().at(-1));
    press("ArrowDown");
    expect(document.activeElement).toBe(items()[0]);
    press("Escape");
    expect(menu().hidden).toBe(true);
    expect(document.activeElement).toBe($("[data-workspace-menu-button]"));
  });

  it("disables Back at the first entry and Forward at the last, and goes Back and Forward otherwise", () => {
    const { $, calls, toolbar } = setup();
    $("[data-history-back]").click();
    $("[data-history-forward]").click();
    expect(calls).toEqual(["back", "forward"]);
    toolbar.update(model({ history: { entries: HISTORY, index: 0 } }));
    expect($("[data-history-back]").getAttribute("aria-disabled")).toBe("true");
    expect($("[data-history-forward]").hasAttribute("aria-disabled")).toBe(false);
    toolbar.update(model({ history: { entries: HISTORY, index: 3 } }));
    expect($("[data-history-back]").hasAttribute("aria-disabled")).toBe(false);
    expect($("[data-history-forward]").getAttribute("aria-disabled")).toBe("true");
    calls.length = 0;
    $("[data-history-forward]").click();
    toolbar.update(model({ history: { entries: [], index: -1 } }));
    $("[data-history-back]").click();
    expect(calls).toEqual([]);
  });

  it("shows the Back history on right-click: the current entry marked, then older entries", () => {
    const { $, items, menu, calls } = setup();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    $("[data-history-back]").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(menu().hidden).toBe(false);
    expect(menu().getAttribute("aria-label")).toBe("Back history");
    expect(items().map((item) => item.querySelector(".toolbar-menu__label")!.textContent)).toEqual(["One › Widget one", "One", "Home"]);
    expect(items()[0]!.getAttribute("aria-current")).toBe("true");
    expect(items()[0]!.textContent).toContain("Current");
    expect(items().slice(1).every((item) => !item.hasAttribute("aria-current"))).toBe(true);
    expect(items()[2]!.title).toBe("teamarness://shell/home");
    // Choosing the current entry only closes the list.
    items()[0]!.click();
    expect(calls).toEqual([]);
    $("[data-history-back]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    items()[2]!.click();
    expect(calls).toEqual(["go:0"]);
  });

  it("shows the Forward history on a long press and suppresses that press's click", () => {
    const { $, items, menu, calls, timers } = setup();
    const forward = $("[data-history-forward]");
    forward.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
    expect(menu().hidden).toBe(true);
    expect(timers.pending()).toBe(1);
    timers.fire();
    expect(menu().getAttribute("aria-label")).toBe("Forward history");
    expect(items().map((item) => item.dataset.historyIndex)).toEqual(["2", "3"]);
    forward.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    forward.click();
    expect(calls).toEqual([]);
    forward.click();
    expect(calls).toEqual(["forward"]);
    expect(HISTORY_LONG_PRESS_MS).toBe(450);
  });

  it("cancels the long press when the pointer is released early", () => {
    const { $, menu, timers } = setup();
    const back = $("[data-history-back]");
    back.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
    back.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    expect(timers.pending()).toBe(0);
    expect(menu().hidden).toBe(true);
  });

  it("opens no history list for a disabled button", () => {
    const { $, menu, toolbar } = setup();
    toolbar.update(model({ history: { entries: HISTORY, index: 0 } }));
    $("[data-history-back]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(menu().hidden).toBe(true);
  });

  it("enables Copy link and the gear from the model, and keeps disabled controls focusable with a reason", () => {
    const { $, calls, toolbar } = setup();
    $("[data-copy-link]").click();
    $("[data-workspace-settings]").click();
    expect(calls).toEqual(["copy", "settings"]);
    expect($("[data-copy-link]").getAttribute("aria-label")).toBe("Copy link");
    toolbar.update(model({ copyEnabled: false, settings: { enabled: false, current: false } }));
    expect($("[data-copy-link]").getAttribute("aria-disabled")).toBe("true");
    expect($("[data-copy-link]").getAttribute("aria-label")).toBe("No link to copy");
    $("[data-copy-link]").click();
    $("[data-workspace-settings]").click();
    expect(calls).toEqual(["copy", "settings"]);
    toolbar.update(model({ settings: { enabled: true, current: true } }));
    expect($("[data-workspace-settings]").getAttribute("aria-current")).toBe("page");
  });

  it("keeps the update slot and copy button across updates, and rebuilds after being cleared", () => {
    const { root, toolbar } = setup();
    const slot = toolbar.updateSlot();
    const copy = toolbar.copyButton();
    toolbar.update(model({ theme: "dark" }));
    expect(toolbar.updateSlot()).toBe(slot);
    expect(toolbar.copyButton()).toBe(copy);
    root.innerHTML = "";
    toolbar.update(model());
    expect(toolbar.updateSlot()).not.toBeNull();
    expect(toolbar.updateSlot()).not.toBe(slot);
  });

  it.each(["workspace", "back history", "forward history"] as const)("closes the %s menu on a press, focus or window blur outside it, without moving focus", (kind) => {
    const { $, menu } = setup();
    const outside = document.createElement("button");
    document.body.append(outside);
    const open = (): void => {
      if (kind === "workspace") $("[data-workspace-menu-button]").click();
      else $(kind === "back history" ? "[data-history-back]" : "[data-history-forward]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      expect(menu().hidden).toBe(false);
    };
    open();
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(menu().hidden).toBe(true);
    open();
    outside.focus();
    expect(menu().hidden).toBe(true);
    expect(document.activeElement).toBe(outside);
    open();
    // A click inside a Package frame reaches the Shell only as the window losing focus.
    window.dispatchEvent(new Event("blur"));
    expect(menu().hidden).toBe(true);
    expect($("[data-workspace-menu-button]").getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the menu open for presses and focus inside it, and still toggles from the chip", () => {
    const { $, menu, items } = setup();
    $("[data-workspace-menu-button]").click();
    items()[1]!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    items()[1]!.focus();
    expect(menu().hidden).toBe(false);
    $("[data-workspace-menu-button]").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    $("[data-workspace-menu-button]").click();
    expect(menu().hidden).toBe(true);
    expect(document.activeElement).toBe($("[data-workspace-menu-button]"));
  });

  it("stops listening for outside presses once disposed", () => {
    const { $, menu, toolbar } = setup();
    $("[data-workspace-menu-button]").click();
    toolbar.dispose();
    window.dispatchEvent(new Event("blur"));
    expect(menu().hidden).toBe(false);
  });
});

describe("Shell shortcuts", () => {
  function shortcuts(mac = false) {
    const calls: string[] = [];
    let dismissed = false;
    const frame = document.createElement("iframe");
    const mount = document.createElement("div");
    mount.append(frame);
    const field = document.createElement("input");
    const address = document.createElement("input");
    address.dataset.addressInput = "";
    const button = document.createElement("button");
    document.body.append(mount, field, address, button);
    const remove = installShellShortcuts(document, {
      back: () => { calls.push("back"); },
      forward: () => { calls.push("forward"); },
      focusAddress: () => { calls.push("address"); },
      selectWorkspace: (index) => { calls.push(`workspace:${index}`); },
      dismiss: () => { calls.push("dismiss"); return dismissed; },
    }, (element) => element !== null && mount.contains(element), mac);
    const press = (init: KeyboardEventInit, target: HTMLElement = button): KeyboardEvent => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event;
    };
    return { calls, frame, field, address, button, remove, press, setDismissed: (value: boolean) => { dismissed = value; } };
  }

  it("goes Back and Forward with Alt+arrows, focuses the address with Ctrl+L or Ctrl+K, and switches Workspaces with Ctrl+n", () => {
    const { calls, press, button, remove } = shortcuts();
    button.focus();
    expect(press({ key: "ArrowLeft", altKey: true }).defaultPrevented).toBe(true);
    press({ key: "ArrowRight", altKey: true });
    press({ key: "L", ctrlKey: true });
    expect(press({ key: "k", ctrlKey: true }).defaultPrevented).toBe(true);
    press({ key: "3", code: "Digit3", ctrlKey: true });
    press({ key: "9", code: "Digit9", ctrlKey: true });
    expect(calls).toEqual(["back", "forward", "address", "address", "workspace:2", "workspace:8"]);
    remove();
  });

  it("uses only ⌘L and ⌘K on macOS, leaving Ctrl+K and Ctrl+L to text fields", () => {
    const { calls, press, button, field, remove } = shortcuts(true);
    button.focus();
    expect(press({ key: "l", metaKey: true }).defaultPrevented).toBe(true);
    expect(press({ key: "k", metaKey: true }).defaultPrevented).toBe(true);
    expect(press({ key: "l", ctrlKey: true }).defaultPrevented).toBe(false);
    field.focus();
    // Ctrl+K is the macOS text field's "delete to end of line".
    expect(press({ key: "k", ctrlKey: true }, field).defaultPrevented).toBe(false);
    expect(press({ key: "k", metaKey: true }, field).defaultPrevented).toBe(true);
    expect(calls).toEqual(["address", "address", "address"]);
    remove();
  });

  it("ignores ⌘ for the address keys off macOS, and leaves Ctrl+K and Ctrl+L to other text fields", () => {
    const { calls, press, field, address, remove } = shortcuts();
    field.focus();
    expect(press({ key: "k", ctrlKey: true }, field).defaultPrevented).toBe(false);
    expect(press({ key: "l", ctrlKey: true }, field).defaultPrevented).toBe(false);
    expect(press({ key: "l", metaKey: true }, field).defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
    // The address bar's own field still re-selects its URL.
    address.focus();
    expect(press({ key: "l", ctrlKey: true }, address).defaultPrevented).toBe(true);
    expect(calls).toEqual(["address"]);
    remove();
  });

  it("detects macOS from the navigator platform, or the user agent when the platform is empty", () => {
    expect(isMacPlatform({ platform: "MacIntel", userAgent: "" } as Navigator)).toBe(true);
    expect(isMacPlatform({ platform: "", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" } as Navigator)).toBe(true);
    expect(isMacPlatform({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" } as Navigator)).toBe(false);
    expect(isMacPlatform({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" } as Navigator)).toBe(false);
    expect(isMacPlatform(undefined)).toBe(false);
  });

  it("leaves other modifier combinations and Ctrl+0 alone", () => {
    const { calls, press, button, remove } = shortcuts();
    button.focus();
    press({ key: "ArrowLeft", altKey: true, shiftKey: true });
    press({ key: "l", metaKey: true, shiftKey: true });
    press({ key: "k", ctrlKey: true, altKey: true });
    press({ key: "k" });
    press({ key: "0", code: "Digit0", ctrlKey: true });
    press({ key: "1", code: "Digit1", metaKey: true });
    expect(calls).toEqual([]);
    remove();
  });

  it("closes Shell menus on Escape only when one is open", () => {
    const { calls, press, button, remove, setDismissed } = shortcuts();
    button.focus();
    expect(press({ key: "Escape" }).defaultPrevented).toBe(false);
    setDismissed(true);
    expect(press({ key: "Escape" }).defaultPrevented).toBe(true);
    expect(calls).toEqual(["dismiss", "dismiss"]);
    remove();
  });

  it("is ignored while focus is inside a Package frame", () => {
    const { calls, press, frame, remove } = shortcuts();
    frame.focus();
    expect(document.activeElement).toBe(frame);
    for (const init of [{ key: "ArrowLeft", altKey: true }, { key: "l", metaKey: true }, { key: "1", code: "Digit1", ctrlKey: true }, { key: "Escape" }]) {
      expect(press(init, frame).defaultPrevented).toBe(false);
    }
    expect(calls).toEqual([]);
    remove();
  });

  it("leaves Alt+arrows to a focused text field, and stops listening once removed", () => {
    const { calls, press, field, address, remove } = shortcuts();
    field.focus();
    press({ key: "ArrowLeft", altKey: true }, field);
    address.focus();
    press({ key: "l", ctrlKey: true }, address);
    expect(calls).toEqual(["address"]);
    remove();
    press({ key: "l", ctrlKey: true }, address);
    expect(calls).toEqual(["address"]);
  });
});
