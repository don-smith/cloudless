import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("Shell layout", () => {
  const css = readFileSync(join(import.meta.dirname, "styles.css"), "utf8");
  const html = readFileSync(join(import.meta.dirname, "../index.html"), "utf8");

  it("keeps the selected content in the stretching row when the notification row is hidden", () => {
    // `[hidden]` removes the notification row from the grid; without explicit rows the
    // content would fall into its `auto` row and a Package frame would collapse to 150px.
    expect(css).toMatch(/grid-template-rows: auto auto minmax\(0, 1fr\);/);
    expect(css).toMatch(/\.shell-toolbar \{ grid-row: 1; \}/);
    expect(css).toMatch(/\.shell-notifications \{ grid-row: 2; \}/);
    expect(css).toMatch(/\.selected-content \{ grid-row: 3; \}/);
    expect(html).toMatch(/id="shell-notifications"[^>]*hidden/);
  });
});
