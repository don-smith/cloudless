import { describe, expect, it } from "vitest";
import {
  formatShellAddress, formatShellLinkMarkdown, isPackageRootAddress, packageAuthority, packageRootAddress, parseShellAddress,
  shellAddressLabel, unwrapLinkInput, withoutFragment, type ShellAddress,
} from "./shell-address";

describe("Shell addresses (ADR 0055)", () => {
  it.each<[string, ShellAddress]>([
    ["cloudless://shell/home", { page: "home" }],
    ["cloudless://shell/settings", { page: "settings", tab: "general" }],
    ["cloudless://shell/settings/members", { page: "settings", tab: "members" }],
    ["cloudless://shell/settings/packages", { page: "settings", tab: "packages" }],
  ])("parses and formats %s", (href, address) => {
    expect(parseShellAddress(href)).toEqual({ ok: true, address });
    expect(formatShellAddress(address)).toBe(href);
  });

  it("decodes path segments once, like Package addresses, and formats canonically", () => {
    expect(parseShellAddress("ClOuDlEsS://shell/home")).toEqual({ ok: true, address: { page: "home" } });
    expect(parseShellAddress("cloudless://shell/%68ome")).toEqual({ ok: true, address: { page: "home" } });
    expect(parseShellAddress("cloudless://shell/settings%2Fmembers")).toEqual({ ok: false, reason: "Invalid Shell address." });
  });

  it("leaves addresses with another authority to the Package router", () => {
    for (const href of ["cloudless://a.b.team/x", "cloudless://a.b.team/", "cloudless://shells/home", "cloudless://shell.team/home", "https://shell/home", "", "cloudless:shell", "cloudless://shell:1/home"]) {
      expect(parseShellAddress(href)).toBeNull();
    }
  });

  it.each([
    "cloudless://shell/about", "cloudless://shell/settings/general", "cloudless://shell/settings/unknown",
    "cloudless://shell/home/more", "cloudless://shell/Home",
  ])("fails an unknown Shell path with an explicit reason: %s", (href) => {
    expect(parseShellAddress(href)).toEqual({ ok: false, reason: "Unsupported Shell page link." });
  });

  it.each([
    "cloudless://shell", "cloudless://shell/", "cloudless://shell/home/", "cloudless://shell//home",
    "cloudless://shell/home#top", "cloudless://shell/home?x=1", "cloudless://SHELL/home",
    "cloudless://shell/home\n", "cloudless://shell/home ", "cloudless://shell/%", "cloudless://shell/%00",
    "cloudless://shell/./home", "cloudless://shell/settings/../home", "cloudless://shell/\ud800",
  ])("fails a malformed Shell address without normalizing it: %s", (href) => {
    expect(parseShellAddress(href)).toEqual({ ok: false, reason: "Invalid Shell address." });
  });

  it("enforces the 8 KiB address bound", () => {
    const prefix = "cloudless://shell/";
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
    expect(packageRootAddress("org.example.widgets", "team")).toBe("cloudless://org.example.widgets.team/");
    expect(packageRootAddress("org.example.widgets", "personal")).toBe("cloudless://org.example.widgets.personal/");
    expect(() => packageRootAddress("shell", "team")).toThrow();
  });

  it("recognizes roots, authorities and fragments of canonical addresses", () => {
    expect(isPackageRootAddress("cloudless://a.b.team/")).toBe(true);
    expect(isPackageRootAddress("cloudless://a.b.team/x")).toBe(false);
    expect(isPackageRootAddress("cloudless://shell/home")).toBe(false);
    expect(packageAuthority("cloudless://a.b.team/x/y#z")).toBe("a.b.team");
    expect(packageAuthority("cloudless://a.b.team/")).toBe("a.b.team");
    expect(packageAuthority("cloudless://shell/home")).toBeNull();
    expect(withoutFragment("cloudless://a.b.team/x#h")).toBe("cloudless://a.b.team/x");
    expect(withoutFragment("cloudless://a.b.team/x")).toBe("cloudless://a.b.team/x");
  });
});

describe("pasted link input", () => {
  it.each([
    ["cloudless://a.b.team/x", "cloudless://a.b.team/x"],
    ["  cloudless://shell/home\n", "cloudless://shell/home"],
    ["[Widget \\[one\\]](cloudless://a.b.team/widgets/one)", "cloudless://a.b.team/widgets/one"],
    ["[A \\(b\\)](cloudless://a.b.team/a%28b%29#h)", "cloudless://a.b.team/a%28b%29#h"],
    ["  [Home](cloudless://shell/home)  ", "cloudless://shell/home"],
    ["<cloudless://a.b.team/x>", "cloudless://a.b.team/x"],
    ["<cloudless://shell/settings/members>", "cloudless://shell/settings/members"],
  ])("unwraps %s", (input, href) => {
    expect(unwrapLinkInput(input)).toBe(href);
  });

  it("leaves other text alone for the router to reject", () => {
    for (const input of ["[a](b) and more", "text [a](cloudless://a.b.team/x)", "<a> <b>", "[unclosed(cloudless://a.b.team/x)", "plain words"]) {
      expect(unwrapLinkInput(input)).toBe(input.trim());
    }
  });

  it("formats a Shell address as a Markdown link that the address bar unwraps back to the address", () => {
    const markdown = formatShellLinkMarkdown({ page: "settings", tab: "members" }, "Workspace settings — Members [x]");
    expect(markdown).toBe("[Workspace settings — Members \\[x\\]](cloudless://shell/settings/members)");
    expect(unwrapLinkInput(markdown)).toBe("cloudless://shell/settings/members");
  });
});
