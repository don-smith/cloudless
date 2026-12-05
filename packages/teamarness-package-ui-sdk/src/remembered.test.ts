import { afterEach, describe, expect, it, vi } from "vitest";

import { REMEMBERED_STATE_DEBOUNCE_MS, createRememberedState, rememberedStateBytes } from "./index";

type State = { layout: { items: { width: number; collapsed: boolean } }; note?: string };

const state = (width: number, note?: string): State => ({ layout: { items: { width, collapsed: false } }, ...(note ? { note } : {}) });

afterEach(() => {
  vi.useRealTimers();
});

describe("createRememberedState", () => {
  it("loads the remembered state and turns failures and absence into null", async () => {
    await expect(createRememberedState({ load: async () => state(1), save: () => undefined, maxBytes: 100 }).load())
      .resolves.toEqual(state(1));
    await expect(createRememberedState<State>({ load: async () => undefined, save: () => undefined, maxBytes: 100 }).load())
      .resolves.toBeNull();
    await expect(createRememberedState<State>({ load: () => Promise.reject(new Error("gone")), save: () => undefined, maxBytes: 100 }).load())
      .resolves.toBeNull();
  });

  it("debounces bursts into one save of the latest state", async () => {
    vi.useFakeTimers();
    const saved: State[] = [];
    const remembered = createRememberedState<State>({ load: async () => null, save: (value) => { saved.push(value); }, maxBytes: 1000 });
    expect(remembered.update(state(200))).toBe(true);
    vi.advanceTimersByTime(REMEMBERED_STATE_DEBOUNCE_MS - 1);
    expect(remembered.update(state(210))).toBe(true);
    vi.advanceTimersByTime(REMEMBERED_STATE_DEBOUNCE_MS - 1);
    await Promise.resolve();
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(1);
    await remembered.flush();
    expect(saved).toEqual([state(210)]);
  });

  it("honours a custom delay", async () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const remembered = createRememberedState<State>({ load: async () => null, save, debounceMs: 50, maxBytes: 1000 });
    remembered.update(state(1));
    vi.advanceTimersByTime(50);
    await remembered.flush();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("refuses a state larger than maxBytes and keeps the last accepted one pending", async () => {
    const saved: State[] = [];
    const small = state(1);
    const maxBytes = rememberedStateBytes(small) + 4;
    const remembered = createRememberedState<State>({ load: async () => null, save: (value) => { saved.push(value); }, maxBytes });
    expect(remembered.update(small)).toBe(true);
    expect(remembered.update(state(1, "é".repeat(10)))).toBe(false);
    await remembered.flush();
    expect(saved).toEqual([small]);
  });

  it("measures compact UTF-8 JSON", () => {
    expect(rememberedStateBytes({ a: "é" })).toBe(new TextEncoder().encode('{"a":"é"}').length);
    expect(rememberedStateBytes(undefined)).toBe(0);
  });

  it("refuses a state that cannot be serialised", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const remembered = createRememberedState<unknown>({ load: async () => null, save: () => undefined, maxBytes: 1000 });
    expect(remembered.update(cyclic)).toBe(false);
  });

  it("saves one at a time, in order, and ignores a failed save", async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    const save = vi.fn(async (value: State) => {
      order.push(`start ${value.layout.items.width}`);
      if (value.layout.items.width === 1) {
        await first;
        throw new Error("save failed");
      }
      order.push(`end ${value.layout.items.width}`);
    });
    const remembered = createRememberedState<State>({ load: async () => null, save, maxBytes: 1000 });
    remembered.update(state(1));
    const one = remembered.flush();
    remembered.update(state(2));
    const two = remembered.flush();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["start 1"]);
    release();
    await expect(one).resolves.toBeUndefined();
    await expect(two).resolves.toBeUndefined();
    expect(order).toEqual(["start 1", "start 2", "end 2"]);
  });

  it("close flushes a pending state, then ignores updates, idempotently", async () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const remembered = createRememberedState<State>({ load: async () => null, save, maxBytes: 1000 });
    remembered.update(state(5));
    await remembered.close();
    expect(save).toHaveBeenCalledWith(state(5));
    expect(remembered.update(state(6))).toBe(false);
    vi.advanceTimersByTime(REMEMBERED_STATE_DEBOUNCE_MS * 2);
    await remembered.close();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("flush without a pending state saves nothing", async () => {
    const save = vi.fn();
    await createRememberedState<State>({ load: async () => null, save, maxBytes: 1000 }).flush();
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects invalid options", () => {
    expect(() => createRememberedState({ load: async () => null, save: () => undefined, maxBytes: 0 })).toThrow(/maxBytes/);
    expect(() => createRememberedState({ load: async () => null, save: () => undefined, maxBytes: 10, debounceMs: -1 }))
      .toThrow(/debounceMs/);
  });
});
