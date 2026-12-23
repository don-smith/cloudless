import { Schema } from "prosemirror-model";
import type { NodeSpec } from "prosemirror-model";

/**
 * The kinds of a `preserved_block`, with the label its frame shows. Import makes only `table` and
 * `html` ones; `front_matter` is what a tree an older build wrote may still hold.
 */
export const PRESERVED_LABELS: Readonly<Record<string, string>> = Object.freeze({
  table: "Table · preserved Markdown",
  front_matter: "Front matter · preserved Markdown",
  html: "HTML · preserved Markdown",
});

/** The label of a frame. An unknown kind never reaches the editor: the Backend refuses the tree. */
export function preservedLabel(kind: unknown): string {
  return PRESERVED_LABELS[String(kind)] ?? PRESERVED_LABELS.html!;
}

/**
 * The one body schema that the UI and the Backend share.
 *
 * `loro-prosemirror` stores a Document as `{nodeName, attributes, children}` maps of exactly these
 * node and mark names, and the Rust Markdown core (`backend/src/markdown/schema.rs`) reads and
 * writes the same tree. A change here is a change to the body format: the committed fixtures in
 * `fixtures/body-trees/` pin both sides to it.
 *
 * Lists store no spacing (`tight`): Canonical Markdown writes them tight whenever that is safe.
 *
 * A GFM table is `table` > `table_row` > `table_header` | `table_cell`. The first row is the header
 * row. Cells hold inline text and marks, with no hard break (GFM has none in a cell). Only header
 * cells carry `align`; a body cell shows its column's header alignment. Rows may differ in length,
 * as concurrent edits leave them: the Backend writes every row as wide as the widest.
 */
/** A column alignment, or `null` for none. */
export type Align = "left" | "center" | "right" | null;

/** The alignment a pasted header cell carries, from `data-align` or the HTML `align` attribute. */
function alignOf(dom: HTMLElement): Align {
  const value = (dom.getAttribute("data-align") ?? dom.getAttribute("align") ?? "").toLowerCase();
  return value === "left" || value === "center" || value === "right" ? value : null;
}

/**
 * Whether a pasted list item is a task item: this editor's `data-checked`, or else a checkbox that
 * is the item's first child (GitHub's rendered task lists). `null` is an ordinary item.
 */
function pastedChecked(dom: HTMLElement): boolean | null {
  const marked = dom.getAttribute("data-checked");
  if (marked === "true" || marked === "false") return marked === "true";
  const first = dom.firstElementChild;
  const box = first?.tagName === "P" ? first.firstElementChild : first;
  if (box?.tagName !== "INPUT" || box.getAttribute("type") !== "checkbox") return null;
  return box.hasAttribute("checked");
}

// The span attributes exist because `prosemirror-tables` reads them; GFM has no spans, so nothing
// sets them to anything but 1, and a pasted span is not kept. The Rust core writes and accepts
// exactly these values.
const cellAttrs = {
  colspan: { default: 1 },
  rowspan: { default: 1 },
  colwidth: { default: null },
};

const tableNodes: Record<string, NodeSpec> = {
  table: {
    content: "table_row+",
    group: "block",
    tableRole: "table",
    isolating: true,
    parseDOM: [{ tag: "table" }],
    toDOM: () => ["div", { class: "table-scroll" }, ["table", { class: "documents-table" }, ["tbody", 0]]],
  },
  table_row: {
    content: "(table_cell | table_header)*",
    tableRole: "row",
    parseDOM: [{ tag: "tr" }],
    toDOM: () => ["tr", 0],
  },
  table_cell: {
    content: "text*",
    attrs: cellAttrs,
    tableRole: "cell",
    isolating: true,
    parseDOM: [{ tag: "td", getAttrs: () => ({}) }],
    toDOM: () => ["td", 0],
  },
  table_header: {
    content: "text*",
    attrs: { ...cellAttrs, align: { default: null } },
    tableRole: "header_cell",
    isolating: true,
    parseDOM: [{ tag: "th", getAttrs: (dom) => ({ align: alignOf(dom as HTMLElement) }) }],
    toDOM: (node) => ["th", { "data-align": node.attrs.align as Align }, 0],
  },
};

