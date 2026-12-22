import type { PackageTier } from "@cloudless/package-ui-sdk";
import { formatShellAddress, shellAddressLabel, unwrapLinkInput, type ShellAddress } from "./shell-address";
import type { NavigationEntry } from "./shell-navigation";

/**
 * Where the Shell is, as the address bar shows it at rest. `address` is the same canonical URL
 * Copy link produces, or `null` for a page with no address (the Workspace chooser).
 */
export type AddressLocation = Readonly<{
  address: string | null;
  /** The Package name or Shell page name, shown first. */
  title: string;
  /** The resource label or page tab, shown after the title. */
  detail: string | null;
  tier: PackageTier | null;
  icon: AddressIcon;
}>;

/** The Workspace chooser's name: its page heading, its title in the address bar and its Workspace menu item. */
export const WORKSPACE_CHOOSER_TITLE = "Join or create a Workspace";

export type AddressIcon = "package" | "home" | "settings" | "members" | "workspaces" | "link" | "recent" | "team" | "personal";

/** A visible Package the launcher can open. `id` is the Shell's own key for it. */
export type LauncherPackage = Readonly<{ id: string; name: string; tier: PackageTier }>;

export type AddressBarModel = Readonly<{
  location: AddressLocation;
  /** Visible Packages, already filtered by the Installation's visibility setting. */
  packages: readonly LauncherPackage[];
  /** Whether the Workspace pages (Home, settings, Members, Packages) can be opened. */
  workspacePages: boolean;
  recent: readonly NavigationEntry[];
}>;

export type AddressBarActions = Readonly<{
  /** Opens a pasted or typed link, or a launcher row's address, as a followed link. */
  openAddress(input: string): void;
  openPackage(id: string): void;
}>;

type RowAction = Readonly<{ kind: "address"; address: string }> | Readonly<{ kind: "package"; id: string }>;
type Row = Readonly<{
  section: "link" | "open" | "workspace" | "recent";
  label: string;
  detail: string | null;
  tier: PackageTier | null;
  icon: AddressIcon;
  url: boolean;
  action: RowAction;
}>;

const SECTION_LABELS: Readonly<Record<Row["section"], string>> = { link: "Open link", open: "Open", workspace: "Workspace", recent: "Recent" };
const LISTBOX_ID = "shell-address-listbox";
/** A focusing press that moves further than this is a drag that selects text, not a click. */
const CLICK_SLOP_PX = 4;
const OPTION_PREFIX = "shell-address-option-";
const NOT_A_LINK = "Paste or type a cloudless:// link, or choose a Package or page from the list.";
const NO_MATCH = "No Package or page matches. Paste a cloudless:// link to open it.";

const SVG = 'viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
export const ADDRESS_ICONS: Readonly<Record<AddressIcon, string>> = {
  package: `<svg ${SVG}><path d="M2.5 4.5 8 2l5.5 2.5v7L8 14l-5.5-2.5z"/><path d="M2.5 4.5 8 7l5.5-2.5M8 7v7"/></svg>`,
  home: `<svg ${SVG}><path d="M2 7.5 8 2.5l6 5V14H2z"/><path d="M6.5 14v-4h3v4"/></svg>`,
  settings: `<svg ${SVG}><circle cx="8" cy="8" r="2"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M3.4 12.6l1.3-1.3M11.3 4.7l1.3-1.3"/></svg>`,
  members: `<svg ${SVG}><circle cx="6" cy="5.5" r="2.3"/><path d="M1.8 13.5c.5-2.5 2.2-3.6 4.2-3.6s3.7 1.1 4.2 3.6"/><circle cx="11.5" cy="6" r="1.8"/><path d="M11 9.8c1.7 0 2.9.9 3.3 3"/></svg>`,
  workspaces: `<svg ${SVG}><rect x="2" y="2" width="5" height="5"/><rect x="9" y="2" width="5" height="5"/><rect x="2" y="9" width="5" height="5"/><path d="M11.5 9v5M9 11.5h5"/></svg>`,
  link: `<svg ${SVG}><path d="M6.5 9.5 9.5 6.5M7 4.5 8.5 3a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5 7.5 13A2.5 2.5 0 0 1 4 9.5L5.5 8"/></svg>`,
  recent: `<svg ${SVG}><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.5"/></svg>`,
  team: `<svg ${SVG}><circle cx="6" cy="5.5" r="2.3"/><path d="M1.8 13.5c.5-2.5 2.2-3.6 4.2-3.6s3.7 1.1 4.2 3.6"/><circle cx="11.5" cy="6" r="1.8"/><path d="M11 9.8c1.7 0 2.9.9 3.3 3"/></svg>`,
  personal: `<svg ${SVG}><circle cx="8" cy="5" r="2.6"/><path d="M3 14c.6-3 2.6-4.4 5-4.4s4.4 1.4 5 4.4"/></svg>`,
};

