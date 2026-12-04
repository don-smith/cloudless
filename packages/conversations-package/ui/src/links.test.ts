import Ajv from 'ajv';
import contract from '../../ui-contract.json';
import { typedPackageClient, type PackageValue } from "@teamarness/package-ui-sdk";
import { createFakePackageClient } from "@teamarness/package-ui-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { ConversationsController } from "./controller";
import type { ConversationsContract } from "./contract.generated";

const channel = "0".repeat(32);
const other = "1".repeat(32);
const id = "a".repeat(32);
const epoch = "e".repeat(32);
const snapshot = { availability: "current", channels: [
  { id: channel, slug: "general", canHide: false, unreadCount: 0 },
  { id: other, slug: "other", canHide: true, unreadCount: 0 },
] };
const message = (id: string, position: string) => ({ id, position, author: "Alice", markdown: "Body", isLocal: false });
const target = (messageId = id) => ({ segments: ["channels", other, "messages", messageId] });
const signal = () => new AbortController().signal;
function setup(overrides: Record<string, (value: PackageValue) => PackageValue | Promise<PackageValue>> = {}) {
  const requests: string[] = [];
  let events: PackageValue[] = [];
  let resync = false;
  let jump: ConversationsContract["requests"]["conversations.channel.jump"]["response"] = { messages: [message(id, "40")], pending: [], epoch, revision: "1", target: "ready", older: "opaque-old", newer: "opaque-new" };
  const fake = createFakePackageClient({ contract, requests: {
    "conversations.snapshot": () => snapshot,
    "conversations.draft.get": () => ({ text: "" }),
    "conversations.draft.set": () => ({}),
    "conversations.channel.open": (): ConversationsContract["requests"]["conversations.channel.open"]["response"] => { requests.push("head"); return { messages: [message("tail", "99")], epoch, revision: "1" }; },
    "conversations.channel.jump": () => { requests.push("jump"); return jump; },
    "conversations.channel.window.page": (value): ConversationsContract["requests"]["conversations.channel.window.page"]["response"] => {
      const direction = (value as { direction: string }).direction;
      requests.push(direction);
      return { messages: [message(direction, direction === "older" ? "30" : "50"), message(id, "40")], pending: [], epoch, revision: "1" };
    },
    // Like the store, answer only events after the requested cursor, with the head as both cursors.
    "conversations.channel.changes": (value) => {
      const after = BigInt((value as { after: string }).after);
      const head = events.reduce((max, event) => {
        const revision = BigInt((event as { revision: string }).revision);
        return revision > max ? revision : max;
      }, 1n);
      const later = events.filter(event => BigInt((event as { revision: string }).revision) > after);
      return { events: later, continuation: String(head), highWater: String(head), resyncRequired: resync };
    },
    "conversations.channel.resolve": () => ({ messages: [message(id, "40")], pending: [], missing: [] }),
    ...overrides,
  } });
  const controller = new ConversationsController(typedPackageClient<ConversationsContract>(fake.client), () => undefined);
  return { controller, requests, fake, setEvents: (value: PackageValue[]) => { events = value; },
    setResync: () => { resync = true; }, setJump: (value: typeof jump) => {
      const validate = new Ajv().compile({ ...contract.$defs.windowPage, $defs: contract.$defs });
      expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
      jump = value;
    } };
}

