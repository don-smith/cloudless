import { afterEach, expect, it, vi } from "vitest";
import { parseFrameMessage, type FrameToShellMessage } from "./protocol";
import { FrameLinks } from "./links";

afterEach(() => { vi.useRealTimers(); });
it("delivers the initial custom target once, asynchronously, after mount and registration", async () => {
  const messages: unknown[] = [];
  const links = new FrameLinks({ segments: ["widgets", "α"] }, (message) => messages.push(message));
  const seen: unknown[] = [];
  links.api.onNavigate((target) => { seen.push(target); });
  expect(seen).toEqual([]);
  await Promise.resolve();
  expect(seen).toEqual([]);
  links.mounted();
  await vi.waitFor(() => expect(messages).toContainEqual({ kind: "links_complete", revision: 1, outcome: "complete" }));
  expect(seen).toEqual([{ segments: ["widgets", "α"] }]);
  expect(messages).toContainEqual({ kind: "links_complete", revision: 1, outcome: "complete" });
  links.dispose();
});
it("aborts A and retains only C without running concurrently with an uncooperative handler", async () => {
  vi.useFakeTimers();
  const messages: unknown[] = [];
  const links = new FrameLinks(null, (message) => messages.push(message));
  const seen: string[] = [];
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  links.api.onNavigate((target, incoming) => {
    seen.push(target.segments[0]!); signal = incoming;
    return new Promise<void>((resolve) => { finish = resolve; });
  });
  links.mounted();
  links.navigate(1, { segments: ["A"] });
  await vi.advanceTimersByTimeAsync(0);
  links.navigate(2, { segments: ["B"] });
  links.navigate(3, { segments: ["C"] });
  expect(signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(seen).toEqual(["A"]);
  expect(messages).toContainEqual({ kind: "links_complete", revision: 3, outcome: "timeout" });
  finish(); await Promise.resolve(); await Promise.resolve();
  expect(seen).toEqual(["A"]);
  expect(messages).not.toContainEqual({ kind: "links_complete", revision: 1, outcome: "complete" });
  links.dispose();
});
it("bounds copies and completes pending copies on disposal, ignoring late results", async () => {
  const links = new FrameLinks(null, () => undefined);
  const first = links.api.copyLink({ target: { segments: ["custom"] }, label: "Custom" });
  expect((await links.api.copyLink({ target: { segments: ["other"] }, label: "Other" })).ok).toBe(false);
  links.dispose();
  expect((await first).ok).toBe(false);
});
it("waits for late registration and delivers only the latest target after mount", async () => {
  vi.useFakeTimers();
  const messages: unknown[] = [];
  const links = new FrameLinks({ segments: ["old"] }, (message) => messages.push(message));
  links.mounted();
  await vi.advanceTimersByTimeAsync(0);
  links.navigate(2, { segments: ["new"] });
  const seen: unknown[] = [];
  links.api.onNavigate((target) => { seen.push(target); });
  expect(seen).toEqual([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toEqual([{ segments: ["new"] }]);
  expect(messages).toContainEqual({ kind: "links_complete", revision: 2, outcome: "complete" });
  links.dispose();
});
it("bounds a legacy handler's registration and reports unsupported rather than not-found", async () => {
  vi.useFakeTimers();
  const messages: unknown[] = [];
  const links = new FrameLinks({ segments: ["custom"] }, (message) => messages.push(message));
  links.mounted();
  await vi.advanceTimersByTimeAsync(9_999);
  expect(messages).not.toContainEqual({ kind: "links_complete", revision: 1, outcome: "unsupported" });
  await vi.advanceTimersByTimeAsync(1);
  expect(messages).toContainEqual({ kind: "links_complete", revision: 1, outcome: "unsupported" });
  links.dispose();
});
it("reports handler rejection as failure and drops current reports from aborted work", async () => {
  vi.useFakeTimers();
  const messages: unknown[] = [];
  const links = new FrameLinks(null, (message) => messages.push(message));
  links.api.onNavigate(() => { throw new Error("read failed"); });
  links.mounted(); links.navigate(1, { segments: ["broken"] });
  await vi.advanceTimersByTimeAsync(0);
  expect(messages).toContainEqual({ kind: "links_complete", revision: 1, outcome: "failed" });
  links.dispose();
  links.api.setCurrentResource({ target: { segments: ["obsolete"] }, label: "Obsolete" });
  expect(messages.some((message) => (message as { kind: string }).kind === "links_current")).toBe(false);
});
it("cancels an active presentation while new availability is being read", async () => {
  vi.useFakeTimers();
  const messages: unknown[] = [];
  const links = new FrameLinks(null, (message) => messages.push(message));
  let signal!: AbortSignal;
  links.api.onNavigate((_target, incoming) => { signal = incoming; return new Promise(() => undefined); });
  links.mounted(); links.navigate(1, { segments: ["old"] });
  await vi.advanceTimersByTimeAsync(0);
  links.cancel(2);
  expect(signal.aborted).toBe(true);
  links.api.setCurrentResource({ target: { segments: ["old"] }, label: "Old" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(messages.filter((message) => (message as { kind: string }).kind !== "links_ready")).toEqual([]);
  links.dispose();
});
it("publishes ordinary initial selection only after successful mount completion", () => {
  const messages: unknown[] = [];
  const links = new FrameLinks(null, (message) => messages.push(message));
  links.api.setCurrentResource({ target: { segments: ["ordinary"] }, label: "Ordinary" });
  expect(messages).toEqual([]);
  links.mounted();
  expect(messages).toContainEqual({ kind: "links_current", revision: 0, resource: { target: { segments: ["ordinary"] }, label: "Ordinary" } });
  links.dispose();
});

it.each([8192, 8193])("bounds %i-byte UTF-8 follow input without rewriting it to another valid address", size => {
  const messages: FrameToShellMessage[] = [];
  const links = new FrameLinks(null, message => messages.push(message));
  const prefix = "teamarness://com.example.widgets.team/";
  const remainder = size - prefix.length;
  const href = prefix + "é".repeat(Math.floor(remainder / 2)) + "x".repeat(remainder % 2);
  expect(new TextEncoder().encode(href)).toHaveLength(size);
  links.api.follow(href);
  expect(messages).toEqual([{ kind: "links_follow", href: size === 8192 ? href : "" }]);
  expect(parseFrameMessage(messages[0])).toEqual(messages[0]);
  expect(parseFrameMessage({ kind: "links_follow", href, extra: true })).toBeNull();
  links.dispose(); links.api.follow(href);
  expect(messages).toHaveLength(1);
});

it("rejects malformed copy targets locally without emitting a wire request", async () => {
  const messages: FrameToShellMessage[] = [];
  const links = new FrameLinks(null, message => messages.push(message));
  for (const segments of [new Array<string>(1), Object.assign(new Array<string>(3), { 0: "items", 2: "one" }), [undefined], [], [""]]) {
    const pending = links.api.copyLink({ target: { segments: segments as string[] }, label: "Resource" });
    expect(messages).toEqual([]);
    expect(await pending).toEqual({ ok: false, error: "Invalid Current Resource" });
  }
  const valid = links.api.copyLink({ target: { segments: ["items", "one"] }, label: "Resource" });
  expect(messages).toHaveLength(1);
  expect(parseFrameMessage(messages[0])).toEqual(messages[0]);
  links.dispose();
  await valid;
});