/** The Workspace pages, named and addressed exactly as the address bar and Copy link name them. */
const WORKSPACE_PAGES: readonly Readonly<{ label: string; detail: string; address: string; icon: AddressIcon }>[] = ([
  [{ page: "home" }, "This Workspace's home", "home"],
  [{ page: "settings", tab: "general" }, "Workspace name and your name", "settings"],
  [{ page: "settings", tab: "members" }, "Workspace settings", "members"],
  [{ page: "settings", tab: "packages" }, "Workspace settings", "package"],
] as const satisfies readonly (readonly [ShellAddress, string, AddressIcon])[])
  .map(([address, detail, icon]) => ({ label: shellAddressLabel(address), detail, address: formatShellAddress(address), icon }));

/**
 * The Shell's address bar: an ARIA combobox with a listbox popup. At rest it shows where the Shell
 * is; focused, it shows the raw URL selected plus a launcher of visible Packages, Workspace pages
 * and Recent. Typing filters the launcher; a pasted Markdown or angle-bracket link leaves only its
 * URL; Enter opens a link or the active row, or explains why it cannot. It reads no Package state.
 */
export class AddressBar {
  private model: AddressBarModel | null = null;
  private rows: readonly Row[] = [];
  private active = -1;
  private open = false;
  private error: string | null = null;
  /** Where the press that focuses the input went down, while it is under way. */
  private focusingPress: Readonly<{ x: number; y: number }> | null = null;
  private readonly input: HTMLInputElement;
  private readonly display: HTMLElement;
  private readonly popup: HTMLElement;
  private readonly listbox: HTMLElement;
  private readonly errorSlot: HTMLElement;

  public constructor(private readonly root: HTMLElement, private readonly actions: AddressBarActions) {
    root.classList.add("address-bar");
    root.innerHTML = `<div class="address-bar__display" data-address-display aria-hidden="true"></div>
      <input class="address-bar__input" data-address-input type="text" role="combobox" aria-label="Address" aria-autocomplete="list" aria-expanded="false" aria-controls="${LISTBOX_ID}" autocomplete="off" autocapitalize="off" spellcheck="false">
      <div class="address-bar__popup" data-address-popup hidden><p class="address-bar__error" data-address-error role="alert" hidden></p><div id="${LISTBOX_ID}" class="address-bar__listbox" role="listbox" aria-label="Open in this Workspace"></div><p class="address-bar__hint">Paste a <code>cloudless://</code> link or a copied Markdown link, then press Enter. Use ↑ and ↓ to choose.</p></div>`;
    this.input = root.querySelector<HTMLInputElement>("[data-address-input]")!;
    this.display = root.querySelector<HTMLElement>("[data-address-display]")!;
    this.popup = root.querySelector<HTMLElement>("[data-address-popup]")!;
    this.listbox = root.querySelector<HTMLElement>(`#${LISTBOX_ID}`)!;
    this.errorSlot = root.querySelector<HTMLElement>("[data-address-error]")!;
    // The click that focuses the input selects the whole URL, like a browser's address bar.
    // WebKit collapses the selection focus made to a caret as mouseup's default action, so that
    // click's mouseup is cancelled; a drag keeps the range it made. Later clicks in the focused
    // text place the caret as usual.
    this.input.addEventListener("mousedown", (event) => {
      this.focusingPress = this.editing() ? null : { x: event.clientX, y: event.clientY };
    });
    this.input.addEventListener("mouseup", (event) => {
      const press = this.focusingPress;
      this.focusingPress = null;
      if (!press || !this.editing()) return;
      if (Math.abs(event.clientX - press.x) > CLICK_SLOP_PX || Math.abs(event.clientY - press.y) > CLICK_SLOP_PX) return;
      event.preventDefault();
      this.input.select();
    });
    this.input.addEventListener("focus", () => { this.startEditing(); });
    this.input.addEventListener("blur", () => { this.stopEditing(); });
    this.input.addEventListener("input", () => { this.filterChanged(); });
    this.input.addEventListener("paste", (event) => { this.paste(event as ClipboardEvent); });
    this.input.addEventListener("keydown", (event) => { this.keydown(event as KeyboardEvent); });
    // Choosing a row keeps focus in the input (WebKit does not focus clicked elements anyway).
    this.listbox.addEventListener("mousedown", (event) => { event.preventDefault(); });
    this.listbox.addEventListener("click", (event) => {
      const option = (event.target as Element | null)?.closest<HTMLElement>("[data-address-row]");
      const row = option ? this.rows[Number(option.dataset.addressRow)] : undefined;
      if (row) this.activate(row);
    });
  }

