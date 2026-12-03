// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { activateInternalLinkAnchors } from "./index";

it("intercepts sanitized internal anchors without lookups, preserves href/text, and disposes", () => {
  const root = document.createElement("div");
  root.innerHTML = '<a href="TeAmArNeSs:malformed" target="_blank"><b>Keep me</b></a><a href="https://example.com" target="_blank">External</a>';
  const follows: string[] = [];
  const dispose = activateInternalLinkAnchors(root, (href) => follows.push(href));
  expect(follows).toEqual([]);
  const internal = root.querySelector("a")!;
  const external = root.querySelectorAll("a")[1]!;
  expect(internal.getAttribute("href")).toBe("TeAmArNeSs:malformed");
  expect(internal.textContent).toBe("Keep me");
  expect(internal.hasAttribute("target")).toBe(false);
  expect(external.target).toBe("_blank");
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
  internal.firstChild!.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(follows).toEqual(["TeAmArNeSs:malformed"]);
  const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
  internal.dispatchEvent(middle);
  expect(middle.defaultPrevented).toBe(true);
  expect(follows).toEqual(["TeAmArNeSs:malformed", "TeAmArNeSs:malformed"]);
  const externalClick = new MouseEvent("click", { bubbles: true, cancelable: true });
  external.dispatchEvent(externalClick);
  expect(externalClick.defaultPrevented).toBe(false);
  dispose(); dispose();
  internal.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(follows).toHaveLength(2);
});
