import { describe, expect, it } from "vitest";
import type { Installation, Membership, PrincipalsSnapshot, Workspace } from "./contracts";
import { presentMembers } from "./member-presentation";

const local = "a".repeat(64);
const remote = "1".repeat(64);
const installation: Installation = { identity: local, displayName: "Device" };
const workspaceId = "00112233445566778899aabbccddeeff";
const workspace: Workspace = { id: workspaceId, name: "Team", createdBy: local, createdAtUnixMs: 0 };
const membership: Membership = {
  workspaceId, epoch: "2", version: "b".repeat(64),
  members: [{ identity: remote, role: "member", principalId: "c".repeat(64), kind: "person", stewardPrincipalId: null }, { identity: local, role: "manager", principalId: "d".repeat(64), kind: "person", stewardPrincipalId: null }],
};
const person = (identity: string, name: string | null) => ({ principalId: identity === local ? "d".repeat(64) : "c".repeat(64), kind: "person" as const, stewardPrincipalId: null, keys: [identity], name, fingerprint: identity.slice(0, 12) });
const names = (principals: PrincipalsSnapshot["principals"]): PrincipalsSnapshot => ({ workspaceId, cursor: "1", principals });

describe("Workspace Person presentation", () => {
  it("calls a Member unnamed until its name arrives, separate from the device label", async () => {
    const rows = await presentMembers(installation, workspace, membership);
    expect(rows[0]!.name).toBe("Unnamed Member");
    expect(rows[0]?.devices[0]?.label).toBe("Original device");
    expect(rows[1]!.name).not.toBe(installation.displayName);
  });

  it("shows Unicode and duplicate names as text, marking duplicates without identities", async () => {
    const rows = await presentMembers(installation, workspace, membership, names([person(remote, "👩‍💻"), person(local, "👩‍💻")]));
    expect(rows.map(({ name }) => name)).toEqual(["👩‍💻", "👩‍💻"]);
    expect(rows.map(({ duplicateName }) => duplicateName)).toEqual([true, true]);
    const distinct = await presentMembers(installation, workspace, membership, names([person(remote, "Ada"), person(local, "Grace")]));
    expect(distinct.map(({ duplicateName }) => duplicateName)).toEqual([false, false]);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08, TEAM.SYS.ID-R06
  it("shows grouped devices only to their Person and the original Manager", async () => {
    const original = membership.members[0]!;
    const laptop = { ...original, identity: "7".repeat(64), deviceLabel: "Laptop" };
    const creatorCompanion = { ...membership.members[1]!, identity: "8".repeat(64), role: "member" as const, deviceLabel: "Companion" };
    const third = { ...original, identity: "9".repeat(64), principalId: "e".repeat(64) };
    const roster = { ...membership, members: [...membership.members, laptop, creatorCompanion, third] };
    const profiles = names([person(remote, "Ada"), person(local, "Grace")]);
    const rows = (identity: string) => presentMembers({ ...installation, identity }, workspace, roster, profiles);
    const manager = await rows(local);
    expect(manager.map(({ name }) => name)).toEqual(["Ada", "Grace", "Unnamed Member"]);
    expect(manager[0]?.devices.map(({ label, canRemove }) => [label, canRemove])).toEqual([["Original device", true], ["Laptop", true]]);
    expect(manager[2]).toMatchObject({ canRemovePerson: true, devices: [{ canRemove: false }] });
    const owner = await rows(laptop.identity);
    expect(owner[0]).toMatchObject({ canRemovePerson: false, devices: [{ canRemove: true }, { canRemove: false, isCurrent: true }] });
    expect(owner[1]?.devices).toEqual([]);
    const companion = await rows(creatorCompanion.identity);
    expect(companion[0]).toMatchObject({ canRemovePerson: false, devices: [] });
    expect(companion[1]?.devices.every(({ canRemove }) => !canRemove)).toBe(true);
    expect((await rows(third.identity))[0]?.devices).toEqual([]);
  });

  // Verifies: TEAM.SYS.SHELL-R04, TEAM.SYS.MEM-R08
  it("qualifies matching labels identically in the Manager and This device projections", async () => {
    const original = membership.members[0]!;
    const first = { ...original, identity: "7".repeat(64), deviceLabel: "Laptop" };
    const second = { ...original, identity: "8".repeat(64), deviceLabel: "Laptop" };
    const named = { ...original, identity: "9".repeat(64), deviceLabel: "Laptop (device 1)" };
    const members = [...membership.members, second, named, first];
    const devices = async (identity: string, rows: Membership["members"]) =>
      (await presentMembers({ ...installation, identity }, workspace, { ...membership, members: rows }))
        .find(({ principalId }) => principalId === original.principalId)!.devices;
    const manager = await devices(local, members);
    expect(manager.find(({ identity }) => identity === first.identity)).toMatchObject({ label: "Laptop (device 2)", canRemove: true });
    expect(manager.find(({ identity }) => identity === second.identity)).toMatchObject({ label: "Laptop (device 3)", canRemove: true });
    expect(manager.find(({ identity }) => identity === named.identity)?.label).toBe("Laptop (device 1)");
    expect(manager.find(({ identity }) => identity === original.identity)?.label).toBe("Original device");
    const own = await devices(second.identity, [...members].reverse());
    expect(own.find(({ isCurrent }) => isCurrent)).toMatchObject({ label: "Laptop (device 3)", identity: second.identity, canRemove: false });
    expect(own.find(({ identity }) => identity === first.identity)).toMatchObject({ label: "Laptop (device 2)", canRemove: true });
  });

  it("does not inherit names from a different Workspace", async () => {
    const other = { ...names([person(remote, "Other")]), workspaceId: "f".repeat(32) };
    const before = (await presentMembers(installation, workspace, membership))[0]!.name;
    expect((await presentMembers(installation, workspace, membership, other))[0]!.name).toBe(before);
    expect((await presentMembers(installation, workspace, membership, names([person(remote, null)])))[0]!.name).toBe(before);
    expect(before).toBe("Unnamed Member");
  });
});

describe("Workspace Agent presentation", () => {
  const agentIdentity = "e".repeat(64);
  const agentId = "f".repeat(64);
  const agent = { identity: agentIdentity, role: "member" as const, principalId: agentId, kind: "agent" as const, stewardPrincipalId: "c".repeat(64) };
  const agentRow = { principalId: agentId, kind: "agent" as const, stewardPrincipalId: "c".repeat(64), keys: [agentIdentity], name: "Helper <script>", fingerprint: agentIdentity.slice(0, 12) };
  const roster = { ...membership, members: [...membership.members, agent] };
  const profiles = names([person(remote, "Remote steward"), person(local, "Manager"), agentRow]);

  it("shows kind and steward without identities, and Manager removal without rename", async () => {
    const rows = await presentMembers(installation, workspace, roster, profiles);
    expect(rows[2]).toMatchObject({ name: "Helper <script>", indicator: "Agent · stewarded by Remote steward", role: "Member", canRemoveAgent: true, canRenameAgent: false, agentId, duplicateName: false });
    // The Agent's Principal ID is kept for the remove and rename calls, never rendered; the key is not kept at all.
    expect(JSON.stringify(rows)).not.toContain(agentIdentity.slice(0, 12));
    expect(rows[0]!.canRemoveAgent).toBe(false);
  });

  it("allows the custodian to rename and remove, but not unrelated members", async () => {
    const custodian = { identity: remote, displayName: "Steward" };
    const custodianRoster = { ...roster, members: [...membership.members, { ...agent, localAgentCustody: true }] };
    expect((await presentMembers(custodian, workspace, custodianRoster, profiles))[2]).toMatchObject({ canRemoveAgent: true, canRenameAgent: true });
    const unrelated = { ...roster, members: [...roster.members, { identity: "9".repeat(64), role: "member" as const, principalId: "8".repeat(64), kind: "person" as const, stewardPrincipalId: null }] };
    expect((await presentMembers({ identity: "9".repeat(64), displayName: "Member" }, workspace, unrelated, profiles))[2]).toMatchObject({ canRemoveAgent: false, canRenameAgent: false });
  });
});
