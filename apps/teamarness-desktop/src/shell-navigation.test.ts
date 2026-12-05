import { describe, expect, it } from "vitest";
import { ShellNavigation, type NavigationEntry } from "./shell-navigation";

const entry = (address: string, label = address): NavigationEntry => ({ address, label, packageName: null, tier: null });
const HOME = entry("teamarness://shell/home", "Home");
const SETTINGS = entry("teamarness://shell/settings", "Workspace settings");
const BACKLOG = entry("teamarness://org.example.backlog.team/", "Backlog");
const TICKET_1 = entry("teamarness://org.example.backlog.team/tickets/1", "Ticket 1");
const TICKET_2 = entry("teamarness://org.example.backlog.team/tickets/2", "Ticket 2");
const DOCS = entry("teamarness://org.example.documents.team/", "Documents");
const DOC = entry("teamarness://org.example.documents.team/documents/a", "Doc A");
const DOC_H1 = entry("teamarness://org.example.documents.team/documents/a#intro", "Doc A");
const DOC_H2 = entry("teamarness://org.example.documents.team/documents/a#usage", "Doc A");
const DOC_B = entry("teamarness://org.example.documents.team/documents/b", "Doc B");
const CHANNEL = entry("teamarness://org.example.conversations.team/channels/c", "# general");
const MESSAGE = entry("teamarness://org.example.conversations.team/channels/c/messages/m", "Message in # general");
const CHANNEL_D = entry("teamarness://org.example.conversations.team/channels/d", "# random");

function addresses(navigation: ShellNavigation): readonly string[] {
  return navigation.entries().entries.map(({ address }) => address);
}

function started(...entries: NavigationEntry[]): ShellNavigation {
  const navigation = new ShellNavigation();
  navigation.switchWorkspace("w1");
  for (const value of entries) navigation.record(value, "push");
  return navigation;
}

describe("recording", () => {
  it("pushes distinct addresses and truncates forward entries", () => {
    const navigation = started(HOME, SETTINGS, TICKET_1);
    expect(addresses(navigation)).toEqual([HOME.address, SETTINGS.address, TICKET_1.address]);
    expect(navigation.entries().index).toBe(2);
    navigation.back();
    navigation.back();
    navigation.record(DOC, "push");
    expect(addresses(navigation)).toEqual([HOME.address, DOC.address]);
    expect(navigation.entries().index).toBe(1);
    expect(navigation.canGoForward()).toBe(false);
  });

  it("replaces the current entry for an explicit replace intent", () => {
    const navigation = started(HOME, SETTINGS);
    navigation.record(entry("teamarness://shell/settings/members"), "replace");
    expect(addresses(navigation)).toEqual([HOME.address, "teamarness://shell/settings/members"]);
    expect(navigation.entries().index).toBe(1);
  });

  it("records the first entry even for a replace intent", () => {
    const navigation = new ShellNavigation();
    navigation.switchWorkspace("w1");
    navigation.record(HOME, "replace");
    expect(addresses(navigation)).toEqual([HOME.address]);
  });

  it("replaces a same-Package root with the resource it restored, so one launch is one entry", () => {
    const navigation = started(HOME, BACKLOG);
    navigation.observeCurrentResource(TICKET_1);
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address]);
    navigation.observeCurrentResource(TICKET_2);
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address, TICKET_2.address]);
  });

  it("pushes a different Package's resource over a root", () => {
    const navigation = started(HOME, BACKLOG);
    navigation.observeCurrentResource(DOC);
    expect(addresses(navigation)).toEqual([HOME.address, BACKLOG.address, DOC.address]);
  });

  it("replaces when only the fragment differs, so caret movement through headings does not flood history", () => {
    const navigation = started(HOME, DOCS);
    navigation.observeCurrentResource(DOC);
    navigation.observeCurrentResource(DOC_H1);
    navigation.observeCurrentResource(DOC_H2);
    navigation.observeCurrentResource(DOC);
    expect(addresses(navigation)).toEqual([HOME.address, DOC.address]);
    navigation.observeCurrentResource(DOC_B);
    expect(addresses(navigation)).toEqual([HOME.address, DOC.address, DOC_B.address]);
  });

  it("drops the current address and ignores null reports", () => {
    const navigation = started(HOME, TICKET_1);
    expect(navigation.record(TICKET_1, "push")).toBe(false);
    expect(navigation.observeCurrentResource(TICKET_1)).toBe(false);
    expect(navigation.observeCurrentResource(null)).toBe(false);
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address]);
    expect(navigation.entries().index).toBe(1);
  });

  it("refreshes the label of a dropped duplicate", () => {
    const navigation = started(HOME, TICKET_1);
    navigation.observeCurrentResource({ ...TICKET_1, label: "Ticket 1 renamed" });
    expect(navigation.current()?.label).toBe("Ticket 1 renamed");
    expect(addresses(navigation)).toHaveLength(2);
  });

  it("never records a replay (traverse intent)", () => {
    const navigation = started(HOME, TICKET_1);
    expect(navigation.record(SETTINGS, "traverse")).toBe(false);
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address]);
    expect(navigation.entries().index).toBe(1);
  });

  it("records nothing before a Workspace is active", () => {
    const navigation = new ShellNavigation();
    expect(navigation.record(HOME, "push")).toBe(false);
    expect(navigation.observeCurrentResource(TICKET_1)).toBe(false);
    expect(navigation.entries()).toEqual({ entries: [], index: -1 });
    expect(navigation.back()).toBeNull();
  });

  it("bounds each Workspace history, dropping the oldest entries", () => {
    const navigation = new ShellNavigation({ maxEntries: 3 });
    navigation.switchWorkspace("w1");
    for (const value of [HOME, SETTINGS, TICKET_1, TICKET_2]) navigation.record(value, "push");
    expect(addresses(navigation)).toEqual([SETTINGS.address, TICKET_1.address, TICKET_2.address]);
    expect(navigation.entries().index).toBe(2);
  });
});

