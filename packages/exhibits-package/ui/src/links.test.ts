import { expect, it } from "vitest";
import { snapshotIdFromTarget } from "./links";

it("accepts only exact full Snapshot Record IDs without fragments", () => {
  expect(snapshotIdFromTarget({ segments: ["snapshots", "1".repeat(64)] })).toBe("1".repeat(64));
  for (const segments of [["snapshots", "demo"], ["snapshots", "A".repeat(64)], ["snapshots", "1".repeat(63)],
    ["drafts", "1".repeat(64)], ["snapshots", "1".repeat(64), "latest"], ["snapshots"]]) {
    expect(snapshotIdFromTarget({ segments })).toBeNull();
  }
  expect(snapshotIdFromTarget({ segments: ["snapshots", "1".repeat(64)], fragment: "heading" })).toBeNull();
});
