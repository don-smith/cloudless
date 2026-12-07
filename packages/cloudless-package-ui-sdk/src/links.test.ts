import { describe, expect, it } from "vitest";
import {
  boundedLinkLabel, formatInternalLink, formatInternalLinkMarkdown, isInternalLinkHref,
  parseInternalLink,
} from "./index";

const address = "cloudless://dev.example.notes.personal/items/a%28b%29%20%C3%A9#h%3F%23";
const target = { packageIdentity: "dev.example.notes", tier: "personal" as const,
  segments: ["items", "a(b) é"], fragment: "h?#" };

describe("Internal Link grammar (ADR 0054)", () => {
  it("parses decoded targets and formats independent canonical literals", () => {
    expect(parseInternalLink(address)).toEqual(target);
    expect(formatInternalLink(target)).toBe(address);
    expect(parseInternalLink(address.replace("cloudless:", "ClOuDlEsS:"))).toEqual(target);
    expect(parseInternalLink("cloudless://a.b.team/a%252Fb")).toEqual({
      packageIdentity: "a.b", tier: "team", segments: ["a%2Fb"],
    });
    expect(formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["a%2Fb"] }))
      .toBe("cloudless://a.b.team/a%252Fb");
    expect(formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["!~*'()", "e\u0301"] }))
      .toBe("cloudless://a.b.team/%21~%2A%27%28%29/e%CC%81");
    expect(parseInternalLink("cloudless://a.b.team/_/about")?.segments).toEqual(["_", "about"]);
    // Path vocabulary, including unknown reserved destinations, is the router/adapter's job.
    expect(parseInternalLink("cloudless://a.b.team/_/future")?.segments).toEqual(["_", "future"]);
  });

  it.each([
    "", "https://a.b.team/x", " cloudless://a.b.team/x", "cloudless://a.b.team/x\n",
    "cloudless://A.b.team/x", "cloudless://a.b.Team/x", "cloudless://a.b.other/x",
    "cloudless://single.team/x", "cloudless://a.-b.team/x", "cloudless://a.b-.team/x",
    "cloudless://a.1b.team/x", "cloudless://a.b_c.team/x", "cloudless://a..b.team/x",
    "cloudless://user@a.b.team/x", "cloudless://a.b.team:12/x", "cloudless://a.b.team",
    "cloudless://a.b.team/#x", "cloudless://a.b.team//", "cloudless://a.b.team//x", "cloudless://a.b.team/x/",
    "cloudless://a.b.team/./x", "cloudless://a.b.team/x/../y", "cloudless://a.b.team/%2e%2E",
    "cloudless://a.b.team/a%2fb", "cloudless://a.b.team/a%5Cb", "cloudless://a.b.team/a\\b",
    "cloudless://a.b.team/x?query", "cloudless://a.b.team/x#h?q", "cloudless://a.b.team/x#",
    "cloudless://a.b.team/%", "cloudless://a.b.team/%GG", "cloudless://a.b.team/%C0%AF",
    "cloudless://a.b.team/%ED%A0%80", "cloudless://a.b.team/%00", "cloudless://a.b.team/%7F",
    "cloudless://a.b.team/%C2%85", "cloudless://a.b.team/x#%0A", "cloudless://a.b.team/\ud800",
  ])("rejects malformed input without URL normalization: %s", (href) => {
    expect(parseInternalLink(href)).toBeNull();
  });

  it("enforces exact URI and identity byte bounds without truncating addresses", () => {
    const prefix = "cloudless://a.b.team/";
    const href = prefix + "x".repeat(8192 - prefix.length);
    expect(parseInternalLink(href)?.segments[0]?.length).toBe(8192 - prefix.length);
    expect(parseInternalLink(href + "x")).toBeNull();
    expect(formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["x".repeat(8192 - prefix.length)] })).toBe(href);
    expect(() => formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["x".repeat(8193 - prefix.length)] })).toThrow();
    const identity = "a".repeat(63) + "." + "b".repeat(62) + ".c";
    expect(identity.length).toBe(128);
    expect(parseInternalLink(`cloudless://${identity}.team/x`)).not.toBeNull();
    expect(parseInternalLink(`cloudless://${identity}c.team/x`)).toBeNull();
    expect(parseInternalLink(`cloudless://${"a".repeat(64)}.b.team/x`)).toBeNull();
    expect(() => formatInternalLink({ ...target, segments: [".."] })).toThrow();
    expect(() => formatInternalLink({ ...target, fragment: "" })).toThrow();
  });

  it("accepts the Package root as the empty path, only with one slash and no fragment (ADR 0055)", () => {
    const root = { packageIdentity: "a.b", tier: "team" as const, segments: [] };
    expect(parseInternalLink("cloudless://a.b.team/")).toEqual(root);
    expect(formatInternalLink(root)).toBe("cloudless://a.b.team/");
    expect(formatInternalLink({ ...root, tier: "personal" })).toBe("cloudless://a.b.personal/");
    expect(parseInternalLink(formatInternalLink(root))).toEqual(root);
    expect(() => formatInternalLink({ ...root, fragment: "heading" })).toThrow();
    expect(parseInternalLink("cloudless://a.b.team")).toBeNull();
    expect(parseInternalLink("cloudless://a.b.team/#heading")).toBeNull();
  });

  it("keeps rejecting the Shell-reserved authority, so Shell addresses stay out of Packages", () => {
    for (const href of ["cloudless://shell/home", "cloudless://shell/settings", "cloudless://shell/settings/members", "cloudless://shell/"]) {
      expect(parseInternalLink(href)).toBeNull();
    }
    expect(() => formatInternalLink({ packageIdentity: "shell", tier: "team", segments: ["home"] })).toThrow();
  });

  it("recognizes malformed app links as app intents, without recognizing other schemes", () => {
    expect(isInternalLinkHref("ClOuDlEsS:bad")).toBe(true);
    expect(isInternalLinkHref("https://a.b/cloudless:")).toBe(false);
    expect(isInternalLinkHref("javascript:cloudless:")).toBe(false);
  });
});

