// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { AddressBar, type AddressBarModel } from "./address-bar";

const WIDGET = "cloudless://com.example.one.team/widgets/one";

function model(overrides: Partial<AddressBarModel> = {}): AddressBarModel {
  return {
    location: { address: WIDGET, title: "One", detail: "Widget one", tier: "team", icon: "package" },
    packages: [
      { id: "2", name: "Zed notes", tier: "personal" },
      { id: "0", name: "Backlog", tier: "team" },
      { id: "1", name: "Documents", tier: "team" },
    ],
    workspacePages: true,
    recent: [
      { address: "cloudless://shell/settings", label: "Workspace settings", packageName: null, tier: null },
      { address: WIDGET, label: "Widget one", packageName: "One", tier: "team" },
    ],
    ...overrides,
  };
}

function setup(overrides: Partial<AddressBarModel> = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const openAddress = vi.fn();
  const openPackage = vi.fn();
  const bar = new AddressBar(root, { openAddress, openPackage });
  bar.update(model(overrides));
  const input = root.querySelector<HTMLInputElement>('[role="combobox"]')!;
  const options = (): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('[role="option"]')];
  const labels = (): string[] => options().map((option) => option.querySelector("span > span")!.textContent!);
  const key = (name: string): void => { input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); };
  const type = (value: string): void => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
  return { root, bar, input, options, labels, key, type, openAddress, openPackage };
}

afterEach(() => { document.body.innerHTML = ""; });

