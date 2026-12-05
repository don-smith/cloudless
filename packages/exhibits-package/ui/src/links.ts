import type { LinkTarget } from "@teamarness/package-ui-sdk";

/** Shared Snapshot Record IDs, never local Exhibit names or revision numbers. */
export function snapshotIdFromTarget(target: LinkTarget): string | null {
  return target.fragment === undefined && target.segments.length === 2
    && target.segments[0] === "snapshots" && /^[0-9a-f]{64}$/.test(target.segments[1]!)
    ? target.segments[1]! : null;
}
