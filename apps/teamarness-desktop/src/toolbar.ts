import { copyButtonMarkup } from "@teamarness/package-ui-sdk";
import { AddressBar, entryLabel, escape, WORKSPACE_CHOOSER_TITLE, type AddressBarActions, type AddressBarModel } from "./address-bar";
import { dismissOnOutside } from "./outside-dismiss";
import type { HistoryView } from "./shell-navigation";
import type { ThemePreference } from "./theme";
import { THEME_OPTIONS } from "./theme-icons";

/** Long-pressing Back or Forward this long opens its history list. */
export const HISTORY_LONG_PRESS_MS = 450;
/** A history list shows at most this many entries, starting at the current one. */
export const HISTORY_MENU_LIMIT = 12;

export type ToolbarWorkspace = Readonly<{ name: string; current: boolean; unread: boolean }>;

export type ToolbarModel = Readonly<{
  workspaces: readonly ToolbarWorkspace[];
  /** The Workspace chooser (Join or create) is showing. */
  chooserCurrent: boolean;
  theme: ThemePreference;
  history: HistoryView;
  copyEnabled: boolean;
  /** Workspace settings can open (a Workspace is active), and whether it is showing. */
  settings: Readonly<{ enabled: boolean; current: boolean }>;
  address: AddressBarModel;
}>;

export type ToolbarActions = AddressBarActions & Readonly<{
  selectWorkspace(index: number): void;
  addWorkspace(): void;
  selectTheme(preference: ThemePreference): void;
  back(): void;
  forward(): void;
  goToHistory(index: number): void;
  copyLink(): void;
  openSettings(): void;
}>;

type ToolbarTimers = Readonly<{
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}>;

type OpenMenu = Readonly<{ kind: "workspace" }> | Readonly<{ kind: "history"; direction: "back" | "forward" }>;

const ICON = 'viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
const BACK_ICON = `<svg ${ICON}><path d="M12.5 4.5 7 10l5.5 5.5"/></svg>`;
const FORWARD_ICON = `<svg ${ICON}><path d="M7.5 4.5 13 10l-5.5 5.5"/></svg>`;
const CHEVRON_ICON = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true" focusable="false"><path d="m3 4.5 3 3 3-3"/></svg>';
const SETTINGS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
const THEME_NAMES: Readonly<Record<ThemePreference, string>> = { light: "Light", dark: "Dark", system: "Auto" };
const THEME_ORDER: readonly ThemePreference[] = ["light", "dark", "system"];

/**
 * The Shell toolbar, left to right: Workspace menu, Back and Forward, the address bar, Copy link,
 * Workspace settings, and the application update control. It renders Shell state it is given and
 * reports what the person chose; it owns only its open menus and the address bar's edit state.
 */
export class Toolbar {
  private model: ToolbarModel | null = null;
  private menu: OpenMenu | null = null;
  private addressBar: AddressBar | null = null;
  private pressTimer: unknown = null;
  private longPressed = false;
  private readonly timers: ToolbarTimers;
  private readonly stopOutside: () => void;