describe("Channel and Message links", () => {
  it("skips general restoration, reports Channel and preserves its draft across repeated jumps", async () => {
    const { controller, requests } = setup();
    await controller.initialize(true);
    expect(requests).toEqual([]);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    controller.editDraft("unsent");
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    expect(controller.draft).toBe("unsent");
    expect(controller.currentResource).toEqual({ target: { segments: ["channels", other] }, label: "#other" });
    expect(controller.state.jump?.targetId).toBe(id);
    expect(requests).toEqual(["jump", "jump"]);
    controller.dispose();
  });
  it("keeps unknown and unsupported targets explicit through snapshot updates", async () => {
    const { controller, requests } = setup();
    await controller.initialize(true);
    await controller.navigate({ segments: ["channels", "f".repeat(32)] }, signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    expect(controller.state.warning).toBe("Channel not found");
    expect(controller.currentResource).toBeNull();
    await controller.navigate({ ...target(), fragment: "no" }, signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    expect(controller.state.warning).toBe("Unsupported Conversations link");
    expect(controller.state.selectedChannelId).toBeNull();
    expect(requests).toEqual([]);
    controller.dispose();
  });
  it("extends both edges without duplicates, excludes disjoint live tails, and returns explicitly to latest", async () => {
    const { controller, setEvents, requests } = setup();
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    setEvents([{ kind: "insert", id: "tail", position: "99", revision: "2", status: "ready", message: message("tail", "99") }]);
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    expect(controller.state.messages.map(row => row.id)).toEqual([id]);
    await controller.loadOlder();
    await controller.loadNewer();
    expect(controller.state.messages.map(row => row.id)).toEqual(["older", id, "newer"]);
    expect(requests).not.toContain("head");
    // Paging replays from the captured cursor; the feed must stay healthy and keep replaying.
    expect(controller.state.feedError).toBe(false);
    setEvents([
      { kind: "insert", id: "tail", position: "99", revision: "2", status: "ready", message: message("tail", "99") },
      { kind: "insert", id: "between", position: "45", revision: "3", status: "ready", message: message("between", "45") },
    ]);
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    await vi.waitFor(() => expect(controller.state.messages.map(row => row.id)).toEqual(["older", id, "between", "newer"]));
    expect(controller.state.feedError).toBe(false);
    await controller.jumpToLatest();
    expect(controller.state.jump).toBeNull();
    expect(requests.at(-1)).toBe("head");
    controller.dispose();
  });
  it("reopens around the target on epoch reset instead of walking head pages", async () => {
    const { controller, requests, setResync } = setup();
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    setResync();
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    expect(requests).toEqual(["jump", "jump"]);
    expect(controller.state.jump?.targetId).toBe(id);
    controller.dispose();
  });
  it("keeps the known Channel for a missing Message", async () => {
    const { controller, setJump } = setup();
    setJump({ messages: [], pending: [], epoch, revision: "1", target: "missing" });
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    expect(controller.state.warning).toBe("Message not found");
    expect(controller.currentResource?.target.segments).toEqual(["channels", other]);
    controller.dispose();
  });
  it("resolves pending target readiness in place and preserves unavailable as distinct from missing", async () => {
    const { controller, setJump } = setup();
    setJump({ messages: [], pending: [{ id, position: "40", status: "pending" }], epoch, revision: "1", target: "pending" });
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    expect(controller.state.jump?.status).toBe("pending");
    const sequence = controller.state.jump?.sequence;
    await controller.retryPending();
    expect(controller.state.jump?.status).toBe("ready");
    expect(controller.state.jump?.sequence).toBe(sequence);
    setJump({ messages: [], pending: [{ id, position: "40", status: "unavailable" }], epoch, revision: "1", target: "unavailable" });
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    expect(controller.state.jump?.status).toBe("unavailable");
    expect(controller.state.warning).toBeNull();
    controller.dispose();
  });
  it("reopens a previously missing target when its insertion arrives after the jump watermark", async () => {
    const { controller, setJump, setEvents, requests } = setup();
    setJump({ messages: [], pending: [], epoch, revision: "1", target: "missing" });
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    setJump({ messages: [message(id, "40")], pending: [], epoch, revision: "2", target: "ready" });
    setEvents([{ kind: "insert", id, position: "40", revision: "2", status: "ready", message: message(id, "40") }]);
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    expect(controller.state.jump?.status).toBe("ready");
    expect(controller.state.warning).toBeNull();
    expect(requests).toEqual(["jump", "jump"]);
    controller.dispose();
  });
  it("accepts adjacent live rows only at exhausted edges", async () => {
    const { controller, setJump, setEvents } = setup();
    setJump({ messages: [message(id, "40")], pending: [], epoch, revision: "1", target: "ready" });
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    setEvents([{ kind: "insert", id: "adjacent", position: "41", revision: "2", status: "ready", message: message("adjacent", "41") }]);
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    expect(controller.state.messages.map(row => row.id)).toEqual([id, "adjacent"]);
    controller.dispose();
  });
  it("cancels outstanding jump results on another link, local same-Channel selection, and disposal", async () => {
    const pending: ((value: PackageValue) => void)[] = [];
    const fake = createFakePackageClient({ contract, requests: {
      "conversations.snapshot": () => snapshot,
      "conversations.draft.get": () => ({ text: "" }),
      "conversations.channel.jump": () => new Promise<PackageValue>(resolve => pending.push(resolve)),
      "conversations.channel.open": () => ({ messages: [message("head", "99")], epoch, revision: "1" }),
    } });
    const controller = new ConversationsController(typedPackageClient<ConversationsContract>(fake.client), () => undefined);
    await controller.initialize(true);
    const old = controller.navigate(target(), signal());
    const next = controller.navigate(target("b".repeat(32)), signal());
    pending[1]!({ messages: [message("b".repeat(32), "50")], pending: [], epoch, revision: "1", target: "ready" });
    await next;
    pending[0]!({ messages: [message(id, "40")], pending: [], epoch, revision: "1", target: "ready" });
    await old;
    expect(controller.state.messages[0]?.id).toBe("b".repeat(32));
    const aborted = new AbortController();
    const delayed = controller.navigate(target(), aborted.signal);
    aborted.abort();
    await controller.selectChannel(other);
    pending[2]!({ messages: [message(id, "40")], pending: [], epoch, revision: "1", target: "ready" });
    await delayed;
    expect(controller.state.jump).toBeNull();
    expect(controller.state.messages[0]?.id).toBe("head");
    const last = controller.navigate(target(), signal());
    controller.dispose();
    pending[3]!({ messages: [message(id, "40")], pending: [], epoch, revision: "1", target: "ready" });
    await last;
    expect(controller.state.messages).toEqual([]);
  });

  it("replays insertions across a newly paged edge instead of losing changes read during paging", async () => {
    let resolvePage!: (value: PackageValue) => void;
    const { controller, setEvents } = setup({
      "conversations.channel.window.page": () => new Promise<PackageValue>(resolve => { resolvePage = resolve; }),
    });
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    const paging = controller.loadOlder();
    setEvents([{ kind: "insert", id: "late", position: "35", revision: "2", status: "ready", message: message("late", "35") }]);
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    expect(controller.state.messages.map(row => row.id)).toEqual([id]);
    resolvePage({ messages: [message("older", "30")], pending: [], epoch, revision: "1", older: "another-opaque-cursor" });
    await paging;
    expect(controller.state.messages.map(row => row.id)).toEqual(["older", "late", id]);
    controller.dispose();
  });
  it("keeps operational failures retryable rather than reporting deletion", async () => {
    let failed = true;
    const { controller } = setup({ "conversations.channel.jump": () => {
      if (failed) throw new Error("storage failure");
      return { messages: [message(id, "40")], pending: [], epoch, revision: "1", target: "ready" };
    } });
    await controller.initialize(true);
    await controller.navigate(target(), signal());
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    expect(controller.state.warning).toBe("Conversation history is temporarily unavailable.");
    expect(controller.state.olderError).toBe(true);
    failed = false;
    await controller.retryOlder();
    expect(controller.state.jump?.status).toBe("ready");
    expect(controller.state.retryingHead).toBe(false);
    expect(controller.state.warning).toBeNull();
    controller.dispose();
  });
  it("clears a pending target when its navigation aborts after a resync", async () => {
    const { controller, setResync } = setup();
    await controller.initialize(true);
    const abort = new AbortController();
    await controller.navigate(target(), abort.signal);
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    setResync();
    await controller.applySnapshot(snapshot as import("./index").ConversationSnapshot);
    abort.abort();
    expect(controller.state.jump).toBeNull();
    expect(controller.currentResource).toBeNull();
    controller.dispose();
  });

});

it("opens the Provider guide's literal Channel and Message examples with existing 32-hex Port IDs", async () => {
  const source = (await import("../../backend/src/guide.rs?raw")).default.split("#[cfg(test)]")[0]!;
  const hrefs = [...source.matchAll(/teamarness:\/\/dev\.teamarness\.conversations\.team\/channels\/[0-9a-f]{32}(?:\/messages\/[0-9a-f]{32})?/g)].map(m => m[0]);
  expect(hrefs).toHaveLength(2);
  const { parseInternalLink } = await import("@teamarness/package-ui-sdk");
  const { controller, requests } = setup(); await controller.initialize(true);
  for (const href of hrefs) await controller.navigate(parseInternalLink(href)!, signal());
  expect(requests).toEqual(["head", "jump"]); expect(controller.state.jump?.targetId).toBe(id); controller.dispose();
});
