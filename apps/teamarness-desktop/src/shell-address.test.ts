import { describe, expect, it } from "vitest";
import {
  formatShellAddress, formatShellLinkMarkdown, isPackageRootAddress, packageAuthority, packageRootAddress, parseShellAddress,
  shellAddressLabel, unwrapLinkInput, withoutFragment, type ShellAddress,
} from "./shell-address";

describe("Shell addresses (ADR 0055)", () => {
  it.each<[string, ShellAddress]>([
    ["teamarness://shell/home", { page: "home" }],
    ["teamarness://shell/settings", { page: "settings", tab: "general" }],
    ["teamarness://shell/settings/members", { page: "settings", tab: "members" }],
    ["teamarness://shell/settings/packages", { page: "settings", tab: "packages" }],
  ])("parses and formats %s", (href, address) => {
    expect(parseShellAddress(href)).toEqual({ ok: true, address });
    expect(formatShellAddress(address)).toBe(href);
  });

  it("decodes path segments once, like Package addresses, and formats canonically", () => {
    expect(parseShellAddress("TeAmArNeSs://shell/home")).toEqual({ ok: true, address: { page: "home" } });
    expect(parseShellAddress("teamarness://shell/%68ome")).toEqual({ ok: true, address: { page: "home" } });
    expect(parseShellAddress("teamarness://shell/settings%2Fmembers")).toEqual({ ok: false, reason: "Invalid Shell address." });
  });

  it("leaves addresses with another authority to the Package router", () => {
    for (const href of ["teamarness://a.b.team/x", "teamarness://a.b.team/", "teamarness://shells/home", "teamarness://shell.team/home", "https://shell/home", "", "teamarness:shell", "teamarness://shell:1/home"]) {
      expect(parseShellAddress(href)).toBeNull();
    }
  });

  it.each([
    "teamarness://shell/about", "teamarness://shell/settings/general", "teamarness://shell/settings/unknown",
    "teamarness://shell/home/more", "teamarness://shell/Home",
  ])("fails an unknown Shell path with an explicit reason: %s", (href) => {
    expect(parseShellAddress(href)).toEqual({ ok: false, reason: "Unsupported Shell page link." });
  });

  it.each([
    "teamarness://shell", "teamarness://shell/", "teamarness://shell/home/", "teamarness://shell//home",
    "teamarness://shell/home#top", "teamarness://shell/home?x=1", "teamarness://SHELL/home",
    "teamarness://shell/home\n", "teamarness://shell/home ", "teamarness://shell/%", "teamarness://shell/%00",
    "teamarness://shell/./home", "teamarness://shell/settings/../home", "teamarness://shell/\ud800",
  ])("fails a malformed Shell address without normalizing it: %s", (href) => {
    expect(parseShellAddress(href)).toEqual({ ok: false, reason: "Invalid Shell address." });
  });

  it("enforces the 8 KiB address bound", () => {
    const prefix = "teamarness://shell/";
    expect(parseShellAddress(prefix + "x".repeat(8192 - prefix.length))).toEqual({ ok: false, reason: "Unsupported Shell page link." });
    expect(parseShellAddress(prefix + "x".repeat(8193 - prefix.length))).toEqual({ ok: false, reason: "Invalid Shell address." });
    expect(parseShellAddress(prefix + "é".repeat(4096))).toEqual({ ok: false, reason: "Invalid Shell address." });
  });

  it("labels Shell pages", () => {
    expect(shellAddressLabel({ page: "home" })).toBe("Home");
    expect(shellAddressLabel({ page: "settings", tab: "general" })).toBe("Workspace settings");
    expect(shellAddressLabel({ page: "settings", tab: "members" })).toBe("Members");
    expect(shellAddressLabel({ page: "settings", tab: "packages" })).toBe("Packages");
  });
});

describe("Package roots and canonical address helpers", () => {
  it("formats Package roots with the SDK grammar", () => {
    expect(packageRootAddress("org.example.widgets", "team")).toBe("teamarness://org.example.widgets.team/");
    expect(packageRootAddress("org.example.widgets", "personal")).toBe("teamarness://org.example.widgets.personal/");
    expect(() => packageRootAddress("shell", "team")).toThrow();
  });

  it("recognizes roots, authorities and fragments of canonical addresses", () => {
    expect(isPackageRootAddress("teamarness://a.b.team/")).toBe(true);
    expect(isPackageRootAddress("teamarness://a.b.team/x")).toBe(false);
    expect(isPackageRootAddress("teamarness://shell/home")).toBe(false);
    expect(packageAuthority("teamarness://a.b.team/x/y#z")).toBe("a.b.team");
    expect(packageAuthority("teamarness://a.b.team/")).toBe("a.b.team");
    expect(packageAuthority("teamarness://shell/home")).toBeNull();
    expect(withoutFragment("teamarness://a.b.team/x#h")).toBe("teamarness://a.b.team/x");
    expect(withoutFragment("teamarness://a.b.team/x")).toBe("teamarness://a.b.team/x");
  });
});

describe("pasted link input", () => {
  it.each([
    ["teamarness://a.b.team/x", "teamarness://a.b.team/x"],
    ["  teamarness://shell/home\n", "teamarness://shell/home"],
    ["[Widget \\[one\\]](teamarness://a.b.team/widgets/one)", "teamarness://a.b.team/widgets/one"],
    ["[A \\(b\\)](teamarness://a.b.team/a%28b%29#h)", "teamarness://a.b.team/a%28b%29#h"],
    ["  [Home](teamarness://shell/home)  ", "teamarness://shell/home"],
    ["<teamarness://a.b.team/x>", "teamarness://a.b.team/x"],
    ["<teamarness://shell/settings/members>", "teamarness://shell/settings/members"],
  ])("unwraps %s", (input, href) => {
    expect(unwrapLinkInput(input)).toBe(href);
  });

  it("leaves other text alone for the router to reject", () => {
    for (const input of ["[a](b) and more", "text [a](teamarness://a.b.team/x)", "<a> <b>", "[unclosed(teamarness://a.b.team/x)", "plain words"]) {
      expect(unwrapLinkInput(input)).toBe(input.trim());
    }
  });

  it("formats a Shell address as a Markdown link that the address bar unwraps back to the address", () => {
    const markdown = formatShellLinkMarkdown({ page: "settings", tab: "members" }, "Workspace settings — Members [x]");
    expect(markdown).toBe("[Workspace settings — Members \\[x\\]](teamarness://shell/settings/members)");
    expect(unwrapLinkInput(markdown)).toBe("teamarness://shell/settings/members");
  });
});