  public constructor(
    private readonly root: HTMLElement,
    private readonly actions: ToolbarActions,
    options: Readonly<{ timers?: ToolbarTimers }> = {},
  ) {
    this.timers = options.timers ?? { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); } };
    // The menu buttons toggle their own menus on click, so a press on one is not "outside".
    this.stopOutside = dismissOnOutside(
      root.ownerDocument,
      (target) => this.query("[data-toolbar-menu]")?.contains(target) === true
        || (target instanceof Element && target.closest("[data-menu-button]") !== null),
      () => this.menu !== null,
      () => { this.closeMenu(false); },
    );
  }

  public dispose(): void {
    this.stopOutside();
    this.cancelPress();
  }

  public update(model: ToolbarModel): void {
    this.model = model;
    this.ensureSkeleton();
    const current = model.workspaces.find(({ current }) => current);
    const otherUnread = model.workspaces.some(({ current, unread }) => unread && !current);
    const chip = this.query<HTMLButtonElement>("[data-workspace-menu-button]");
    if (chip) {
      chip.innerHTML = `<span class="toolbar-workspace__mark" aria-hidden="true">${escape(workspaceMark(current?.name ?? ""))}</span><span class="toolbar-workspace__name">${escape(current?.name ?? "Workspaces")}</span>${otherUnread ? '<span class="toolbar-unread" aria-hidden="true"></span>' : ""}${CHEVRON_ICON}`;
      const label = `Workspace: ${current?.name ?? "none"}${otherUnread ? ". Another Workspace has unread activity" : ""}`;
      chip.setAttribute("aria-label", label);
      chip.title = "Switch Workspace";
    }
    const { entries, index } = model.history;
    setDisabled(this.query("[data-history-back]"), index <= 0);
    setDisabled(this.query("[data-history-forward]"), index < 0 || index >= entries.length - 1);
    const copy = this.query("[data-copy-link]");
    if (copy) {
      // `aria-disabled` rather than `disabled` keeps the tooltip explaining why nothing can be copied.
      const name = model.copyEnabled ? "Copy link" : "No link to copy";
      setDisabled(copy, !model.copyEnabled);
      copy.setAttribute("aria-label", name);
      copy.title = name;
    }
    const settings = this.query("[data-workspace-settings]");
    if (settings) {
      setDisabled(settings, !model.settings.enabled);
      if (model.settings.current) settings.setAttribute("aria-current", "page"); else settings.removeAttribute("aria-current");
    }
    this.addressBar?.update(model.address);
    if (this.menu) this.renderMenu(false);
  }

  /** The global Copy link button, for its success indicator. */
  public copyButton(): HTMLElement | null { return this.query("[data-copy-link]"); }

  /** Where the application update control mounts, right of the gear. */
  public updateSlot(): HTMLElement | null { return this.query("[data-application-update-footer]"); }

  /** Announces a result politely, so an icon swap is not the only confirmation. */
  public announce(text: string): void {
    const live = this.query("[data-link-announcement]");
    if (live) live.textContent = text;
  }

  public focusAddress(): void { this.addressBar?.focus(); }

  /** Closes an open menu or the address launcher. Returns whether anything closed. */
  public dismiss(): boolean {
    if (this.menu) { this.closeMenu(true); return true; }
    return this.addressBar?.close() ?? false;
  }

  private query<T extends HTMLElement = HTMLElement>(selector: string): T | null {
    return this.root.querySelector<T>(selector);
  }

  /** Builds the toolbar once, and again if something cleared it (application Updating does). */
  private ensureSkeleton(): void {
    if (this.query("[data-toolbar-row]")) return;
    this.menu = null;
    this.root.innerHTML = `<div class="toolbar" data-toolbar-row>
      <button type="button" class="toolbar-workspace" data-workspace-menu-button data-menu-button aria-haspopup="menu" aria-expanded="false" aria-controls="shell-toolbar-menu"></button>
      <div class="toolbar-history">
        <button type="button" class="toolbar-button" data-history-back data-menu-button aria-label="Back" title="Back (Alt+←). Right-click or hold for history" aria-keyshortcuts="Alt+ArrowLeft">${BACK_ICON}</button>
        <button type="button" class="toolbar-button" data-history-forward data-menu-button aria-label="Forward" title="Forward (Alt+→). Right-click or hold for history" aria-keyshortcuts="Alt+ArrowRight">${FORWARD_ICON}</button>
      </div>
      <div class="toolbar-address" data-address-bar></div>
      <button type="button" class="toolbar-button toolbar-copy" data-copy-link>${copyButtonMarkup()}</button>
      <span class="visually-hidden" role="status" aria-live="polite" data-link-announcement></span>
      <button type="button" class="toolbar-button" data-workspace-settings aria-label="Workspace settings" title="Workspace settings">${SETTINGS_ICON}</button>
      <div class="application-update-footer toolbar-update" data-application-update-footer></div>
      <div class="toolbar-menu" id="shell-toolbar-menu" data-toolbar-menu role="menu" hidden></div>
    </div>`;
    this.addressBar = new AddressBar(this.query("[data-address-bar]")!, {
      openAddress: (input) => { this.actions.openAddress(input); },
      openPackage: (id) => { this.actions.openPackage(id); },
    });
    this.query("[data-workspace-menu-button]")!.addEventListener("click", () => {
      if (this.menu?.kind === "workspace") this.closeMenu(true); else this.openMenu({ kind: "workspace" });
    });
    this.bindHistoryButton("back");
    this.bindHistoryButton("forward");
    this.query("[data-copy-link]")!.addEventListener("click", () => {
      if (this.query("[data-copy-link]")?.getAttribute("aria-disabled") !== "true") this.actions.copyLink();
    });
    this.query("[data-workspace-settings]")!.addEventListener("click", () => {
      if (this.query("[data-workspace-settings]")?.getAttribute("aria-disabled") !== "true") this.actions.openSettings();
    });
    const menu = this.query("[data-toolbar-menu]")!;
    menu.addEventListener("click", (event) => { this.menuClick(event); });
    menu.addEventListener("keydown", (event) => { this.menuKeydown(event as KeyboardEvent); });
  }

  private bindHistoryButton(direction: "back" | "forward"): void {
    const button = this.query(direction === "back" ? "[data-history-back]" : "[data-history-forward]")!;
    const disabled = (): boolean => button.getAttribute("aria-disabled") === "true";
    button.addEventListener("click", () => {
      if (this.longPressed) { this.longPressed = false; return; }
      if (disabled()) return;
      this.closeMenu(false);
      if (direction === "back") this.actions.back(); else this.actions.forward();
    });
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (!disabled()) this.openMenu({ kind: "history", direction });
    });
    button.addEventListener("pointerdown", (event) => {
      if ((event as PointerEvent).button !== 0) return;
      this.longPressed = false;
      this.cancelPress();
      this.pressTimer = this.timers.setTimeout(() => {
        this.pressTimer = null;
        if (disabled()) return;
        this.longPressed = true;
        this.openMenu({ kind: "history", direction });
      }, HISTORY_LONG_PRESS_MS);
    });
    for (const type of ["pointerup", "pointerleave", "pointercancel"]) button.addEventListener(type, () => { this.cancelPress(); });
  }

  private cancelPress(): void {
    if (this.pressTimer !== null) this.timers.clearTimeout(this.pressTimer);
    this.pressTimer = null;
  }

  private openMenu(menu: OpenMenu): void {
    this.addressBar?.close();
    this.menu = menu;
    this.renderMenu(true);
  }

  private closeMenu(restoreFocus: boolean): void {
    const menu = this.menu;
    if (!menu) return;
    this.menu = null;
    const element = this.query("[data-toolbar-menu]");
    if (element) { element.hidden = true; element.innerHTML = ""; }
    this.query("[data-workspace-menu-button]")?.setAttribute("aria-expanded", "false");
    if (restoreFocus) this.menuButton(menu)?.focus();
  }

  private menuButton(menu: OpenMenu): HTMLElement | null {
    return this.query(menu.kind === "workspace" ? "[data-workspace-menu-button]"
      : menu.direction === "back" ? "[data-history-back]" : "[data-history-forward]");
  }

  /** Renders the open menu. A re-render keeps focus on the same item; opening focuses the first useful one. */
  private renderMenu(opening: boolean): void {
    const element = this.query("[data-toolbar-menu]");
    const menu = this.menu;
    const model = this.model;
    if (!element || !menu || !model) return;
    const focusedKey = (element.ownerDocument.activeElement as HTMLElement | null)?.closest?.("[data-toolbar-menu]") === element
      ? (element.ownerDocument.activeElement as HTMLElement).dataset.menuKey
      : undefined;
    if (menu.kind === "workspace") {
      element.setAttribute("aria-label", "Workspaces");
      element.innerHTML = renderWorkspaceMenu(model);
    } else {
      const html = renderHistoryMenu(model.history, menu.direction);
      if (!html) { this.closeMenu(false); return; }
      element.setAttribute("aria-label", menu.direction === "back" ? "Back history" : "Forward history");
      element.innerHTML = html;
    }
    const anchor = this.menuButton(menu);
    element.dataset.anchor = menu.kind === "workspace" ? "workspace" : menu.direction;
    element.hidden = false;
    this.query("[data-workspace-menu-button]")?.setAttribute("aria-expanded", String(menu.kind === "workspace"));
    if (anchor && typeof anchor.offsetLeft === "number") element.style.left = `${anchor.offsetLeft}px`;
    const items = menuItems(element);
    const target = focusedKey !== undefined
      ? items.find((item) => item.dataset.menuKey === focusedKey)
      : opening ? (items.find((item) => item.getAttribute("aria-checked") !== "true" && item.getAttribute("aria-current") === null) ?? items[0]) : undefined;
    target?.focus();
  }

  private menuClick(event: Event): void {
    const item = (event.target as Element | null)?.closest<HTMLElement>("[data-menu-key]");
    const model = this.model;
    if (!item || !model) return;
    const { workspaceIndex, workspaceAdd, themePreference, historyIndex } = item.dataset;
    if (workspaceIndex !== undefined) {
      this.closeMenu(true);
      // The Shell decides what choosing the current Workspace means (from the chooser, it returns to it).
      this.actions.selectWorkspace(Number(workspaceIndex));
    } else if (workspaceAdd !== undefined) {
      this.closeMenu(false);
      this.actions.addWorkspace();
    } else if (themePreference !== undefined && isThemePreference(themePreference)) {
      // The menu stays open so the person sees the theme change; focus stays on the choice.
      this.actions.selectTheme(themePreference);
    } else if (historyIndex !== undefined) {
      this.closeMenu(true);
      if (item.getAttribute("aria-current") === null) this.actions.goToHistory(Number(historyIndex));
    }
  }

  private menuKeydown(event: KeyboardEvent): void {
    const element = this.query("[data-toolbar-menu]");
    if (!element) return;
    const items = menuItems(element);
    const index = items.indexOf(element.ownerDocument.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown") next = items[(index + 1) % items.length];
    else if (event.key === "ArrowUp") next = items[index <= 0 ? items.length - 1 : index - 1];
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items.at(-1);
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.closeMenu(true); return; }
    else if (event.key === "Tab") { this.closeMenu(false); return; }
    if (next) { event.preventDefault(); next.focus(); }
  }
}

