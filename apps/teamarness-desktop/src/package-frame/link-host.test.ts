import { afterEach, expect, it, vi } from "vitest";
import { FrameLinks } from "./links";
import { LinkHost } from "./link-host";
import type { CurrentResource } from "@teamarness/package-ui-sdk";
afterEach(() => { vi.useRealTimers(); });
const resource: CurrentResource = { target: { segments: ["widgets", "one"] }, label: "One" };
function harness(initial = false) {
  const messages: unknown[] = [], resources: unknown[] = [], outcomes: unknown[] = [], follows: string[] = [];
  const host = new LinkHost(initial ? resource.target : null, (message) => messages.push(message), {
    current: (value) => resources.push(value), outcome: (value) => outcomes.push(value),
    follow: async (href) => { follows.push(href); }, copy: async () => ({ ok: true }),
  });
  host.didMount();
  return { host, messages, resources, outcomes, follows };
}
it("rejects stale reports and completions and clears current state before replacement", () => {
  const h = harness();
  h.host.receive({ kind: "links_current", revision: 0, resource });
  h.host.navigate({ segments: ["widgets", "two"] });
  h.host.receive({ kind: "links_current", revision: 0, resource });
  h.host.receive({ kind: "links_complete", revision: 0, outcome: "complete" });
  expect(h.resources).toEqual([resource, null]);
  expect(h.outcomes).toEqual([]);
  h.host.dispose();
});
it("retires reports after failure and waits a bounded registration period", async () => {
  vi.useFakeTimers();
  const h = harness(true);
  h.host.receive({ kind: "links_ready", available: false });
  expect(h.outcomes).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.outcomes).toEqual(["unsupported"]);
  h.host.receive({ kind: "links_current", revision: 1, resource });
  expect(h.resources).toEqual([null]);
  h.host.dispose();
});
it("coalesces pending follows outside teardown and retires them on disposal", async () => {
  vi.useFakeTimers();
  const h = harness();
  h.host.receive({ kind: "links_follow", href: "teamarness://org.example.widgets.team/widgets/a" });
  h.host.receive({ kind: "links_follow", href: "teamarness://org.example.widgets.team/widgets/b" });
  expect(h.follows).toEqual([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.follows).toEqual(["teamarness://org.example.widgets.team/widgets/b"]);
  h.host.receive({ kind: "links_follow", href: "teamarness://org.example.widgets.team/widgets/c" });
  h.host.dispose(); await vi.advanceTimersByTimeAsync(0);
  expect(h.follows).toHaveLength(1);
});
it("retains only the latest follow while an earlier availability read is pending", async () => {
  vi.useFakeTimers();
  const followed: string[] = [];
  let finish!: () => void;
  let invalidations = 0;
  const host = new LinkHost(null, () => undefined, {
    current: () => undefined, outcome: () => undefined, copy: async () => ({ ok: true }),
    cancelFollow: () => { invalidations += 1; },
    follow: async (href) => { followed.push(href); await new Promise<void>((resolve) => { finish = resolve; }); },
  });
  host.receive({ kind: "links_follow", href: "A" }); await vi.advanceTimersByTimeAsync(0);
  host.receive({ kind: "links_follow", href: "B" }); host.receive({ kind: "links_follow", href: "C" });
  await vi.advanceTimersByTimeAsync(0);
  expect(followed).toEqual(["A"]);
  expect(invalidations).toBe(3);
  finish(); await vi.advanceTimersByTimeAsync(0);
  expect(followed).toEqual(["A", "C"]);
  finish(); host.dispose();
});
it("ignores stale copy success after replacement and completes no disposed copy result", async () => {
  const messages: unknown[] = [];
  let finish!: (value: { ok: true }) => void;
  const host = new LinkHost(null, (message) => messages.push(message), {
    current: () => undefined, outcome: () => undefined, follow: async () => undefined,
    copy: () => new Promise((resolve) => { finish = resolve; }),
  });
  host.didMount();
  host.receive({ kind: "links_copy", id: 1, revision: 0, resource });
  host.navigate({ segments: ["replacement"] });
  finish({ ok: true }); await Promise.resolve();
  expect(messages).toEqual([{ kind: "links_navigate", revision: 1, target: { segments: ["replacement"] } }]);
  host.receive({ kind: "links_copy", id: 2, revision: 1, resource });
  host.dispose(); finish({ ok: true }); await Promise.resolve();
  expect(messages).toHaveLength(1);
});
it("cancels the frame revision when the Shell deadline expires before runtime readiness", async () => {
  vi.useFakeTimers();
  const h = harness(true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.outcomes).toEqual(["timeout"]);
  expect(h.messages).toContainEqual({ kind: "links_cancel", revision: 2 });
  h.host.receive({ kind: "links_complete", revision: 1, outcome: "complete" });
  expect(h.outcomes).toEqual(["timeout"]);
  h.host.dispose();
});

it("resumes only fresh current-revision reports after failed-follow cancellation", () => {
  const h = harness();
  h.host.receive({ kind: "links_current", revision: 0, resource });
  h.host.cancel(); h.host.resumeResourceReports();
  expect(h.resources).toEqual([resource, null]);
  h.host.receive({ kind: "links_current", revision: 0, resource });
  expect(h.resources).toEqual([resource, null]);
  h.host.receive({ kind: "links_current", revision: 1, resource });
  expect(h.resources).toEqual([resource, null, resource]);
  h.host.dispose(); h.host.resumeResourceReports();
  h.host.receive({ kind: "links_current", revision: 1, resource });
  expect(h.resources.at(-1)).toBeNull();
});

it("never authorizes an uncooperative aborted handler when a surviving source resumes", async () => {
  vi.useFakeTimers();
  const resources: (CurrentResource | null)[] = [];
  const copied: CurrentResource[] = [];
  let finish!: () => void;
  const frame = new FrameLinks(null, message => { host.receive(message); });
  const host = new LinkHost(null, message => {
    if (message.kind === "links_navigate") frame.navigate(message.revision, message.target);
    if (message.kind === "links_cancel") frame.cancel(message.revision);
    if (message.kind === "links_copied") frame.copied(message.id, message.result);
  }, { current: value => resources.push(value), follow: async () => undefined, outcome: () => undefined,
    copy: async value => { copied.push(value); return { ok: true }; } });
  frame.api.onNavigate(() => new Promise<void>(resolve => { finish = resolve; }));
  host.didMount(); frame.mounted(); host.navigate(resource.target);
  await vi.advanceTimersByTimeAsync(0);
  host.cancel(); host.resumeResourceReports();
  frame.api.setCurrentResource(resource);
  expect(await frame.api.copyLink(resource)).toEqual({ ok: false, error: "Copy link is unavailable" });
  expect(resources.every(value => value === null)).toBe(true);
  expect(copied).toEqual([]);
  finish(); await vi.advanceTimersByTimeAsync(0);
  expect(resources.every(value => value === null)).toBe(true);
  frame.api.setCurrentResource(resource);
  expect(resources.at(-1)).toEqual(resource);
  expect(await frame.api.copyLink(resource)).toEqual({ ok: true });
  host.dispose(); frame.dispose();
});

import { parseFrameMessage, parseShellMessage, type FrameToShellMessage } from './protocol';
it('SF006 negative controls: parsed protocol, uncooperative execution fence, stale revision and disposal', async () => {
  vi.useFakeTimers();
  const accepted: unknown[] = [], copies: unknown[] = [], outcomes: unknown[] = [], starts: string[] = [], wire: FrameToShellMessage[] = [];
  let release!: () => void;
  const resource = { target: { segments: ['widgets', 'b'] }, label: 'B' };
  const frame = new FrameLinks(null, raw => { const m = parseFrameMessage(raw); expect(m).not.toBeNull(); wire.push(m!); host.receive(m!); });
  const host = new LinkHost(null, raw => {
    const m = parseShellMessage(raw); expect(m).not.toBeNull();
    if (m!.kind === 'links_navigate') frame.navigate(m!.revision, m!.target);
    if (m!.kind === 'links_cancel') frame.cancel(m!.revision);
    if (m!.kind === 'links_copied') frame.copied(m!.id, m!.result);
  }, { current: r => accepted.push(r), copy: async r => { copies.push(r); return { ok: true }; }, follow: async () => {}, outcome: o => outcomes.push(o) });
  frame.api.onNavigate(async (target, signal) => {
    starts.push(target.segments[0]!);
    if (target.segments[0] === 'slow') {
      await new Promise<void>(resolve => { release = resolve; });
      // Deliberately ignores cancellation until settling: no second concurrent execution permitted.
      frame.api.setCurrentResource({ target, label: 'Late aborted' });
      expect(signal.aborted).toBe(true);
    } else frame.api.setCurrentResource(resource);
  });
  try {
    host.didMount(); frame.mounted(); host.navigate({ segments: ['slow'] });
    await vi.advanceTimersByTimeAsync(0);
    host.cancel(); host.resumeResourceReports();
    const before = wire.length;
    frame.api.setCurrentResource(resource);
    expect(await frame.api.copyLink(resource)).toEqual({ ok: false, error: 'Copy link is unavailable' });
    expect(wire).toHaveLength(before); expect(copies).toEqual([]);
    host.navigate({ segments: ['next'] }); await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual(['slow']);
    release(); await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual(['slow', 'next']); expect(outcomes).toEqual(['complete']); expect(accepted.at(-1)).toEqual(resource);
    expect(accepted).not.toContainEqual({ target: { segments: ['slow'] }, label: 'Late aborted' });
    const length = accepted.length;
    host.receive(parseFrameMessage({ kind: 'links_current', revision: 1, resource: { target: { segments: ['old'] }, label: 'Late failed revision' } })!);
    host.receive(parseFrameMessage({ kind: 'links_complete', revision: 1, outcome: 'failed' })!);
    expect(accepted).toHaveLength(length); expect(outcomes).toEqual(['complete']);
    expect(await frame.api.copyLink(resource)).toEqual({ ok: true });
    host.dispose(); frame.dispose();
    const disposedLength = accepted.length;
    frame.api.setCurrentResource(resource);
    expect(await frame.api.copyLink(resource)).toEqual({ ok: false, error: 'Copy link is unavailable' });
    expect(accepted).toHaveLength(disposedLength);
  } finally { host.dispose(); frame.dispose(); vi.useRealTimers(); }
});

it("retires failed-delivery messages before accepting fresh local ownership", async () => {
  vi.useFakeTimers();
  const reports: (CurrentResource | null)[] = [], outcomes: string[] = [];
  let signal!: AbortSignal;
  const frame = new FrameLinks(null, message => host.receive(parseFrameMessage(message)!));
  const host = new LinkHost(null, message => {
    const parsed = parseShellMessage(message)!;
    if (parsed.kind === "links_navigate") frame.navigate(parsed.revision, parsed.target);
    if (parsed.kind === "links_cancel") frame.cancel(parsed.revision);
  }, { current: value => reports.push(value), follow: async () => undefined,
    copy: async () => ({ ok: true }), outcome: value => outcomes.push(value) });
  frame.api.onNavigate((_target, incoming) => {
    signal = incoming;
    signal.addEventListener("abort", () => frame.api.setCurrentResource(resource));
    throw new Error("handler failed");
  });
  host.didMount(); frame.mounted(); host.navigate(resource.target);
  await vi.advanceTimersByTimeAsync(0);
  expect(signal.aborted).toBe(true);
  expect(outcomes).toEqual(["failed"]);
  expect(reports.every(value => value === null)).toBe(true);
  host.receive(parseFrameMessage({ kind: "links_current", revision: 1, resource })!);
  host.receive(parseFrameMessage({ kind: "links_complete", revision: 1, outcome: "failed" })!);
  expect(reports.every(value => value === null)).toBe(true);
  expect(outcomes).toEqual(["failed"]);
  frame.api.setCurrentResource(resource);
  expect(reports.at(-1)).toEqual(resource);
  host.dispose(); frame.dispose();
});
it.each([true, false])("does not admit new-revision reports after timeout/unsupported (handler unavailable: %s)", async unavailable => {
  vi.useFakeTimers();
  const h = harness(true);
  h.host.receive({ kind: "links_ready", available: !unavailable });
  await vi.advanceTimersByTimeAsync(10_000);
  h.host.receive({ kind: "links_current", revision: 2, resource });
  expect(h.resources).toEqual([null]);
  expect(h.outcomes).toEqual([unavailable ? "unsupported" : "timeout"]);
  h.host.dispose();
});
