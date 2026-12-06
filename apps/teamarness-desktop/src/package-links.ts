import { parseInternalLink, type LinkTarget, type PackageTier } from "@teamarness/package-ui-sdk";
import type { PackageHostSnapshot, PackageInstanceKey } from "./package-contracts";
import { FRAME_CONNECT_TIMEOUT_MS } from "./package-frame/deadline";
import type { NavigationIntent } from "./shell-navigation";

export type PackageLinkRoute = Readonly<{
  instance: PackageInstanceKey;
  tier: PackageTier;
  generation: number | null;
  /** Empty segments are the Package root: open the main view with no target (ADR 0055). */
  target: LinkTarget;
  page: "about" | "configuration" | null;
}>;

/** Catalog entries are Team unless a known registration assigns Personal admission. Source is not tier. */
export function packageAdmissionTier(snapshot: PackageHostSnapshot, identity: string): PackageTier | null {
  const entry = snapshot.packages.find((value) => value.identity === identity);
  const registration = snapshot.registrations.find((value) => value.expectedIdentity === identity);
  if (entry) return registration?.tier === "personal" && !registration.override ? "personal" : "team";
  return registration?.tier ?? null;
}

export class PackageLinksRouter {
  private sequence = 0;
  public constructor(private readonly adapters: Readonly<{
    workspace(): string | null;
    blocked(): boolean;
    refresh(): Promise<PackageHostSnapshot>;
    open(destination: PackageLinkRoute, intent: NavigationIntent): Promise<void>;
    clear(): void;
    fail(message: string, recovery?: PackageInstanceKey): void;
  }>) {}

  public invalidate(): void { this.sequence += 1; this.adapters.clear(); }

  public async follow(href: string, originCurrent: () => boolean = () => true, intent: NavigationIntent = "push"): Promise<void> {
    const workspaceId = this.adapters.workspace();
    if (this.adapters.blocked() || !workspaceId || !originCurrent()) return;
    const sequence = ++this.sequence;
    this.adapters.clear();
    const current = (): boolean => sequence === this.sequence && this.adapters.workspace() === workspaceId
      && !this.adapters.blocked() && originCurrent();
    const link = parseInternalLink(href);
    if (!link) { this.adapters.fail("Invalid Internal Link."); return; }
    const target: LinkTarget = { segments: link.segments, ...(link.fragment === undefined ? {} : { fragment: link.fragment }) };
    let page: PackageLinkRoute["page"] = null;
    if (target.segments[0] === "_") {
      const name = target.segments[1];
      if (target.segments.length !== 2 || target.fragment !== undefined || (name !== "about" && name !== "configuration")) {
        this.adapters.fail("Unsupported Package page link."); return;
      }
      page = name;
    }
    let snapshot: PackageHostSnapshot;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      snapshot = await Promise.race([this.adapters.refresh(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error("Availability timed out")); }, FRAME_CONNECT_TIMEOUT_MS);
      })]);
    } catch {
      if (current()) this.adapters.fail("Could not establish Package availability. Retry the link.");
      return;
    } finally { clearTimeout(timer); }
    if (!current()) return;
    const tier = packageAdmissionTier(snapshot, link.packageIdentity);
    if (tier !== link.tier) {
      this.adapters.fail(tier === null ? "This Package is not installed in this Workspace." : "This link addresses a different Package admission tier.");
      return;
    }
    const instance = { packageIdentity: link.packageIdentity, workspaceId };
    const installed = snapshot.instances.find(({ key }) => key.packageIdentity === instance.packageIdentity && key.workspaceId === workspaceId);
    if (page === null && (snapshot.state !== "running" || !installed || !["active", "admitted"].includes(installed.lifecycle))) {
      this.adapters.fail("This Package is unavailable. Open Configuration for management and recovery, then retry the link.", instance);
      return;
    }
    await this.adapters.open({ instance, tier, generation: installed?.processGeneration ?? null, target, page }, intent);
  }
}