function renderWorkspaceMenu(model: ToolbarModel): string {
  const workspaces = model.workspaces.map((workspace, index) => {
    const unread = workspace.unread && !workspace.current
      ? '<span class="toolbar-unread" aria-hidden="true"></span><span class="visually-hidden">, unread</span>' : "";
    const hint = index < 9 ? `<span class="toolbar-menu__hint" aria-hidden="true">Ctrl+${index + 1}</span>` : "";
    const shortcut = index < 9 ? ` aria-keyshortcuts="Control+${index + 1}"` : "";
    return `<button type="button" class="toolbar-menu__item" role="menuitemradio" aria-checked="${workspace.current}" tabindex="-1" data-menu-key="workspace-${index}" data-workspace-index="${index}"${shortcut}><span class="toolbar-workspace__mark" aria-hidden="true">${escape(workspaceMark(workspace.name))}</span><span class="toolbar-menu__label">${escape(workspace.name)}${unread}</span>${hint}</button>`;
  }).join("");
  const add = `<button type="button" class="toolbar-menu__item" role="menuitem" tabindex="-1" data-menu-key="workspace-add" data-workspace-add${model.chooserCurrent ? ' aria-current="page"' : ""}><span class="toolbar-workspace__mark toolbar-workspace__mark--add" aria-hidden="true">+</span><span class="toolbar-menu__label">${WORKSPACE_CHOOSER_TITLE}</span></button>`;
  const themes = THEME_ORDER.map((preference) => {
    const icon = THEME_OPTIONS.find((option) => option.preference === preference)?.icon ?? "";
    return `<button type="button" class="toolbar-theme" role="menuitemradio" aria-checked="${model.theme === preference}" tabindex="-1" data-menu-key="theme-${preference}" data-theme-preference="${preference}" title="${THEME_NAMES[preference]} theme">${icon}<span>${THEME_NAMES[preference]}</span></button>`;
  }).join("");
  return `${workspaces ? `<div role="group" aria-label="Workspaces">${workspaces}</div>` : ""}${add}<div class="toolbar-menu__separator" role="separator"></div><div class="toolbar-menu__section" id="shell-toolbar-theme" aria-hidden="true">Theme</div><div class="toolbar-theme-row" role="group" aria-labelledby="shell-toolbar-theme">${themes}</div>`;
}

