import { describe, expect, it } from "vitest";
import { headingLinks } from "./heading-links";
import { schema } from "./schema";

function headings(...texts: string[]) {
  return schema.node("doc", null, texts.map((text) => schema.node("heading", { level: 2 }, text ? schema.text(text) : undefined)));
}

describe("heading links", () => {
  it("normalizes Unicode and strips symbols without dropping combining marks", () => {
    expect(headingLinks(headings("  Ａ Café! 中文  ", "İ A\u0301 x\u0308 _keep_ 🚀", "---", "" )).map((h) => h.slug))
      .toEqual(["a-café-中文", "i\u0307-á-ẍ-_keep_", "section", "section-1"]);
  });
  it("allocates across literal suffix collisions in document order", () => {
    expect(headingLinks(headings("A", "A-1", "A", "A-2", "A")).map((h) => h.slug))
      .toEqual(["a", "a-1", "a-2", "a-2-1", "a-3"]);
    expect(headingLinks(headings("A-1", "A", "A")).map((h) => h.slug)).toEqual(["a-1", "a", "a-2"]);
  });
  it("truncates at 128 scalar values before allocating suffixes and trimming", () => {
    const text = "𐐀".repeat(128);
    expect(headingLinks(headings(text + "Z", text, "a".repeat(127) + "-tail")).map((h) => h.slug))
      .toEqual(["𐐨".repeat(128), "𐐨".repeat(128) + "-1", "a".repeat(127)]);
  });
  it("reads inline text and positions without modifying the body", () => {
    const doc = schema.node("doc", null, [schema.node("paragraph", null, schema.text("before")),
      schema.node("heading", { level: 1 }, [schema.text("Hello "), schema.text("world", [schema.mark("strong")])])]);
    const before = doc.toJSON();
    expect(headingLinks(doc)).toEqual([{ slug: "hello-world", text: "Hello world", pos: 8 }]);
    expect(doc.toJSON()).toEqual(before);
  });
  it("keeps global collisions after normalization and scalar truncation", () => {
    expect(headingLinks(headings("Ｒｅｐｅａｔ", "repeat-1", "Repeat", "repeat-2", "repeat")).map(h => h.slug))
      .toEqual(["repeat", "repeat-1", "repeat-2", "repeat-2-1", "repeat-3"]);
    const base = "𐐨".repeat(128);
    expect(headingLinks(headings("𐐀".repeat(128) + "A", base + "B", base + "C")).map(h => h.slug))
      .toEqual([base, base + "-1", base + "-2"]);
  });

});
