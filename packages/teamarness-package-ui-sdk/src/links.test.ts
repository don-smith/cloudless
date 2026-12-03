import { describe, expect, it } from "vitest";
import {
  boundedLinkLabel, formatInternalLink, formatInternalLinkMarkdown, isInternalLinkHref,
  parseInternalLink,
} from "./index";

const address = "teamarness://dev.example.notes.personal/items/a%28b%29%20%C3%A9#h%3F%23";
const target = { packageIdentity: "dev.example.notes", tier: "personal" as const,
  segments: ["items", "a(b) é"], fragment: "h?#" };

describe("Internal Link grammar (ADR 0054)", () => {
  it("parses decoded targets and formats independent canonical literals", () => {
    expect(parseInternalLink(address)).toEqual(target);
    expect(formatInternalLink(target)).toBe(address);
    expect(parseInternalLink(address.replace("teamarness:", "TeAmArNeSs:"))).toEqual(target);
    expect(parseInternalLink("teamarness://a.b.team/a%252Fb")).toEqual({
      packageIdentity: "a.b", tier: "team", segments: ["a%2Fb"],
    });
    expect(formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["a%2Fb"] }))
      .toBe("teamarness://a.b.team/a%252Fb");
    expect(formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["!~*'()", "e\u0301"] }))
      .toBe("teamarness://a.b.team/%21~%2A%27%28%29/e%CC%81");
    expect(parseInternalLink("teamarness://a.b.team/_/about")?.segments).toEqual(["_", "about"]);
    // Path vocabulary, including unknown reserved destinations, is the router/adapter's job.
    expect(parseInternalLink("teamarness://a.b.team/_/future")?.segments).toEqual(["_", "future"]);
  });

  it.each([
    "", "https://a.b.team/x", " teamarness://a.b.team/x", "teamarness://a.b.team/x\n",
    "teamarness://A.b.team/x", "teamarness://a.b.Team/x", "teamarness://a.b.other/x",
    "teamarness://single.team/x", "teamarness://a.-b.team/x", "teamarness://a.b-.team/x",
    "teamarness://a.1b.team/x", "teamarness://a.b_c.team/x", "teamarness://a..b.team/x",
    "teamarness://user@a.b.team/x", "teamarness://a.b.team:12/x", "teamarness://a.b.team",
    "teamarness://a.b.team/", "teamarness://a.b.team//x", "teamarness://a.b.team/x/",
    "teamarness://a.b.team/./x", "teamarness://a.b.team/x/../y", "teamarness://a.b.team/%2e%2E",
    "teamarness://a.b.team/a%2fb", "teamarness://a.b.team/a%5Cb", "teamarness://a.b.team/a\\b",
    "teamarness://a.b.team/x?query", "teamarness://a.b.team/x#h?q", "teamarness://a.b.team/x#",
    "teamarness://a.b.team/%", "teamarness://a.b.team/%GG", "teamarness://a.b.team/%C0%AF",
    "teamarness://a.b.team/%ED%A0%80", "teamarness://a.b.team/%00", "teamarness://a.b.team/%7F",
    "teamarness://a.b.team/%C2%85", "teamarness://a.b.team/x#%0A", "teamarness://a.b.team/\ud800",
  ])("rejects malformed input without URL normalization: %s", (href) => {
    expect(parseInternalLink(href)).toBeNull();
  });

  it("enforces exact URI and identity byte bounds without truncating addresses", () => {
    const prefix = "teamarness://a.b.team/";
    const href = prefix + "x".repeat(8192 - prefix.length);
    expect(parseInternalLink(href)?.segments[0]?.length).toBe(8192 - prefix.length);
    expect(parseInternalLink(href + "x")).toBeNull();
    expect(formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["x".repeat(8192 - prefix.length)] })).toBe(href);
    expect(() => formatInternalLink({ packageIdentity: "a.b", tier: "team", segments: ["x".repeat(8193 - prefix.length)] })).toThrow();
    const identity = "a".repeat(63) + "." + "b".repeat(62) + ".c";
    expect(identity.length).toBe(128);
    expect(parseInternalLink(`teamarness://${identity}.team/x`)).not.toBeNull();
    expect(parseInternalLink(`teamarness://${identity}c.team/x`)).toBeNull();
    expect(parseInternalLink(`teamarness://${"a".repeat(64)}.b.team/x`)).toBeNull();
    expect(() => formatInternalLink({ ...target, segments: [".."] })).toThrow();
    expect(() => formatInternalLink({ ...target, fragment: "" })).toThrow();
  });

  it("recognizes malformed app links as app intents, without recognizing other schemes", () => {
    expect(isInternalLinkHref("TeAmArNeSs:bad")).toBe(true);
    expect(isInternalLinkHref("https://a.b/teamarness:")).toBe(false);
    expect(isInternalLinkHref("javascript:teamarness:")).toBe(false);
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
    .toBe("[\\&copy; \\&nbsp; A \\&amp; B \\& C](teamarness://a.b.team/one)");
  expect(() => boundedLinkLabel("Hello\tworld")).toThrow("Invalid Internal Link label");
});