/** Back lists the current entry and those before it, newest first; Forward lists the current entry and those after it. */
function renderHistoryMenu(history: HistoryView, direction: "back" | "forward"): string {
  const indexes: number[] = [];
  const step = direction === "back" ? -1 : 1;
  for (let index = history.index; index >= 0 && index < history.entries.length && indexes.length < HISTORY_MENU_LIMIT; index += step) indexes.push(index);
  if (indexes.length <= 1) return "";
  return indexes.map((index) => {
    const entry = history.entries[index]!;
    const current = index === history.index;
    return `<button type="button" class="toolbar-menu__item" role="menuitem" tabindex="-1" data-menu-key="history-${index}" data-history-index="${index}" title="${escape(entry.address)}"${current ? ' aria-current="true"' : ""}><span class="toolbar-menu__label">${escape(entryLabel(entry))}</span>${current ? '<span class="toolbar-menu__hint">Current</span>' : ""}</button>`;
  }).join("");
}

function menuItems(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>("[data-menu-key]")];
}

function setDisabled(element: HTMLElement | null, disabled: boolean): void {
  if (!element) return;
  if (disabled) element.setAttribute("aria-disabled", "true"); else element.removeAttribute("aria-disabled");
}

function isThemePreference(value: string): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function workspaceMark(name: string): string {
  return name.trim().slice(0, 2).toLocaleUpperCase() || "W";
}

