import type { Node } from "prosemirror-model";

export type HeadingLink = Readonly<{ slug: string; text: string; pos: number }>;

/** Presentation-only locations: copying and navigation share the same document-order allocation. */
export function headingLinks(doc: Node): HeadingLink[] {
  const allocated = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const headings: HeadingLink[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "heading") return;
    const text = node.textContent;
    const normalized = text.normalize("NFKC").toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s+/gu, "-").replace(/^-+|-+$/g, "");
    const base = [...normalized].slice(0, 128).join("").replace(/^-+|-+$/g, "") || "section";
    let suffix = nextSuffix.get(base) ?? 0;
    let slug = suffix === 0 ? base : `${base}-${suffix}`;
    while (allocated.has(slug)) slug = `${base}-${++suffix}`;
    nextSuffix.set(base, suffix + 1);
    allocated.add(slug);
    headings.push({ slug, text, pos });
  });
  return headings;
}
