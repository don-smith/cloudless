// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COPIED_ICON_SVG,
  COPY_ICON_SVG,
  COPY_SUCCESS_DURATION_MS,
  copyButtonMarkup,
  createCopySuccessIndicator,
  setCopyButtonContent,
} from "./index";

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** The icon as the DOM serializes it. */
function serialized(svg: string): string {
  const host = document.createElement("div");
  host.innerHTML = svg;
  return host.innerHTML;
}

function shown(button: Element): "copy" | "copied" | null {
  return (button.querySelector("[data-teamarness-copy-icon]") as HTMLElement | null)?.dataset.teamarnessCopyIcon as never ?? null;
}

describe("copy icons", () => {
  it("are 24×24 stroke SVGs in the Shell icon style that follow the text color", () => {
    for (const svg of [COPY_ICON_SVG, COPIED_ICON_SVG]) {
      const host = document.createElement("div");
      host.innerHTML = svg;
      const element = host.querySelector("svg")!;
      expect(element.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(element.getAttribute("fill")).toBe("none");
      expect(element.getAttribute("stroke")).toBe("currentColor");
      expect(element.getAttribute("stroke-width")).toBe("2");
      expect(element.getAttribute("stroke-linecap")).toBe("round");
      expect(element.getAttribute("stroke-linejoin")).toBe("round");
      expect(element.getAttribute("aria-hidden")).toBe("true");
      expect(element.getAttribute("focusable")).toBe("false");
    }
    const copy = document.createElement("div");
    copy.innerHTML = COPY_ICON_SVG;
    // Two overlapping rounded rectangles; the success icon is a single check mark.
    expect(copy.querySelectorAll("rect[rx], path").length).toBe(2);
    const copied = document.createElement("div");
    copied.innerHTML = COPIED_ICON_SVG;
    expect(copied.querySelectorAll("polyline").length).toBe(1);
    expect(COPY_ICON_SVG).not.toBe(COPIED_ICON_SVG);
  });

  it("renders icon-only and labelled copy buttons with the same icon", () => {
    const iconOnly = document.createElement("button");
    setCopyButtonContent(iconOnly);
    expect(iconOnly.textContent).toBe("");
    expect(shown(iconOnly)).toBe("copy");
    expect(iconOnly.innerHTML).toBe(serialized(copyButtonMarkup()));

    const labelled = document.createElement("button");
    setCopyButtonContent(labelled, "Copy as Markdown");
    expect(labelled.textContent).toBe("Copy as Markdown");
    expect(shown(labelled)).toBe("copy");
    expect(labelled.querySelector("[data-teamarness-copy-icon]")?.innerHTML).toBe(serialized(COPY_ICON_SVG));
    expect(labelled.firstElementChild?.matches("[data-teamarness-copy-icon]")).toBe(true);
    expect(labelled.innerHTML).toBe(serialized(copyButtonMarkup("Copy as Markdown")));

    const escaped = document.createElement("button");
    escaped.innerHTML = copyButtonMarkup(`<b>"Tom" & 'Jerry'</b>`);
    expect(escaped.textContent).toBe(`<b>"Tom" & 'Jerry'</b>`);
    expect(escaped.querySelector("b")).toBeNull();
  });
});

describe("copy success indicator", () => {
  it("shows the success icon for about two seconds and then restores the copy icon", () => {
    vi.useFakeTimers();
    expect(COPY_SUCCESS_DURATION_MS).toBe(2000);
    const button = document.createElement("button");
    setCopyButtonContent(button, "Copy");
    const indicator = createCopySuccessIndicator();
    indicator.show(button);
    expect(shown(button)).toBe("copied");
    expect(button.querySelector("[data-teamarness-copy-icon]")?.innerHTML).toBe(serialized(COPIED_ICON_SVG));
    expect(button.textContent).toBe("Copy");
    vi.advanceTimersByTime(COPY_SUCCESS_DURATION_MS - 1);
    expect(shown(button)).toBe("copied");
    vi.advanceTimersByTime(1);
    expect(shown(button)).toBe("copy");
    expect(button.querySelector("[data-teamarness-copy-icon]")?.innerHTML).toBe(serialized(COPY_ICON_SVG));
  });

  it("cancels the pending restore on a repeated click and restarts on the next success", () => {
    vi.useFakeTimers();
    const first = document.createElement("button");
    const second = document.createElement("button");
    setCopyButtonContent(first); setCopyButtonContent(second);
    const indicator = createCopySuccessIndicator();
    indicator.show(first);
    vi.advanceTimersByTime(1500);
    indicator.cancel();
    expect(shown(first)).toBe("copy");
    indicator.show(first);
    vi.advanceTimersByTime(1500);
    expect(shown(first)).toBe("copied");
    // Another button's success restores the earlier one at once.
    indicator.show(second);
    expect(shown(first)).toBe("copy");
    expect(shown(second)).toBe("copied");
    vi.advanceTimersByTime(COPY_SUCCESS_DURATION_MS);
    expect(shown(second)).toBe("copy");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("carries the confirmation onto a re-rendered button for the same key only", () => {
    vi.useFakeTimers();
    const indicator = createCopySuccessIndicator();
    const original = document.createElement("button");
    setCopyButtonContent(original);
    indicator.show(original, "message-1");
    const replacement = document.createElement("button");
    setCopyButtonContent(replacement);
    const other = document.createElement("button");
    setCopyButtonContent(other);
    indicator.adopt(other, "message-2");
    indicator.adopt(replacement, "message-1");
    expect(shown(other)).toBe("copy");
    expect(shown(replacement)).toBe("copied");
    vi.advanceTimersByTime(COPY_SUCCESS_DURATION_MS);
    expect(shown(replacement)).toBe("copy");
    indicator.adopt(original, "message-1");
    expect(shown(original)).toBe("copy");
  });

  it("disposal cancels the pending restore and ignores later successes", () => {
    vi.useFakeTimers();
    const restored = vi.fn();
    const button = document.createElement("button");
    setCopyButtonContent(button);
    const indicator = createCopySuccessIndicator({ onRestore: restored });
    indicator.show(button);
    indicator.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(shown(button)).toBe("copy");
    indicator.show(button);
    expect(shown(button)).toBe("copy");
    expect(vi.getTimerCount()).toBe(0);
    indicator.dispose();
    expect(restored).toHaveBeenCalledTimes(1);
  });
});
