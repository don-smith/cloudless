import type { Node } from "prosemirror-model";

export type HeadingLink = Readonly<{ slug: string; text: string; pos: number }>;

/** Presentation-only locations: copying and navigation share the same document-order allocation. */
export function headingLinks(doc: Node): HeadingLink[] {
  const allocated = new Set<string>();
  const headings: HeadingLink[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "heading") return;
    const text = node.textContent;
    const normalized = text.normalize("NFKC").toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s+/gu, "-").replace(/^-+|-+$/g, "");
    const base = [...normalized].slice(0, 128).join("").replace(/^-+|-+$/g, "") || "section";
    let slug = base;
    for (let suffix = 1; allocated.has(slug); suffix += 1) slug = `${base}-${suffix}`;
    allocated.add(slug);
    headings.push({ slug, text, pos });
  });
  return headings;
}