describe("traversal", () => {
  it("moves back and forward within bounds and returns the entry to replay", () => {
    const navigation = started(HOME, SETTINGS, TICKET_1);
    expect(navigation.canGoForward()).toBe(false);
    expect(navigation.forward()).toBeNull();
    expect(navigation.back()).toEqual(SETTINGS);
    expect(navigation.back()).toEqual(HOME);
    expect(navigation.canGoBack()).toBe(false);
    expect(navigation.back()).toBeNull();
    expect(navigation.entries().index).toBe(0);
    expect(navigation.forward()).toEqual(SETTINGS);
    expect(navigation.forward()).toEqual(TICKET_1);
    expect(navigation.forward()).toBeNull();
    expect(addresses(navigation)).toEqual([HOME.address, SETTINGS.address, TICKET_1.address]);
  });

  it("goes to an index in range other than the current one", () => {
    const navigation = started(HOME, SETTINGS, TICKET_1);
    expect(navigation.go(0)).toEqual(HOME);
    expect(navigation.entries().index).toBe(0);
    expect(navigation.go(0)).toBeNull();
    expect(navigation.go(3)).toBeNull();
    expect(navigation.go(-1)).toBeNull();
    expect(navigation.go(1.5)).toBeNull();
    expect(navigation.go(2)).toEqual(TICKET_1);
    expect(navigation.entries().index).toBe(2);
  });

  it("suppresses the report that confirms a pending traversal", () => {
    const navigation = started(HOME, BACKLOG);
    navigation.observeCurrentResource(TICKET_1);
    navigation.record(DOC, "push");
    // Back to Ticket 1; the replay mounts Backlog, which confirms the address once mounted.
    expect(navigation.back()).toEqual(TICKET_1);
    expect(navigation.pendingTraversal()).toBe(TICKET_1.address);
    expect(navigation.observeCurrentResource(TICKET_1)).toBe(false);
    expect(navigation.pendingTraversal()).toBeNull();
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address, DOC.address]);
    expect(navigation.canGoForward()).toBe(true);
    // Later selections after the confirmation are ordinary steps again.
    navigation.observeCurrentResource(TICKET_2);
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address, TICKET_2.address]);
  });

  it("keeps the index when a replay fails, so Back and Forward still work", () => {
    const navigation = started(HOME, TICKET_1, DOC);
    expect(navigation.back()).toEqual(TICKET_1);
    navigation.settleTraversal();
    expect(navigation.pendingTraversal()).toBeNull();
    expect(navigation.entries().index).toBe(1);
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address, DOC.address]);
    expect(navigation.forward()).toEqual(DOC);
    expect(navigation.back()).toEqual(TICKET_1);
    expect(navigation.back()).toEqual(HOME);
  });
});

