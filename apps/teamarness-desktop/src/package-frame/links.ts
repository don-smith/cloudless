import { boundedLinkLabel, type CopyLinkResult, type CurrentResource, type LinkTarget, type PackageLinks } from "@teamarness/package-ui-sdk";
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
          this.active?.abort();
          if (this.ready && !this.disposed) this.post({ kind: "links_ready", available: false });
        };
      },
      setCurrentResource: (resource) => {
        if (this.disposed || this.pending || this.active?.signal.aborted) return;
        const value = resource === null ? null : this.resource(resource);
        if (!this.ready) { this.initialResource = value; return; }
        this.post({ kind: "links_current", revision: this.revision, resource: value });
      },
      follow: (href) => { if (!this.disposed) this.post({ kind: "links_follow", href }); },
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
    this.active?.abort();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  public navigate(revision: number, target: LinkTarget): void {
    if (this.disposed || revision <= this.revision) return;
    this.revision = revision;
    this.pending = target;
    this.active?.abort();
    this.deadline();
    queueMicrotask(() => { this.drain(); });
  }

  private deadline(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.active?.abort();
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
      () => { if (!active.signal.aborted && revision === this.revision) this.complete("complete"); },
      () => { if (!active.signal.aborted && revision === this.revision) this.complete("failed"); },
    ).finally(() => { this.active = null; this.drain(); });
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
    if (this.disposed || this.copy) return Promise.resolve({ ok: false, error: "Copy link is unavailable" });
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
    this.active?.abort();
    this.pending = null;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.copy) this.copied(this.copy.id, { ok: false, error: "Package interface closed" });
  }
}