  public update(model: AddressBarModel): void {
    this.model = model;
    const { location } = model;
    const detail = location.detail ? `<span class="address-bar__separator">›</span><span class="address-bar__detail">${escape(location.detail)}</span>` : "";
    this.display.innerHTML = `<span class="address-bar__icon${location.tier ? ` address-bar__icon--${location.tier}` : ""}">${ADDRESS_ICONS[location.icon]}</span><span class="address-bar__title">${escape(location.title)}</span>${detail}${tierTag(location.tier)}${location.address ? `<span class="address-bar__url">${escape(location.address)}</span>` : ""}`;
    this.input.title = location.address ?? location.title;
    if (!this.editing()) this.input.value = location.address ?? "";
    if (this.open) this.renderRows();
  }

  /** ⌘L or Ctrl+L: focus the address with its URL selected and the launcher open. */
  public focus(): void {
    if (this.editing()) { this.input.select(); this.openPopup(); return; }
    this.input.focus();
  }

  /** Closes the launcher. Returns whether it was open. */
  public close(): boolean {
    if (!this.open) return false;
    this.closePopup();
    return true;
  }

  public isOpen(): boolean { return this.open; }

  private editing(): boolean { return this.root.classList.contains("is-editing"); }

  private startEditing(): void {
    this.root.classList.add("is-editing");
    this.input.value = this.model?.location.address ?? "";
    this.input.select();
    this.openPopup();
  }

  private stopEditing(): void {
    this.root.classList.remove("is-editing");
    this.closePopup();
    this.input.value = this.model?.location.address ?? "";
  }

  private openPopup(): void {
    this.open = true;
    this.error = null;
    this.active = -1;
    this.renderRows();
  }

  private closePopup(): void {
    this.open = false;
    this.error = null;
    this.active = -1;
    this.popup.hidden = true;
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
  }

  /** The text the person typed, or "" while the input still shows the current URL. */
  private query(): string {
    const value = this.input.value.trim();
    return value === (this.model?.location.address ?? "") ? "" : value;
  }

  private filterChanged(): void {
    this.error = null;
    if (!this.open) { this.open = true; }
    // A filter makes its first match the Enter target; an empty one leaves Enter on nothing.
    this.active = this.query() ? 0 : -1;
    this.renderRows();
  }

  private paste(event: ClipboardEvent): void {
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    const url = unwrapLinkInput(text);
    if (url === text.trim()) return;
    // Insert only the address, never the Markdown or angle-bracket wrapper.
    event.preventDefault();
    const start = this.input.selectionStart ?? 0;
    const end = this.input.selectionEnd ?? this.input.value.length;
    this.input.value = `${this.input.value.slice(0, start)}${url}${this.input.value.slice(end)}`;
    const caret = start + url.length;
    this.input.setSelectionRange(caret, caret);
    this.filterChanged();
  }

