// @vitest-environment happy-dom
import Ajv from "ajv";
import { typedPackageClient, type CurrentResource, type PackageValue } from "@teamarness/package-ui-sdk";
import { createFakePackageClient } from "@teamarness/package-ui-sdk/testing";
import uiContract from "../../ui-contract.json";
import { describe, expect, it, vi } from "vitest";
import { ConversationsController } from "./controller";
import type { ConversationsContract } from "./contract.generated";
import { ConversationsView } from "./view";

const channel = "0".repeat(32);
const id = "a".repeat(32);
const epoch = "e".repeat(32);
const snapshot = { availability: "current", channels: [{ id: channel, slug: "general", canHide: false, unreadCount: 0 }] };
const agent = "c".repeat(64);
const row = { id, position: "40", author: agent, markdown: "Never put this private body in the label", isLocal: false };
function setup(post: () => PackageValue | Promise<PackageValue> = () => ({ ok: true })) {
  const fake = createFakePackageClient({ contract: uiContract, requests: {
    "conversations.snapshot": () => snapshot,
    "conversations.channel.jump": () => ({ messages: [row], pending: [], epoch, revision: "1", target: "ready", older: "older", newer: "newer" }),
    "conversations.draft.get": () => ({ text: "" }),
    "conversations.draft.set": () => ({}),
    "conversations.message.post": post,
  } });
  const root = document.createElement("div");
  document.body.append(root);
  const controller = new ConversationsController(typedPackageClient<ConversationsContract>(fake.client), () => view?.render());
  const copied: CurrentResource[] = [];
  const view = new ConversationsView(root, controller, "Conversations", () => undefined, resource => { copied.push(resource); });
  return { root, controller, view, copied, calls: fake.calls };
}
/** `applyPrincipals` takes what `conversations.principals` delivers, so its input must be a valid event. */
function principalsEvent(value: ConversationsContract["subscriptions"]["conversations.principals"]["event"]) {
  const validate = new Ajv().compile({ ...uiContract.subscriptions["conversations.principals"].event, $defs: uiContract.$defs });
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
  return value;
}

describe("Message link presentation", () => {
  it("copies displayed author/channel labels before Agent information without selecting a Message", async () => {
    const { root, controller, view, copied } = setup();
    await controller.initialize(true);
    controller.applyPrincipals(principalsEvent({ available: true, cursor: "1", principals: [{ identity: agent, principalId: "d".repeat(64), kind: "agent", stewardPrincipalId: "e".repeat(64), name: "Helper", fingerprint: agent.slice(0, 12) }] }));
    await controller.navigate({ segments: ["channels", channel, "messages", id] }, new AbortController().signal);
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    const line = root.querySelector(".message-author-line")!;
    expect([...line.children].map(child => child.className)).toEqual(["message-author", "teamarness-inline-copy-link message-copy-link", "message-agent-attribution"]);
    const copy = line.querySelector<HTMLButtonElement>(".message-copy-link")!;
    expect(copy.getAttribute("aria-label")).toBe("Copy message link");
    expect(copy.type).toBe("button");
    copy.focus(); copy.click();
    // The request is unchanged by the SDK inline copy link, which asks one microtask after the click.
    await vi.waitFor(() => expect(copied).toEqual([{ target: { segments: ["channels", channel, "messages", id] }, label: "Message by Helper in #general" }]));
    expect(copy.classList.contains("teamarness-inline-copy-link")).toBe(true);
    expect(copy.title).toBe("Copy link");
    expect(copy.closest(".message")?.classList.contains("teamarness-inline-copy-host")).toBe(true);
    expect(controller.currentResource?.target.segments).toEqual(["channels", channel]);
    controller.dispose(); view.dispose(); root.remove();
  });
  it("scrolls once per jump, transiently highlights, and never tail-follows a jump window", async () => {
    vi.useFakeTimers();
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
    const { root, controller, view } = setup();
    await controller.initialize(true);
    const target = { segments: ["channels", channel, "messages", id] };
    await controller.navigate(target, new AbortController().signal);
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".message--link-target")?.getAttribute("data-message-id")).toBe(id);
    expect(root.textContent).toContain("Jump to latest");
    expect(root.textContent).toContain("Load newer messages");
    const history = root.querySelector<HTMLElement>(".message-history")!;
    Object.defineProperty(history, "scrollHeight", { configurable: true, value: 1000 });
    history.scrollTop = 42;
    controller.applyPrincipals(principalsEvent({ available: true, cursor: "1", principals: [] }));
    expect(history.scrollTop).toBe(42);
    expect(scroll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2500);
    expect(root.querySelector(".message--link-target")).toBeNull();
    await controller.navigate(target, new AbortController().signal);
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    expect(scroll).toHaveBeenCalledTimes(2);
    controller.dispose(); view.dispose(); root.remove(); scroll.mockRestore(); vi.useRealTimers();
  });
});