describe("Markdown copy labels", () => {
  it("collapses line breaks and escapes Markdown delimiters, never target punctuation", () => {
    expect(formatInternalLinkMarkdown(target, "A [B]\\*C*_`D`\r\nnext (x)! <y>"))
      .toBe("[A \\[B\\]\\\\\\*C\\*\\_\\`D\\` next \\(x\\)\\! \\<y\\>](" + address + ")");
    expect(boundedLinkLabel("  title\nline  ")).toBe("title line");
  });
  it("bounds plain text by UTF-8 scalar boundaries, not escaped Markdown size", () => {
    expect(boundedLinkLabel("😀")).toBe("😀");
    expect(boundedLinkLabel("é".repeat(256))).toBe("é".repeat(256));
    expect(boundedLinkLabel("é".repeat(257))).toBe("é".repeat(256));
    expect(boundedLinkLabel("x".repeat(511) + "😀")).toBe("x".repeat(511));
    expect(() => boundedLinkLabel("\n  ")).toThrow();
    expect(() => boundedLinkLabel("a\u0000b")).toThrow();
    expect(() => boundedLinkLabel("\ud800")).toThrow();
  });
});

it("escapes named entities only when constructing Markdown from plain labels", () => {
  expect(formatInternalLinkMarkdown({ packageIdentity: "a.b", tier: "team", segments: ["one"] }, "&copy; &nbsp; A &amp; B & C"))
    .toBe("[\\&copy; \\&nbsp; A \\&amp; B \\& C](cloudless://a.b.team/one)");
  expect(() => boundedLinkLabel("Hello\tworld")).toThrow("Invalid Internal Link label");
});

// The bound applies to canonical encoding with the real authority, not just incoming spelling.
it.each(["a.b", "a".repeat(63) + "." + "b".repeat(62) + ".c"])("bounds canonical targets for %s", packageIdentity => {
  for (const tier of ["team", "personal"] as const) {
    for (const [raw, encoded] of [["!", "%21"], ["é", "%C3%A9"], ["😀", "%F0%9F%98%80"]]) {
      for (const fragment of [false, true]) {
        const prefix = `cloudless://${packageIdentity}.${tier}/` + (fragment ? "item#" : "");
        const count = Math.floor((8192 - prefix.length) / encoded!.length);
        const padding = "x".repeat(8192 - prefix.length - count * encoded!.length);
        const canonical = prefix + encoded!.repeat(count) + padding;
        const incoming = prefix + raw!.repeat(count) + padding;
        expect(canonical).toHaveLength(8192);
        const parsed = parseInternalLink(incoming);
        expect(parsed).not.toBeNull();
        expect(formatInternalLink(parsed!)).toBe(canonical);
        expect(parseInternalLink(canonical)).toEqual(parsed);
        expect(parseInternalLink(canonical.toLowerCase())).toEqual(parsed);
        expect(parseInternalLink(incoming + "x")).toBeNull();
        expect(parseInternalLink(canonical + "x")).toBeNull();
        const oversized = fragment ? { ...parsed!, fragment: parsed!.fragment + "x" }
          : { ...parsed!, segments: [parsed!.segments[0] + "x"] };
        expect(() => formatInternalLink(oversized)).toThrow("Internal Link exceeds 8 KiB");
      }
    }
  }
});

it("rejects malformed own-resource arrays and keeps dense targets stable", () => {
  for (const segments of [new Array<string>(1), Object.assign(new Array<string>(3), { 0: "items", 2: "one" }), [undefined], [""], new Array<string>(8193)]) {
    expect(() => formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: segments as string[] })).toThrow();
  }
  const link = { packageIdentity: "a.b", tier: "team" as const, segments: ["items", "é%!"], fragment: "heading" };
  expect(parseInternalLink(formatInternalLink(link))).toEqual(link);
  expect(parseInternalLink(formatInternalLink(parseInternalLink(formatInternalLink(link))!))).toEqual(link);
});

it("keeps generic control validation strict", () => {
  for (let code = 0; code <= 0x9f; code++) {
    if (code > 0x1f && code < 0x7f) continue;
    const control = String.fromCodePoint(code);
    expect(parseInternalLink(`cloudless://a.b.team/hello${encodeURIComponent(control)}world`)).toBeNull();
    if (control !== "\r" && control !== "\n") expect(() => boundedLinkLabel(`Hello${control}world`)).toThrow();
  }
});
