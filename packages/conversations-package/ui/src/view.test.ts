// @vitest-environment happy-dom
import { typedPackageClient, type CurrentResource } from "@teamarness/package-ui-sdk";
import { createFakePackageClient } from "@teamarness/package-ui-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { ConversationsController } from "./controller";
import type { ConversationsContract } from "./contract.generated";
import { ConversationsView } from "./view";

const channel = "0".repeat(32);
const id = "a".repeat(32);
const epoch = "e".repeat(32);
const snapshot = { availability: "current", channels: [{ id: channel, slug: "general", canHide: false, unreadCount: 0 }] };
const row = { id, position: "40", author: "agent", markdown: "Never put this private body in the label", isLocal: false };
function setup() {
  const fake = createFakePackageClient({ requests: {
    "conversations.snapshot": () => snapshot,
    "conversations.channel.jump": () => ({ messages: [row], pending: [], epoch, revision: "1", target: "ready", older: "older", newer: "newer" }),
    "conversations.draft.get": () => ({ text: "" }),
  } });
  const root = document.createElement("div");
  document.body.append(root);
  const controller = new ConversationsController(typedPackageClient<ConversationsContract>(fake.client), () => view?.render());
  const copied: CurrentResource[] = [];
  const view = new ConversationsView(root, controller, "Conversations", () => undefined, resource => { copied.push(resource); });
  return { root, controller, view, copied };
}

describe("Message link presentation", () => {
  it("copies displayed author/channel labels before Agent information without selecting a Message", async () => {
    const { root, controller, view, copied } = setup();
    await controller.initialize(true);
    controller.applyPrincipals({ available: true, cursor: "1", principals: [{ identity: "agent", principalId: "a", kind: "agent", stewardPrincipalId: "p", name: "Helper", fingerprint: "agent" }] });
    await controller.navigate({ segments: ["channels", channel, "messages", id] }, new AbortController().signal);
    await vi.waitFor(() => expect(controller.state.loading).toBe(false));
    const line = root.querySelector(".message-author-line")!;
    expect([...line.children].map(child => child.className)).toEqual(["message-author", "message-copy-link", "message-agent-attribution"]);
    const copy = line.querySelector<HTMLButtonElement>(".message-copy-link")!;
    expect(copy.getAttribute("aria-label")).toBe("Copy message link");
    expect(copy.type).toBe("button");
    copy.focus(); copy.click();
    expect(copied).toEqual([{ target: { segments: ["channels", channel, "messages", id] }, label: "Message by Helper in #general" }]);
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
    controller.applyPrincipals({ available: true, cursor: "1", principals: [] });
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