describe("message composer", () => {
  const hintText = "Enter sends; Shift+Enter adds a line. Supports Markdown.";
  async function ready(post?: () => PackageValue | Promise<PackageValue>) {
    const context = setup(post);
    await context.controller.initialize(true);
    await context.controller.navigate({ segments: ["channels", channel, "messages", id] }, new AbortController().signal);
    await vi.waitFor(() => expect(context.controller.state.loading).toBe(false));
    const textarea = context.root.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    const type = (text: string) => { textarea.value = text; textarea.dispatchEvent(new Event("input", { bubbles: true })); };
    const press = (init: KeyboardEventInit & { keyCode?: number }) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
      if (init.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: init.keyCode });
      textarea.dispatchEvent(event);
      return event;
    };
    const posts = () => context.calls.filter(call => call.operation === "conversations.message.post");
    const done = () => { context.controller.dispose(); context.view.dispose(); context.root.remove(); };
    return { ...context, textarea, type, press, posts, done };
  }

  it("labels the textarea Message, with the send keys and Markdown behind an information control", async () => {
    const { root, textarea, done } = await ready();
    const label = root.querySelector<HTMLLabelElement>(".composer label")!;
    expect(label.textContent).toBe("Message");
    expect(label.htmlFor).toBe(textarea.id);
    const info = root.querySelector<HTMLButtonElement>(".composer button.composer-hint-info")!;
    expect(info.type).toBe("button");
    expect(info.getAttribute("aria-label")).toBe("About sending messages");
    const tooltip = root.querySelector<HTMLElement>(".composer [role=tooltip]")!;
    expect(tooltip.textContent).toBe(hintText);
    expect(info.getAttribute("aria-describedby")).toBe(tooltip.id);
    expect(textarea.getAttribute("aria-describedby")).toBe(tooltip.id);
    // No other visible send-keys hint remains in the composer.
    const visible = [...root.querySelectorAll(".composer *")].filter(node => !node.closest("[role=tooltip]") && node.childElementCount === 0);
    expect(visible.map(node => node.textContent).join(" ")).not.toMatch(/Enter|Markdown/);
    expect(tooltip.hidden).toBe(true);
    info.dispatchEvent(new Event("focus"));
    expect(tooltip.hidden).toBe(false);
    info.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(tooltip.hidden).toBe(true);
    info.click();
    expect(tooltip.hidden).toBe(false);
    info.dispatchEvent(new Event("blur"));
    expect(tooltip.hidden).toBe(true);
    done();
  });

  it("sends with Enter and clears the textarea once acknowledged", async () => {
    const { textarea, type, press, posts, done } = await ready();
    type("hello");
    expect(press({}).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(posts().map(call => call.payload)).toEqual([{ channelId: channel, markdown: "hello" }]));
    await vi.waitFor(() => expect(textarea.value).toBe(""));
    done();
  });

  it("leaves Shift+Enter, IME composition Enter and modified Enter to the textarea", async () => {
    const { type, press, posts, done } = await ready();
    type("line");
    expect(press({ shiftKey: true }).defaultPrevented).toBe(false);
    expect(press({ isComposing: true }).defaultPrevented).toBe(false);
    expect(press({ keyCode: 229 }).defaultPrevented).toBe(false);
    await Promise.resolve();
    expect(posts()).toEqual([]);
    done();
  });

  it("ignores Enter in an empty or whitespace-only composer, without submitting the form", async () => {
    const { root, type, press, posts, done } = await ready();
    const submit = vi.spyOn(root.querySelector<HTMLFormElement>("form.composer")!, "requestSubmit");
    type("");
    expect(press({}).defaultPrevented).toBe(true);
    type("  \n ");
    expect(press({}).defaultPrevented).toBe(true);
    // Submitting would show the browser's "fill out this field" bubble for the required textarea.
    expect(submit).not.toHaveBeenCalled();
    expect(posts()).toEqual([]);
    done();
  });

  it("does not send again with Enter while a send is in flight", async () => {
    let acknowledge!: (value: PackageValue) => void;
    const { root, type, press, posts, done } = await ready(() => new Promise(resolve => { acknowledge = resolve; }));
    type("first");
    press({});
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(root.querySelector<HTMLButtonElement>(".composer button[type=submit]")!.disabled).toBe(true);
    type("second");
    expect(press({}).defaultPrevented).toBe(true);
    await Promise.resolve();
    expect(posts()).toHaveLength(1);
    acknowledge({ ok: true });
    done();
  });
});