describe("pending Package entries", () => {
  it("lets a followed link's Package confirm it with a coarser report, so Back still leaves it", () => {
    // Following a Message link; Conversations reports only the Channel.
    const navigation = started(HOME, DOC);
    navigation.record(MESSAGE, "push");
    expect(navigation.observeCurrentResource(CHANNEL)).toBe(true);
    expect(addresses(navigation)).toEqual([HOME.address, DOC.address, CHANNEL.address]);
    expect(navigation.current()?.label).toBe(CHANNEL.label);
    // Back replays Doc A, which confirms itself.
    expect(navigation.back()).toEqual(DOC);
    expect(navigation.observeCurrentResource(DOC)).toBe(false);
    expect(navigation.back()).toEqual(HOME);
    expect(navigation.entries().index).toBe(0);
    expect(navigation.forward()).toEqual(DOC);
    navigation.observeCurrentResource(DOC);
    expect(navigation.forward()).toEqual(CHANNEL);
    navigation.observeCurrentResource(CHANNEL);
    expect(addresses(navigation)).toEqual([HOME.address, DOC.address, CHANNEL.address]);
  });

  it("replaces a traversed Message entry with the Channel its Package reports, keeping forward history", () => {
    const navigation = started(HOME, MESSAGE, DOC);
    expect(navigation.back()).toEqual(MESSAGE);
    expect(navigation.observeCurrentResource(CHANNEL)).toBe(true);
    expect(addresses(navigation)).toEqual([HOME.address, CHANNEL.address, DOC.address]);
    expect(navigation.entries().index).toBe(1);
    expect(navigation.canGoForward()).toBe(true);
    expect(navigation.back()).toEqual(HOME);
  });

  it("does not push when a Workspace-switch replay of a Message entry reports its Channel", () => {
    const navigation = started(HOME, MESSAGE);
    navigation.switchWorkspace("w2");
    navigation.record(HOME, "push");
    expect(navigation.switchWorkspace("w1")).toEqual(MESSAGE);
    expect(navigation.pendingTraversal()).toBe(MESSAGE.address);
    navigation.observeCurrentResource(CHANNEL);
    expect(addresses(navigation)).toEqual([HOME.address, CHANNEL.address]);
    expect(navigation.entries().index).toBe(1);
  });

  it("does not leave a Shell page replayed by a Workspace switch pending", () => {
    const navigation = started(HOME, SETTINGS);
    navigation.switchWorkspace("w2");
    expect(navigation.switchWorkspace("w1")).toEqual(SETTINGS);
    expect(navigation.pendingTraversal()).toBeNull();
  });

  it("still pushes a different selection in the same Package after the entry is confirmed", () => {
    const navigation = started(HOME, MESSAGE);
    navigation.observeCurrentResource(CHANNEL);
    expect(navigation.observeCurrentResource(CHANNEL_D)).toBe(true);
    expect(addresses(navigation)).toEqual([HOME.address, CHANNEL.address, CHANNEL_D.address]);
  });

  it("pushes a different Package's report over a pending entry", () => {
    const navigation = started(HOME, MESSAGE);
    expect(navigation.observeCurrentResource(TICKET_1)).toBe(true);
    expect(addresses(navigation)).toEqual([HOME.address, MESSAGE.address, TICKET_1.address]);
  });
});

describe("Recent", () => {
  it("lists distinct visited addresses newest first, including traversals and pruned forward entries", () => {
    const navigation = started(HOME, TICKET_1, SETTINGS);
    navigation.back();
    navigation.record(DOC, "push");
    expect(navigation.recent().map(({ address }) => address)).toEqual([DOC.address, TICKET_1.address, SETTINGS.address, HOME.address]);
    navigation.go(0);
    expect(navigation.recent().map(({ address }) => address)).toEqual([HOME.address, DOC.address, TICKET_1.address, SETTINGS.address]);
  });

  it("drops replaced roots and fragments from Recent", () => {
    const navigation = started(HOME, DOCS);
    navigation.observeCurrentResource(DOC_H1);
    navigation.observeCurrentResource(DOC_H2);
    expect(navigation.recent().map(({ address }) => address)).toEqual([DOC_H2.address, HOME.address]);
  });

  it("limits Recent to 8 by default and to a requested count", () => {
    const navigation = started(HOME);
    for (let index = 0; index < 12; index += 1) navigation.record(entry(`teamarness://a.b.team/items/${index}`), "push");
    const recent = navigation.recent();
    expect(recent).toHaveLength(8);
    expect(recent[0]?.address).toBe("teamarness://a.b.team/items/11");
    expect(recent[7]?.address).toBe("teamarness://a.b.team/items/4");
    expect(navigation.recent(3)).toHaveLength(3);
  });
});

describe("Workspace isolation", () => {
  it("keeps one history per Workspace and returns the current entry to replay on a switch", () => {
    const navigation = new ShellNavigation();
    expect(navigation.switchWorkspace("w1")).toBeNull();
    navigation.record(HOME, "push");
    navigation.record(TICKET_1, "push");
    expect(navigation.switchWorkspace("w2")).toBeNull();
    expect(navigation.entries()).toEqual({ entries: [], index: -1 });
    expect(navigation.recent()).toEqual([]);
    navigation.record(HOME, "push");
    navigation.record(DOC, "push");
    navigation.back();
    expect(navigation.switchWorkspace("w1")).toEqual(TICKET_1);
    expect(addresses(navigation)).toEqual([HOME.address, TICKET_1.address]);
    expect(navigation.switchWorkspace("w2")).toEqual(HOME);
    expect(addresses(navigation)).toEqual([HOME.address, DOC.address]);
    expect(navigation.canGoForward()).toBe(true);
  });

  it("clears a pending traversal on a Workspace switch and stops recording with no Workspace", () => {
    const navigation = started(HOME, TICKET_1);
    navigation.back();
    navigation.switchWorkspace("w2");
    expect(navigation.pendingTraversal()).toBeNull();
    navigation.switchWorkspace(null);
    expect(navigation.record(SETTINGS, "push")).toBe(false);
    expect(navigation.switchWorkspace("w1")).toEqual(HOME);
  });
});