describe("Address bar", () => {
  it("shows the location at rest: icon, Package name, resource, tier and the muted URL", () => {
    const { root, input } = setup();
    const display = root.querySelector("[data-address-display]")!;
    expect(display.getAttribute("aria-hidden")).toBe("true");
    expect(display.querySelector(".address-bar__title")!.textContent).toBe("One");
    expect(display.querySelector(".address-bar__detail")!.textContent).toBe("Widget one");
    expect(display.querySelector(".tier-tag")!.textContent).toBe("Team");
    expect(display.querySelector(".address-bar__url")!.textContent).toBe(WIDGET);
    expect(display.querySelector(".address-bar__icon svg")).not.toBeNull();
    expect(input.value).toBe(WIDGET);
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector<HTMLElement>("[data-address-popup]")!.hidden).toBe(true);
  });

  it("shows a page without an address as its title only", () => {
    const { root, input } = setup({ location: { address: null, title: "Join or create a Workspace", detail: null, tier: null, icon: "workspaces" } });
    expect(root.querySelector(".address-bar__url")).toBeNull();
    expect(root.querySelector(".tier-tag")).toBeNull();
    expect(input.value).toBe("");
  });

  it("on focus selects the raw URL and lists Open (Team then Personal, each alphabetical), Workspace and Recent", () => {
    const { root, input, labels } = setup({ packages: [...model().packages, { id: "3", name: "Archive", tier: "personal" }] });
    input.focus();
    expect(root.classList.contains("is-editing")).toBe(true);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(WIDGET.length);
    expect([...root.querySelectorAll(".address-bar__section")].map((section) => section.textContent)).toEqual(["Open", "Workspace", "Recent"]);
    expect(labels()).toEqual(["Backlog", "Documents", "Archive", "Zed notes", "Home", "Workspace settings", "Members", "Packages", "Workspace settings", "One › Widget one"]);
    expect(root.querySelector(".address-bar__group--open .tier-tag")).toBeNull();
    const open = [...root.querySelectorAll<HTMLElement>(".address-bar__group--open [role=\"option\"]")];
    expect(open.map((option) => option.getAttribute("aria-label"))).toEqual(["Backlog, Team Package", "Documents, Team Package", "Archive, Personal Package", "Zed notes, Personal Package"]);
    expect(open.map((option) => option.querySelector(".address-bar__icon--personal") !== null)).toEqual([false, false, true, true]);
    expect(open.map((option) => option.classList.contains("address-bar__option--tier-start"))).toEqual([false, false, true, false]);
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("keeps the whole URL selected after the click that focuses it, and places a caret on a later click", () => {
    const { input } = setup();
    const mouse = (type: string, clientX = 40): MouseEvent => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY: 10 });
      input.dispatchEvent(event);
      return event;
    };
    // The engine's mousedown default focuses the input, which selects the URL; WebKit then
    // collapses that to a caret as mouseup's default action unless mouseup is cancelled.
    mouse("mousedown");
    input.focus();
    input.setSelectionRange(5, 5);
    expect(mouse("mouseup", 42).defaultPrevented).toBe(true);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, WIDGET.length]);

    mouse("mousedown");
    input.setSelectionRange(7, 7);
    expect(mouse("mouseup").defaultPrevented).toBe(false);
    expect([input.selectionStart, input.selectionEnd]).toEqual([7, 7]);
  });

  it("keeps a range the person dragged out on the focusing click", () => {
    const { input } = setup();
    input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 10 }));
    input.focus();
    input.setSelectionRange(2, 9);
    const up = new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 10 });
    input.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(false);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 9]);
  });

  it("lists only the Packages it is given, so hidden Packages stay out", () => {
    const { input, labels } = setup({ packages: [{ id: "1", name: "Documents", tier: "team" }] });
    input.focus();
    expect(labels()).not.toContain("Backlog");
    expect(labels()).toContain("Documents");
  });

  it("filters Packages, Workspace pages and Recent as the person types", () => {
    const { input, labels, root } = setup();
    input.focus();
    const typeValue = (value: string): void => { input.value = value; input.dispatchEvent(new Event("input")); };
    typeValue("doc");
    expect(labels()).toEqual(["Documents"]);
    typeValue("settings");
    expect(labels()).toEqual(["Workspace settings", "Members", "Packages", "Workspace settings"]);
    typeValue("zzz");
    expect(labels()).toEqual([]);
    expect(root.querySelector(".address-bar__empty")!.textContent).toBe("No matches");
  });

  it("pastes only the URL of a Markdown or angle-bracket link", () => {
    const { input, labels } = setup();
    input.focus();
    input.value = "";
    const other = "cloudless://com.example.one.team/widgets/two";
    for (const pasted of [`[Widget two](${other})`, `<${other}>`]) {
      input.value = "";
      const event = new Event("paste", { cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", { value: { getData: () => pasted } });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(input.value).toBe(other);
    }
    expect(labels()).toEqual(["Open this link"]);
  });

  it("leaves a plain pasted URL to the browser", () => {
    const { input } = setup();
    input.focus();
    const event = new Event("paste", { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", { value: { getData: () => WIDGET } });
    input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("opens a typed or pasted link on Enter, unwrapping Markdown", () => {
    const { input, type, key, openAddress, root } = setup();
    input.focus();
    type(`[Shell](cloudless://shell/settings/members)`);
    key("Enter");
    expect(openAddress).toHaveBeenCalledExactlyOnceWith("cloudless://shell/settings/members");
    expect(root.classList.contains("is-editing")).toBe(false);
    expect(input.value).toBe(WIDGET);
  });

  it("passes a malformed cloudless link to the Shell, which explains the failure like a followed link", () => {
    const { input, type, key, openAddress } = setup();
    input.focus();
    type("cloudless://shell/nowhere");
    key("Enter");
    expect(openAddress).toHaveBeenCalledExactlyOnceWith("cloudless://shell/nowhere");
  });

  it("opens the active row on Enter: a Package by its key, a page by its address", () => {
    const { input, type, key, openAddress, openPackage } = setup();
    input.focus();
    type("doc");
    key("Enter");
    expect(openPackage).toHaveBeenCalledExactlyOnceWith("1");
    input.focus();
    type("members");
    key("Enter");
    expect(openAddress).toHaveBeenCalledExactlyOnceWith("cloudless://shell/settings/members");
  });

  it("opens each Workspace page at its canonical Shell address", () => {
    const { input, options, labels, openAddress } = setup({ packages: [], recent: [] });
    input.focus();
    expect(labels()).toEqual(["Home", "Workspace settings", "Members", "Packages"]);
    for (const index of [0, 1, 2, 3]) {
      input.focus();
      options()[index]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }
    expect(openAddress.mock.calls.map(([address]) => address)).toEqual([
      "cloudless://shell/home",
      "cloudless://shell/settings",
      "cloudless://shell/settings/members",
      "cloudless://shell/settings/packages",
    ]);
  });

  it("opens a row on click", () => {
    const { input, options, openPackage } = setup();
    input.focus();
    options()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(openPackage).toHaveBeenCalledExactlyOnceWith("0");
  });

  it("shows an inline error for input that is neither a link nor a match, and clears it on typing", () => {
    const { input, type, key, root, openAddress, openPackage } = setup();
    input.focus();
    type("zzz");
    key("Enter");
    const error = root.querySelector<HTMLElement>("[data-address-error]")!;
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("No Package or page matches");
    type("https://example.com/");
    key("Enter");
    expect(error.textContent).toContain("cloudless:// link");
    type("doc");
    expect(error.hidden).toBe(true);
    expect(openAddress).not.toHaveBeenCalled();
    expect(openPackage).not.toHaveBeenCalled();
  });

  it("does nothing on Enter with the URL unchanged and no row chosen", () => {
    const { input, key, openAddress, openPackage, root } = setup();
    input.focus();
    key("Enter");
    expect(openAddress).not.toHaveBeenCalled();
    expect(openPackage).not.toHaveBeenCalled();
    expect(root.classList.contains("is-editing")).toBe(false);
  });

  it("moves the active option with the arrow keys and exposes it through aria-activedescendant", () => {
    const { input, key, options } = setup();
    input.focus();
    key("ArrowDown");
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[0]!.id);
    expect(options()[0]!.getAttribute("aria-selected")).toBe("true");
    key("ArrowDown");
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[1]!.id);
    key("ArrowUp");
    key("ArrowUp");
    // Up from the first option wraps to the last.
    expect(input.getAttribute("aria-activedescendant")).toBe(options().at(-1)!.id);
    expect(options().filter((option) => option.getAttribute("aria-selected") === "true")).toHaveLength(1);
    expect(input.getAttribute("aria-controls")).toBe(options()[0]!.closest('[role="listbox"]')!.id);
  });

  it("closes the list on Escape and restores the URL, keeping focus", () => {
    const { input, type, key, root } = setup();
    input.focus();
    type("doc");
    key("Escape");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector<HTMLElement>("[data-address-popup]")!.hidden).toBe(true);
    expect(input.value).toBe(WIDGET);
    expect(document.activeElement).toBe(input);
    key("ArrowDown");
    expect(input.getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps what the person typed when the Shell updates the location mid-edit", () => {
    const { bar, input, type, labels } = setup();
    input.focus();
    type("doc");
    bar.update(model({ location: { address: "cloudless://shell/home", title: "Home", detail: null, tier: null, icon: "home" } }));
    expect(input.value).toBe("doc");
    expect(labels()).toEqual(["Documents"]);
    input.blur();
    expect(input.value).toBe("cloudless://shell/home");
  });

  it("focuses with the URL selected from the Shell shortcut, and hides Workspace pages without a Workspace", () => {
    const { bar, input, labels } = setup({ workspacePages: false, packages: [], recent: [] });
    bar.focus();
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe(WIDGET.length);
    expect(labels()).toEqual([]);
    expect(bar.isOpen()).toBe(true);
    expect(bar.close()).toBe(true);
    expect(bar.close()).toBe(false);
  });
});