  private keydown(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!this.open) { this.openPopup(); return; }
      const count = this.rows.length;
      if (count === 0) return;
      this.active = event.key === "ArrowDown"
        ? (this.active + 1) % count
        : (this.active <= 0 ? count - 1 : this.active - 1);
      this.renderRows();
    } else if (event.key === "Enter") {
      event.preventDefault();
      this.submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      // Escape closes the list and puts the current URL back; the input keeps focus.
      this.input.value = this.model?.location.address ?? "";
      this.input.select();
      this.closePopup();
    }
  }

  private submit(): void {
    const query = this.query();
    const href = unwrapLinkInput(query);
    if (/^cloudless:/iu.test(href)) {
      this.finish();
      this.actions.openAddress(href);
      return;
    }
    const row = this.rows[this.active];
    if (this.open && row) { this.activate(row); return; }
    if (!query) { this.finish(); return; }
    this.error = /^[a-z][a-z0-9+.-]*:/iu.test(href) ? NOT_A_LINK : NO_MATCH;
    this.open = true;
    this.renderRows();
  }

  private activate(row: Row): void {
    this.finish();
    if (row.action.kind === "package") this.actions.openPackage(row.action.id);
    else this.actions.openAddress(row.action.address);
  }

  /** Leaves editing so the display shows the destination once the Shell reaches it. */
  private finish(): void {
    this.input.blur();
    if (this.editing()) this.stopEditing();
  }

  private buildRows(query: string): readonly Row[] {
    const model = this.model;
    if (!model) return [];
    const href = unwrapLinkInput(query);
    if (/^cloudless:/iu.test(href)) {
      return [{ section: "link", label: href === query ? "Open this link" : "Open the link from this Markdown", detail: href, tier: null, icon: "link", url: true, action: { kind: "address", address: href } }];
    }
    const needle = query.toLocaleLowerCase();
    const matches = (...values: readonly (string | null)[]): boolean => !needle || values.some((value) => value?.toLocaleLowerCase().includes(needle));
    // Team Packages first, then Personal ones on their own line; the tier shows as the icon, not a tag.
    const packages: Row[] = [...model.packages]
      .sort((left, right) => Number(left.tier === "personal") - Number(right.tier === "personal") || left.name.localeCompare(right.name))
      .filter(({ name }) => matches(name))
      .map(({ id, name, tier }) => ({ section: "open", label: name, detail: null, tier, icon: tier, url: false, action: { kind: "package", id } }));
    const pages: Row[] = model.workspacePages
      ? WORKSPACE_PAGES.filter(({ label, detail }) => matches(label, detail))
        .map(({ label, detail, address, icon }) => ({ section: "workspace", label, detail, tier: null, icon, url: false, action: { kind: "address", address } }))
      : [];
    const recent: Row[] = model.recent
      .filter((entry) => matches(entryLabel(entry), entry.address))
      .map((entry) => ({ section: "recent", label: entryLabel(entry), detail: entry.address, tier: null, icon: "recent", url: true, action: { kind: "address", address: entry.address } }));
    return [...packages, ...pages, ...recent];
  }

  private renderRows(): void {
    this.rows = this.buildRows(this.query());
    if (this.active >= this.rows.length) this.active = this.rows.length - 1;
    let html = "";
    let section: Row["section"] | null = null;
    this.rows.forEach((row, index) => {
      if (row.section !== section) {
        if (section !== null) html += "</div>";
        section = row.section;
        html += `<div class="address-bar__group address-bar__group--${section}" role="group" aria-labelledby="${LISTBOX_ID}-${section}"><div class="address-bar__section" id="${LISTBOX_ID}-${section}" role="presentation">${SECTION_LABELS[section]}</div>`;
      }
      const tierStart = row.tier === "personal" && this.rows[index - 1]?.tier !== "personal" ? " address-bar__option--tier-start" : "";
      const name = row.tier ? ` aria-label="${escape(`${row.label}, ${row.tier === "team" ? "Team" : "Personal"} Package`)}" title="${row.tier === "team" ? "Team" : "Personal"} Package"` : "";
      html += `<div class="address-bar__option${tierStart}" role="option" id="${OPTION_PREFIX}${index}" data-address-row="${index}" aria-selected="${index === this.active}"${name}><span class="address-bar__icon${row.tier === "personal" ? " address-bar__icon--personal" : ""}">${ADDRESS_ICONS[row.icon]}</span><span class="address-bar__option-text"><span>${escape(row.label)}</span>${row.detail ? `<small${row.url ? ' class="address-bar__url"' : ""}>${escape(row.detail)}</small>` : ""}</span></div>`;
    });
    if (section !== null) html += "</div>";
    if (this.rows.length === 0) html = '<div class="address-bar__empty" role="presentation">No matches</div>';
    this.listbox.innerHTML = html;
    this.errorSlot.hidden = this.error === null;
    this.errorSlot.textContent = this.error ?? "";
    this.popup.hidden = !this.open;
    this.input.setAttribute("aria-expanded", String(this.open));
    this.fitColumns();
    if (this.open && this.active >= 0) {
      this.input.setAttribute("aria-activedescendant", `${OPTION_PREFIX}${this.active}`);
      const option = this.listbox.querySelector<HTMLElement>(`#${OPTION_PREFIX}${this.active}`);
      option?.scrollIntoView?.({ block: "nearest" });
    } else {
      this.input.removeAttribute("aria-activedescendant");
    }
  }

  /**
   * Sizes each grid group's columns to its widest row, so a narrower window shows fewer columns
   * instead of cutting names short. Text is clipped only when one column is still too wide.
   */
  private fitColumns(): void {
    if (!this.open) return;
    for (const group of this.listbox.querySelectorAll<HTMLElement>(".address-bar__group--open, .address-bar__group--workspace")) {
      let widest = 0;
      for (const option of group.querySelectorAll<HTMLElement>(":scope > .address-bar__option")) {
        const text = option.querySelector<HTMLElement>(".address-bar__option-text");
        if (!text) continue;
        const needed = Math.max(0, ...[...text.children].map((line) => line.scrollWidth));
        widest = Math.max(widest, option.offsetWidth - text.clientWidth + needed);
      }
      if (widest > 0) group.style.setProperty("--address-column", `${Math.ceil(widest) + 1}px`);
    }
  }

}

/** A history or Recent entry as one line: the Package name, then the resource, unless they are the same. */
export function entryLabel(entry: NavigationEntry): string {
  return entry.packageName && entry.label !== entry.packageName ? `${entry.packageName} › ${entry.label}` : entry.label;
}

export function tierTag(tier: PackageTier | null): string {
  return tier ? `<span class="tier-tag tier-tag--${tier}">${tier === "team" ? "Team" : "Personal"}</span>` : "";
}

export function escape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
