import { expect, it } from "vitest";
import { PackageLinksRouter } from "./package-links";
import type { PackageHostSnapshot } from "./package-contracts";

const snapshot: PackageHostSnapshot = {
  revision: 1, state: "running", diagnostics: [],
  packages: [{ identity: "org.example.widgets", version: "1", displayName: "Widgets", source: "local", trust: "trusted_native_code_v1", uiContractDigest: "x" }],
  registrations: [{ expectedIdentity: "org.example.widgets", directory: "/fixture", override: true, tier: "team", status: { kind: "admitted" } }],
  instances: [{ key: { packageIdentity: "org.example.widgets", workspaceId: "w" }, lifecycle: "active", processGeneration: 2, mountState: "mounted" }],
};
function harness() {
  const destinations: unknown[] = [];
  const failures: string[] = [];
  let workspace: string | null = "w";
  let available = snapshot;
  let refresh: () => Promise<PackageHostSnapshot> = async () => available;
  const router = new PackageLinksRouter({
    workspace: () => workspace, blocked: () => false,
    refresh: () => refresh(),
    open: async (destination) => { destinations.push(destination); },
    clear: () => undefined,
    fail: (message) => { failures.push(message); },
  });
  return { router, destinations, failures, workspace: (value: string) => { workspace = value; },
    snapshot: (value: PackageHostSnapshot) => { available = value; }, refresh: (value: typeof refresh) => { refresh = value; } };
}
it("routes a custom path using actual Team override admission and rejects the opposite tier", async () => {
  const h = harness();
  await h.router.follow("teamarness://org.example.widgets.team/widgets/one#part");
  expect(h.destinations).toEqual([{ instance: snapshot.instances[0]!.key, tier: "team", generation: 2, target: { segments: ["widgets", "one"], fragment: "part" }, page: null }]);
  await h.router.follow("teamarness://org.example.widgets.personal/widgets/one");
  expect(h.destinations).toHaveLength(1);
  expect(h.failures.at(-1)).toMatch(/tier/);
});
it("rechecks unchanged links after lifecycle changes and opens Shell pages without a running UI", async () => {
  const h = harness();
  h.snapshot({ ...snapshot, instances: [{ ...snapshot.instances[0]!, lifecycle: "suspended" }] });
  await h.router.follow("teamarness://org.example.widgets.team/widgets/one");
  expect(h.destinations).toEqual([]);
  await h.router.follow("teamarness://org.example.widgets.team/_/configuration");
  expect(h.destinations).toHaveLength(1);
  h.snapshot(snapshot);
  await h.router.follow("teamarness://org.example.widgets.team/widgets/one");
  expect(h.destinations).toHaveLength(2);
});
it("discards availability results after a Workspace switch or newer follow", async () => {
  const h = harness();
  let finish!: (value: PackageHostSnapshot) => void;
  h.refresh(() => new Promise((resolve) => { finish = resolve; }));
  const pending = h.router.follow("teamarness://org.example.widgets.team/widgets/one");
  h.workspace("other"); finish(snapshot); await pending;
  expect(h.destinations).toEqual([]);
  h.workspace("w");
  const old = h.router.follow("teamarness://org.example.widgets.team/widgets/old");
  h.refresh(async () => snapshot);
  await h.router.follow("teamarness://org.example.widgets.team/widgets/new");
  finish(snapshot); await old;
  expect(h.destinations).toHaveLength(1);
});
it("never turns a failed availability read into not-found or routes malformed reserved paths", async () => {
  const h = harness();
  h.refresh(async () => { throw new Error("offline"); });
  await h.router.follow("teamarness://org.example.widgets.team/widgets/one");
  expect(h.failures).toEqual(["Could not establish Package availability. Retry the link."]);
  h.refresh(async () => snapshot);
  await h.router.follow("teamarness://org.example.widgets.team/_/unknown");
  expect(h.destinations).toEqual([]);
});
it("matches known refused Personal registration metadata for Shell pages but not resources", async () => {
  const h = harness();
  h.snapshot({ ...snapshot, packages: [], instances: [], registrations: [{ expectedIdentity: "org.example.widgets", directory: "/fixture", tier: "personal", override: false, status: { kind: "refused", code: "ui_contract_violation" } }] });
  await h.router.follow("teamarness://org.example.widgets.personal/_/about");
  expect(h.destinations).toHaveLength(1);
  expect(h.destinations[0]).toMatchObject({ tier: "personal", page: "about", generation: null });
  await h.router.follow("teamarness://org.example.widgets.team/_/about");
  await h.router.follow("teamarness://org.example.widgets.personal/widgets/one");
  expect(h.destinations).toHaveLength(1);
  expect(h.failures).toHaveLength(2);
});
it("follows a Package root as a plain select with no target, after the same availability and tier checks", async () => {
  const h = harness();
  await h.router.follow("teamarness://org.example.widgets.team/");
  expect(h.destinations).toEqual([{ instance: snapshot.instances[0]!.key, tier: "team", generation: 2, target: { segments: [] }, page: null }]);
  await h.router.follow("teamarness://org.example.widgets.personal/");
  expect(h.failures.at(-1)).toBe("This link addresses a different Package admission tier.");
  await h.router.follow("teamarness://org.example.missing.team/");
  expect(h.failures.at(-1)).toBe("This Package is not installed in this Workspace.");
  h.snapshot({ ...snapshot, instances: [{ ...snapshot.instances[0]!, lifecycle: "suspended" }] });
  await h.router.follow("teamarness://org.example.widgets.team/");
  expect(h.failures.at(-1)).toMatch(/unavailable/);
  await h.router.follow("teamarness://org.example.widgets.team/#part");
  expect(h.failures.at(-1)).toBe("Invalid Internal Link.");
  expect(h.destinations).toHaveLength(1);
});
it("passes the navigation intent through to the destination", async () => {
  const intents: unknown[] = [];
  const router = new PackageLinksRouter({
    workspace: () => "w", blocked: () => false, refresh: async () => snapshot, clear: () => undefined, fail: () => undefined,
    open: async (_destination, intent) => { intents.push(intent); },
  });
  await router.follow("teamarness://org.example.widgets.team/widgets/one");
  await router.follow("teamarness://org.example.widgets.team/widgets/one", () => true, "traverse");
  expect(intents).toEqual(["push", "traverse"]);
});
