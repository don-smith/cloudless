// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { renderMarkdown, renderMarkdownInto } from "./markdown";

describe("internal Markdown sources", () => {
  it.each([
    "cloudless://team.cloudless.backlog.team/tickets/" + "a".repeat(64),
    "cloudless://team.cloudless.documents.personal/documents/a#caf%c3%a9",
    "CLOUDLESS://bad-authority/tickets/%ZZ",
    "cloudless:not-an-address",
  ])("preserves %s without preflight and intercepts activation after sanitization", (href) => {
    const root = document.createElement("div");
    const follow = vi.fn();
    const cleanup = renderMarkdownInto(root, `[A **label**](${href})`, follow);
    const anchor = root.querySelector("a")!;
    expect(anchor.getAttribute("href")).toBe(href);
    expect(anchor.textContent).toBe("A label");
    expect(anchor.hasAttribute("target")).toBe(false);
    expect(anchor.hasAttribute("data-state")).toBe(false);
    expect(follow).not.toHaveBeenCalled();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    anchor.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(follow).toHaveBeenCalledExactlyOnceWith(href);
    cleanup();
    anchor.dispatchEvent(new MouseEvent("click", { cancelable: true }));
    expect(follow).toHaveBeenCalledTimes(1);
  });

  it("retains external links and blocks hostile schemes and attributes", () => {
    const root = document.createElement("div");
    const follow = vi.fn();
    const cleanup = renderMarkdownInto(root,
      '[web](https://example.com) [bad](javascript:alert%281%29) <a href="cloudless:bad" onclick="evil()">raw</a>', follow);
    const anchor = root.querySelector("a")!;
    expect(anchor.getAttribute("href")).toBe("https://example.com");
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(root.querySelector("[onclick]")).toBeNull();
    expect(root.querySelector('[href^="javascript:"]')).toBeNull();
    expect(follow).not.toHaveBeenCalled();
    expect(renderMarkdown("[app](cloudless:bad)")).not.toContain('_blank');
    cleanup();
  });
});