export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "inline*", group: "block", parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
    blockquote: { content: "block+", group: "block", parseDOM: [{ tag: "blockquote" }], toDOM: () => ["blockquote", 0] },
    horizontal_rule: { group: "block", parseDOM: [{ tag: "hr" }], toDOM: () => ["div", ["hr"]] },
    heading: {
      attrs: { level: { default: 1 } },
      content: "text*",
      group: "block",
      defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
      toDOM: (node) => [`h${String(node.attrs.level)}`, 0],
    },
    code_block: {
      content: "text*",
      group: "block",
      code: true,
      defining: true,
      marks: "",
      attrs: { params: { default: "" } },
      parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
      toDOM: () => ["pre", ["code", 0]],
    },
    // YAML front matter, without its `---` delimiters: the Backend writes them. It is only ever the
    // first block of the body (`guard.ts` keeps it there; the Backend refuses any other place). It
    // has no `parseDOM`: a paste never makes a second one. `code` makes Enter insert a line break
    // and keeps input rules and marks out of it. The label "Front matter" is the frame's
    // `data-label`, shown by the stylesheet, so it is never editable text and needs no node view.
    front_matter: {
      content: "text*",
      group: "block",
      code: true,
      defining: true,
      isolating: true,
      marks: "",
      toDOM: () => ["div", { class: "front-matter", "data-label": "Front matter" }, ["pre", { "aria-label": "Front matter YAML", spellcheck: "false" }, 0]],
    },
    // Source the Backend keeps verbatim. It has no `parseDOM`: the schema never turns Markdown or
    // HTML into one (R11). Only a clipboard frame comes back as one (`preserved.ts`): a copy inside
    // the editor, or a frame of a known kind from outside it, which reads the same.
    // `isolating` keeps a neighbouring block from joining its text.
    preserved_block: {
      content: "text*",
      group: "block",
      code: true,
      marks: "",
      atom: true,
      isolating: true,
      selectable: true,
      draggable: true,
      attrs: { kind: { default: "html" } },
      toDOM: (node) => ["figure", { class: "preserved-block", "data-kind": String(node.attrs.kind) }, ["figcaption", preservedLabel(node.attrs.kind)], ["pre", 0]],
    },
    ordered_list: {
      content: "list_item+",
      group: "block",
      attrs: { order: { default: 1 } },
      parseDOM: [{ tag: "ol", getAttrs: (dom) => ({ order: Number((dom as HTMLElement).getAttribute("start") ?? 1) || 1 }) }],
      toDOM: (node) => ["ol", { start: node.attrs.order === 1 ? null : node.attrs.order }, 0],
    },
    bullet_list: { content: "list_item+", group: "block", parseDOM: [{ tag: "ul" }], toDOM: () => ["ul", 0] },
    // `checked` is null for an ordinary item, and true or false for a GFM task item (`- [ ] `). The
    // binding stores no null, so an ordinary item has no `checked` in the tree. A pasted task item,
    // this editor's or a GitHub-style one with a checkbox, stays a task item.
    list_item: {
      content: "paragraph block*",
      defining: true,
      attrs: { checked: { default: null } },
      parseDOM: [{ tag: "li", getAttrs: (dom) => ({ checked: pastedChecked(dom as HTMLElement) }) }],
      toDOM: (node) => node.attrs.checked === null
        ? ["li", 0]
        : ["li", { class: "task-item", "data-checked": String(node.attrs.checked) }, 0],
    },
    ...tableNodes,
    text: { group: "inline" },
    hard_break: { inline: true, group: "inline", selectable: false, parseDOM: [{ tag: "br" }], toDOM: () => ["br"] },
  },
  marks: {
    em: { parseDOM: [{ tag: "i" }, { tag: "em" }], toDOM: () => ["em"] },
    strong: { parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong"] },
    strikethrough: { parseDOM: [{ tag: "s" }, { tag: "del" }], toDOM: () => ["s"] },
    link: {
      attrs: { href: {}, title: { default: null } },
      inclusive: false,
      parseDOM: [{
        tag: "a[href]",
        getAttrs: (dom) => ({ href: (dom as HTMLElement).getAttribute("href"), title: (dom as HTMLElement).getAttribute("title") }),
      }],
      toDOM: (mark) => ["a", { href: mark.attrs.href, title: mark.attrs.title, rel: "noopener noreferrer" }, 0],
    },
    code: { code: true, parseDOM: [{ tag: "code" }], toDOM: () => ["code", 0] },
  },
});

export type MarkExpand = Readonly<{ expand: "after" | "none" }>;

/**
 * The Loro text style of every mark: a mark grows when text is typed at its end (`after`),
 * except a link, which never does (`none`).
 *
 * `loro-prosemirror` derives the same configuration from the schema (`inclusive: false` gives
 * `none`), and the Rust core configures it identically before it writes a tree.
 */
export const MARK_EXPAND: Readonly<Record<string, MarkExpand>> = Object.freeze({
  em: { expand: "after" },
  strong: { expand: "after" },
  strikethrough: { expand: "after" },
  link: { expand: "none" },
  code: { expand: "after" },
});
