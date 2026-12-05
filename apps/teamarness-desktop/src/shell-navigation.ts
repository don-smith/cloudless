import type { PackageTier } from "@teamarness/package-ui-sdk";
import { isPackageRootAddress, packageAuthority, withoutFragment } from "./shell-address";

/**
 * How a Shell navigation is recorded. `traverse` replays an existing entry (Back, Forward, a
 * history menu, a Workspace switch, update or Configuration recovery) and never records.
 */
export type NavigationIntent = "push" | "replace" | "traverse";

/** A canonical address (Shell or Package) plus display metadata for the launcher and history menus. */
export type NavigationEntry = Readonly<{
  address: string;
  label: string;
  packageName: string | null;
  tier: PackageTier | null;
}>;

export type HistoryView = Readonly<{ entries: readonly NavigationEntry[]; index: number }>;

type WorkspaceHistory = { entries: NavigationEntry[]; index: number; recent: NavigationEntry[]; pending: string | null };

const DEFAULT_MAX_ENTRIES = 100;
const RECENT_LIMIT = 8;
const RECENT_KEPT = 32;
const EMPTY: HistoryView = Object.freeze({ entries: Object.freeze([]) as readonly NavigationEntry[], index: -1 });

/**
 * Shell-owned navigation history, one per Workspace, in memory for one run (ADR 0055). It is fed
 * only by Shell navigation and by Current Resource reports, and never reads Package state.
 */
export class ShellNavigation {
  private readonly histories = new Map<string, WorkspaceHistory>();
  private active: WorkspaceHistory | null = null;
  private readonly maxEntries: number;

  public constructor(options: Readonly<{ maxEntries?: number }> = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  }

  /** Activates a Workspace's history and returns its current entry to replay, or `null` (open Home). */
  public switchWorkspace(workspaceId: string | null): NavigationEntry | null {
    if (this.active) this.active.pending = null;
    if (workspaceId === null) { this.active = null; return null; }
    let history = this.histories.get(workspaceId);
    if (!history) {
      history = { entries: [], index: -1, recent: [], pending: null };
      this.histories.set(workspaceId, history);
    }
    this.active = history;
    const entry = history.entries[history.index] ?? null;
    // The replay of a Package entry is pending until that Package confirms it; a Shell page replays directly.
    history.pending = pendingAddress(entry);
    return entry;
  }

  /** Records a Shell navigation. Returns whether history changed. */
  public record(entry: NavigationEntry, intent: NavigationIntent): boolean {
    const history = this.active;
    if (!history || intent === "traverse") return false;
    const changed = this.apply(history, entry, intent === "replace");
    history.pending = pendingAddress(entry);
    return changed;
  }

  /**
   * Records an accepted Current Resource report. `null` records nothing. While a pushed or replayed
   * Package entry is pending, the first report from that same Package confirms it: the report
   * replaces the entry (and its label) instead of adding a step, even when the Package names the
   * resource more coarsely than the link did. Later reports are ordinary steps.
   */
  public observeCurrentResource(entry: NavigationEntry | null): boolean {
    const history = this.active;
    if (!history || entry === null) return false;
    const pending = history.pending;
    history.pending = null;
    const confirms = pending !== null && history.entries[history.index]?.address === pending
      && packageAuthority(pending) === packageAuthority(entry.address);
    return this.apply(history, entry, confirms);
  }

  public back(): NavigationEntry | null { return this.move(this.active ? this.active.index - 1 : -1); }

  public forward(): NavigationEntry | null { return this.move(this.active ? this.active.index + 1 : -1); }

  /** Moves to an entry other than the current one and returns it to replay. */
  public go(index: number): NavigationEntry | null { return this.move(index); }

  public canGoBack(): boolean { return (this.active?.index ?? 0) > 0; }

  public canGoForward(): boolean { return this.active !== null && this.active.index < this.active.entries.length - 1; }

  public current(): NavigationEntry | null { return this.active?.entries[this.active.index] ?? null; }

  public entries(): HistoryView {
    const history = this.active;
    return history ? Object.freeze({ entries: Object.freeze([...history.entries]), index: history.index }) : EMPTY;
  }

  /** Distinct visited addresses, newest first. */
  public recent(limit = RECENT_LIMIT): readonly NavigationEntry[] {
    return Object.freeze(this.active?.recent.slice(0, Math.max(0, limit)) ?? []);
  }

  /** The Package address a push or traversal is opening until a report confirms it or the replay settles. */
  public pendingTraversal(): string | null { return this.active?.pending ?? null; }

  /** Ends a pending traversal (for example a failed replay); the index stays where it moved. */
  public settleTraversal(): void { if (this.active) this.active.pending = null; }

  private move(index: number): NavigationEntry | null {
    const history = this.active;
    if (!history || !Number.isInteger(index) || index < 0 || index >= history.entries.length || index === history.index) return null;
    history.index = index;
    const entry = history.entries[index]!;
    history.pending = entry.address;
    this.visit(history, entry, null);
    return entry;
  }

  private apply(history: WorkspaceHistory, entry: NavigationEntry, replace: boolean): boolean {
    const current = history.entries[history.index];
    if (current?.address === entry.address) {
      // Same address: nothing to record, but keep the freshest label.
      if (current.label !== entry.label) {
        history.entries[history.index] = entry;
        this.visit(history, entry, current);
      }
      return false;
    }
    if (current && (replace || replacesCurrent(current.address, entry.address))) {
      history.entries[history.index] = entry;
      this.visit(history, entry, current);
      return true;
    }
    history.entries.splice(history.index + 1, history.entries.length, entry);
    history.index = history.entries.length - 1;
    if (history.entries.length > this.maxEntries) {
      const excess = history.entries.length - this.maxEntries;
      history.entries.splice(0, excess);
      history.index -= excess;
    }
    this.visit(history, entry, null);
    return true;
  }

  private visit(history: WorkspaceHistory, entry: NavigationEntry, replaced: NavigationEntry | null): void {
    history.recent = [entry, ...history.recent.filter(({ address }) =>
      address !== entry.address && address !== replaced?.address)].slice(0, RECENT_KEPT);
  }
}

function pendingAddress(entry: NavigationEntry | null): string | null {
  return entry !== null && packageAuthority(entry.address) !== null ? entry.address : null;
}

/**
 * A report replaces the current entry when that entry is the same Package's root (a launched Package
 * restoring its remembered selection), or when only the fragment differs (a caret moving through headings).
 */
function replacesCurrent(current: string, next: string): boolean {
  const authority = packageAuthority(current);
  if (authority === null || authority !== packageAuthority(next)) return false;
  return isPackageRootAddress(current) || withoutFragment(current) === withoutFragment(next);
}
