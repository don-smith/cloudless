import { MAX_INTERNAL_LINK_BYTES, boundedLinkLabel, type CopyLinkResult, type CurrentResource, type LinkTarget, type PackageLinks } from "@teamarness/package-ui-sdk";
import { FRAME_CONNECT_TIMEOUT_MS } from "./deadline";
import { parseCurrentResource, type FrameToShellMessage, type NavigationOutcome } from "./protocol";

/** One active call and one replaceable destination. An aborted call retains the execution slot until it settles. */
export class FrameLinks {
  public readonly api: PackageLinks;
  private handler: Parameters<PackageLinks["onNavigate"]>[0] | null = null;
  private ready = false;
  private initialResource: CurrentResource | null = null;
  private disposed = false;
  private revision: number;
  private pending: LinkTarget | null;
  private active: AbortController | null = null;
  // Committed loading may still own cancellable background work after its handler returns.
  private presentation: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private copyId = 0;
  private copy: { id: number; settle(result: CopyLinkResult): void; timer: ReturnType<typeof setTimeout> } | null = null;

  public constructor(initialTarget: LinkTarget | null, private readonly post: (message: FrameToShellMessage) => void) {
    this.revision = initialTarget ? 1 : 0;
    this.pending = initialTarget;
    this.api = Object.freeze({
      initialTarget,
      onNavigate: (handler) => {
        if (this.handler) throw new Error("A resource navigation handler is already registered");
        if (this.disposed) return () => undefined;
        this.handler = handler;
        if (this.ready) this.post({ kind: "links_ready", available: true });
        queueMicrotask(() => { this.drain(); });
        return () => {
          if (this.handler !== handler) return;
          this.handler = null;
          this.abortNavigation();
          if (this.ready && !this.disposed) this.post({ kind: "links_ready", available: false });
        };
      },
      setCurrentResource: (resource) => {
        if (this.disposed || this.pending || this.active?.signal.aborted) return;
        const value = resource === null ? null : this.resource(resource);
        if (!this.ready) { this.initialResource = value; return; }
        this.post({ kind: "links_current", revision: this.revision, resource: value });
      },
      follow: (href) => {
        if (this.disposed) return;
        // Empty is deliberately invalid, never a truncated navigable destination.
        // Keep ordinary oversized content on the bounded invalid-address feedback path.
        this.post({ kind: "links_follow", href: new TextEncoder().encode(href).length <= MAX_INTERNAL_LINK_BYTES ? href : "" });
      },
      copyLink: (resource) => this.copyLink(resource),
    });
  }

  public mounted(): void {
    if (this.disposed) return;
    this.ready = true;
    this.post({ kind: "links_ready", available: this.handler !== null });
    if (this.revision === 0 && this.initialResource !== null) {
      this.post({ kind: "links_current", revision: 0, resource: this.initialResource });
    }
    this.initialResource = null;
    if (this.pending) this.deadline();
    queueMicrotask(() => { this.drain(); });
  }

  public cancel(revision: number): void {
    if (this.disposed || revision <= this.revision) return;
    this.revision = revision;
    this.pending = null;
    this.abortNavigation();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  public navigate(revision: number, target: LinkTarget): void {
    if (this.disposed || revision <= this.revision) return;
    this.revision = revision;
    this.pending = target;
    this.abortNavigation();
    this.deadline();
    queueMicrotask(() => { this.drain(); });
  }

  private abortNavigation(): void {
    this.active?.abort();
    this.presentation?.abort();
    this.presentation = null;
  }

  private deadline(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.abortNavigation();
      this.pending = null;
      this.complete(this.handler ? "timeout" : "unsupported");
    }, FRAME_CONNECT_TIMEOUT_MS);
  }

  private drain(): void {
    if (!this.ready || this.disposed || this.active || !this.pending) return;
    if (!this.handler) return;
    const target = this.pending;
    const revision = this.revision;
    this.pending = null;
    const active = new AbortController();
    this.active = active;
    void Promise.resolve().then(() => { if (!this.disposed && !active.signal.aborted) return this.handler?.(target, active.signal); }).then(
      () => {
        if (!active.signal.aborted && revision === this.revision) {
          this.presentation = active;
          this.complete("complete");
        }
      },
      () => {
        if (!active.signal.aborted && revision === this.revision) {
          // Rejection settles execution, but any work it started loses delivery authority.
          active.abort();
          this.active = null;
          this.complete("failed");
        }
      },
    ).finally(() => { if (this.active === active) this.active = null; this.drain(); });
  }

  private complete(outcome: NavigationOutcome): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.disposed) this.post({ kind: "links_complete", revision: this.revision, outcome });
  }

  private resource(resource: CurrentResource): CurrentResource {
    const parsed = parseCurrentResource({ ...resource, label: boundedLinkLabel(resource.label) });
    if (!parsed) throw new Error("Invalid Current Resource");
    return parsed;
  }

  private copyLink(resource: CurrentResource): Promise<CopyLinkResult> {
    if (this.disposed || this.copy || this.pending || this.active?.signal.aborted) return Promise.resolve({ ok: false, error: "Copy link is unavailable" });
    let parsed: CurrentResource;
    try { parsed = this.resource(resource); } catch { return Promise.resolve({ ok: false, error: "Invalid Current Resource" }); }
    const id = ++this.copyId;
    return new Promise((settle) => {
      const timer = setTimeout(() => { this.copied(id, { ok: false, error: "Copy link timed out" }); }, FRAME_CONNECT_TIMEOUT_MS);
      this.copy = { id, settle, timer };
      this.post({ kind: "links_copy", id, revision: this.revision, resource: parsed });
    });
  }

  public copied(id: number, result: CopyLinkResult): void {
    if (!this.copy || this.copy.id !== id) return;
    clearTimeout(this.copy.timer);
    this.copy.settle(result);
    this.copy = null;
  }

  public dispose(): void {
    this.disposed = true;
    this.abortNavigation();
    this.pending = null;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.copy) this.copied(this.copy.id, { ok: false, error: "Package interface closed" });
  }
}
