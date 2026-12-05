import { type CopyLinkResult, type CurrentResource, type LinkTarget } from "@teamarness/package-ui-sdk";
import { FRAME_CONNECT_TIMEOUT_MS } from "./deadline";
import type { FrameToShellMessage, NavigationOutcome, ShellToFrameMessage } from "./protocol";

export type LinkHostActions = Readonly<{
  current(resource: CurrentResource | null): void;
  follow(href: string): Promise<void>;
  cancelFollow?(): void;
  copy(resource: CurrentResource): Promise<CopyLinkResult>;
  outcome(outcome: NavigationOutcome): void;
}>;

/** Channel-scoped link state. Follow tasks are never awaited by bridge teardown. */
export class LinkHost {
  private revision: number;
  private disposed = false;
  private mounted = false;
  private available: boolean | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private following: ReturnType<typeof setTimeout> | null = null;
  private pendingHref: string | null = null;
  private copying = false;
  private followRunning = false;
  private cancelCopy: (() => void) | null = null;
  private completing: boolean;
  private acceptsReports = true;

  public constructor(
    initialTarget: LinkTarget | null,
    private readonly post: (message: ShellToFrameMessage) => void,
    private readonly actions: LinkHostActions,
  ) {
    this.revision = initialTarget ? 1 : 0;
    this.completing = initialTarget !== null;
    if (initialTarget) this.deadline();
  }

  public didMount(): void { this.mounted = true; }

  public cancel(): void {
    if (this.disposed) return;
    this.revision += 1;
    this.acceptsReports = false;
    this.completing = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.actions.current(null);
    this.post({ kind: "links_cancel", revision: this.revision });
  }

  /** A failed follow left this source selected. Require a new current-revision report. */
  public resumeResourceReports(): void {
    if (!this.disposed && !this.completing) this.acceptsReports = true;
  }

  public navigate(target: LinkTarget): void {
    if (this.disposed) return;
    this.actions.current(null);
    this.revision += 1;
    this.completing = true;
    this.acceptsReports = true;
    this.deadline();
    this.post({ kind: "links_navigate", revision: this.revision, target });
  }

  public receive(message: FrameToShellMessage): boolean {
    if (!message.kind.startsWith("links_")) return false;
    if (this.disposed) return true;
    switch (message.kind) {
      case "links_ready":
        this.available = message.available;
        break;
      case "links_complete":
        if (message.revision === this.revision && this.completing) this.finish(message.outcome);
        break;
      case "links_current":
        if (this.mounted && this.acceptsReports && message.revision === this.revision) this.actions.current(message.resource);
        break;
      case "links_follow":
        this.actions.cancelFollow?.();
        this.pendingHref = message.href;
        this.queueFollow();
        break;
      case "links_copy": {
        if (!this.mounted || !this.acceptsReports || this.copying || message.revision !== this.revision) {
          this.post({ kind: "links_copied", id: message.id, result: { ok: false, error: "Copy link is unavailable" } });
          break;
        }
        this.copying = true;
        const revision = this.revision;
        const timeout = setTimeout(() => { finish({ ok: false, error: "Copy link timed out" }); }, FRAME_CONNECT_TIMEOUT_MS);
        let settled = false;
        const finish = (result: CopyLinkResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          this.copying = false;
          this.cancelCopy = null;
          if (!this.disposed && revision === this.revision) this.post({ kind: "links_copied", id: message.id, result });
        };
        this.cancelCopy = () => { finish({ ok: false, error: "Package interface closed" }); };
        void this.actions.copy(message.resource).then(finish, () => { finish({ ok: false, error: "Could not copy link" }); });
        break;
      }
    }
    return true;
  }

  private queueFollow(): void {
    if (this.disposed || this.followRunning || this.following !== null || this.pendingHref === null) return;
    this.following = setTimeout(() => {
      this.following = null;
      const href = this.pendingHref;
      this.pendingHref = null;
      if (this.disposed || href === null) return;
      this.followRunning = true;
      void this.actions.follow(href).catch(() => undefined).finally(() => {
        this.followRunning = false;
        this.queueFollow();
      });
    }, 0);
  }

  private deadline(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.finish(this.available === false ? "unsupported" : "timeout");
      this.revision += 1;
      this.post({ kind: "links_cancel", revision: this.revision });
    }, FRAME_CONNECT_TIMEOUT_MS);
  }

  private finish(outcome: NavigationOutcome): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.completing = false;
    if (outcome === "failed") {
      // Only a settled rejection permits local recovery. Retire queued delivery reports
      // before admitting fresh reports; timeout/unsupported still require navigation.
      this.cancel();
      this.resumeResourceReports();
    } else if (outcome !== "complete") { this.acceptsReports = false; this.actions.current(null); }
    this.actions.outcome(outcome);
  }

  public dispose(): void {
    this.disposed = true;
    this.cancelCopy?.();
    this.pendingHref = null;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.following !== null) clearTimeout(this.following);
    this.actions.current(null);
  }
}