export type ShellShortcuts = Readonly<{
  back(): void;
  forward(): void;
  focusAddress(): void;
  /** Ctrl+1 to Ctrl+9 choose the Workspace at that position. */
  selectWorkspace(index: number): void;
  /** Esc: close whatever Shell menu is open. Returns whether something closed. */
  dismiss(): boolean;
}>;

/**
 * Shell-scoped keyboard shortcuts. They act only while focus is in the Shell document: a focused
 * Package frame keeps its own keys, and `insidePackage` lets the Shell say where frames live.
 * ⌘L and ⌘K also reach the Shell from inside a frame through the macOS Go menu, which
 * `Shell.focusAddressFromMenu` handles. `mac` picks the address keys: ⌘ on macOS, where Ctrl+K
 * is a text field's "delete to end of line", and Ctrl elsewhere.
 */
export function installShellShortcuts(
  target: Document,
  shortcuts: ShellShortcuts,
  insidePackage: (element: Element | null) => boolean,
  mac: boolean = isMacPlatform(target.defaultView?.navigator),
): () => void {
  const listener = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || insidePackage(target.activeElement)) return;
    const digit = /^Digit([1-9])$/u.exec(event.code)?.[1] ?? (/^[1-9]$/u.test(event.key) ? event.key : null);
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      // In a text field Alt+arrow moves by word, so it stays with the field.
      if (editable(event.target)) return;
      event.preventDefault();
      if (event.key === "ArrowLeft") shortcuts.back(); else shortcuts.forward();
    } else if (addressKey(event, mac)) {
      // Preventing the default also stops WebKit offering the key to the Go menu.
      event.preventDefault();
      shortcuts.focusAddress();
    } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && digit !== null) {
      event.preventDefault();
      shortcuts.selectWorkspace(Number(digit) - 1);
    } else if (event.key === "Escape" && shortcuts.dismiss()) {
      event.preventDefault();
    }
  };
  target.addEventListener("keydown", listener);
  return () => { target.removeEventListener("keydown", listener); };
}

/** ⌘L or Ctrl+L, the browser's location key, and ⌘K or Ctrl+K, the common "go to" key. */
const ADDRESS_KEYS: ReadonlySet<string> = new Set(["l", "k"]);

/**
 * ⌘L or ⌘K on macOS. Elsewhere Ctrl+L or Ctrl+K, except in a text field other than the address
 * bar's own, which keeps its Ctrl keys.
 */
function addressKey(event: KeyboardEvent, mac: boolean): boolean {
  if (event.altKey || event.shiftKey || !ADDRESS_KEYS.has(event.key.toLowerCase())) return false;
  if (mac) return event.metaKey && !event.ctrlKey;
  if (!event.ctrlKey || event.metaKey) return false;
  return !editable(event.target) || (event.target as Element).matches("[data-address-input]");
}

/** Whether the Shell runs on macOS, from the navigator's platform or, when that is empty, its user agent. */
export function isMacPlatform(navigator: Navigator | undefined): boolean {
  if (!navigator) return false;
  return /Mac/u.test(navigator.platform || navigator.userAgent);
}

function editable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.matches("input, textarea, select, [contenteditable]:not([contenteditable=\"false\"])");
}
