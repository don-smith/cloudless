/// <reference types="node" />
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { createNodeFromLoroObj } from "loro-prosemirror";
import type { Node } from "prosemirror-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MARK_EXPAND, schema } from "./schema";

// The committed body trees; `backend/tests/cross_language.rs` documents how to regenerate them.
const TREES = join(import.meta.dirname, "../../../fixtures/body-trees");

function fixtures(directory: string): string[] {
  return readdirSync(join(TREES, directory)).filter((file) => file.endsWith(".loro")).sort();
}

/** Reads a snapshot through the binding's own reader, failing on anything it logs. */
function read(directory: string, file: string): Node {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const doc = LoroDoc.fromSnapshot(new Uint8Array(readFileSync(join(TREES, directory, file))));
  const node = createNodeFromLoroObj(schema, doc.getMap("doc") as never, new Map());
  expect(errors, `${file}: the binding refused part of the tree`).not.toHaveBeenCalled();
  return node;
}

describe("the shared body schema across languages", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("reads every Rust-written tree through the binding as a schema-valid document", () => {
    const files = fixtures("from-rust");
    expect(files.length).toBeGreaterThanOrEqual(25);
    const seen = { nodes: new Set<string>(), marks: new Set<string>() };
    for (const file of files) {
      const node = read("from-rust", file);
      expect(() => node.check(), file).not.toThrow();
      node.descendants((child) => {
        seen.nodes.add(child.type.name);
        for (const mark of child.marks) seen.marks.add(mark.type.name);
      });
    }
    // Every node and mark of the schema is covered by some Rust-written tree.
    const nodes = Object.keys(schema.nodes).filter((name) => name !== "doc");
    expect([...seen.nodes].sort()).toEqual(nodes.sort());
    expect([...seen.marks].sort()).toEqual(Object.keys(schema.marks).sort());
  });

  it("reads every kind of Rust-written Preserved Block with its exact source", () => {
    const blocks: Array<[unknown, string]> = [];
    read("from-rust", "26-preserved-all-kinds.loro").descendants((node) => {
      if (node.type.name === "preserved_block") blocks.push([node.attrs.kind, node.textContent]);
    });
    expect(blocks).toEqual([
      ["front_matter", '---\ntitle: "a | b"\n---'],
      ["table", "| a <br> | b |\n|---|---|\n| 1 | 2 |"],
      ["html", '<div class="x">\n</div>'],
      ["table", "| <b>c</b> |\n|---|"],
      ["html", "<!-- note -->"],
    ]);
  });

  it("reads Rust-written tables with header alignment, cell marks and ragged rows", () => {
    const tables: Array<{ align: unknown[]; rows: Array<Array<[string, string]>> }> = [];
    for (const file of ["01-all-nodes.loro", "27-nested-tables.loro", "28-ragged-table.loro"]) {
      read("from-rust", file).descendants((node) => {
        if (node.type.name !== "table") return true;
        const rows: Array<Array<[string, string]>> = [];
        node.forEach((row) => {
          const cells: Array<[string, string]> = [];
          row.forEach((cell) => cells.push([cell.type.name, cell.textContent]));
          rows.push(cells);
        });
        const align: unknown[] = [];
        node.firstChild?.forEach((cell) => align.push(cell.attrs.align));
        tables.push({ align, rows });
        return false;
      });
    }
    const header = (...texts: string[]) => texts.map((text): [string, string] => ["table_header", text]);
    const body = (...texts: string[]) => texts.map((text): [string, string] => ["table_cell", text]);
    expect(tables).toEqual([
      { align: ["left", "center", "right", null], rows: [header("Left", "Centre", "Right", "None"), body("b", "c | d", "l", "")] },
      { align: [null, "right"], rows: [header("a", "b"), body("1", "2")] },
      { align: ["center"], rows: [header("c"), body("3")] },
      { align: ["right"], rows: [header("h"), [], body("1", "2", "")] },
    ]);
    // Every cell carries the span attributes prosemirror-tables reads, and nothing else.
    read("from-rust", "01-all-nodes.loro").descendants((node) => {
      if (node.type.name === "table_cell") expect(node.attrs).toEqual({ colspan: 1, rowspan: 1, colwidth: null });
      return true;
    });
  });

  it("reads Rust-written task items with `checked`, and ordinary items with none", () => {
    const items: Array<[unknown, string]> = [];
    for (const file of ["01-all-nodes.loro", "25-corpus-task-list.loro"]) {
      read("from-rust", file).descendants((node) => {
        if (node.type.name === "list_item") items.push([node.attrs.checked, node.firstChild?.textContent ?? ""]);
        return true;
      });
    }
    expect(items.slice(0, 3)).toEqual([[false, "open task"], [true, "done task"], [null, "plain item"]]);
    expect(items).toContainEqual([true, "Ordered done"]);
    expect(items).toContainEqual([false, "Nested open"]);
    expect(items).toContainEqual([false, "Quoted task"]);
  });

  it("reads a Preserved Block with no kind as html, as the Rust core does", () => {
    expect(schema.nodes.preserved_block!.create().attrs.kind).toBe("html");
  });

  it("reads the Rust genesis as one empty paragraph", () => {
    expect(read("from-rust", "00-genesis.loro").toJSON()).toEqual({ type: "doc", content: [{ type: "paragraph" }] });
  });

  it("reads every binding-written snapshot back to the document the binding wrote", () => {
    const files = fixtures("from-binding");
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const node = read("from-binding", file);
      expect(() => node.check(), file).not.toThrow();
      const recorded: unknown = JSON.parse(readFileSync(join(TREES, "from-binding", file.replace(/\.loro$/, ".pm.json")), "utf8"));
      expect(node.toJSON(), file).toEqual(recorded);
    }
  });

  it("configures mark expansion exactly as the binding derives it from the schema", () => {
    const derived = Object.fromEntries(Object.entries(schema.marks).map(([name, type]) =>
      [name, { expand: type.spec.inclusive !== false ? "after" : "none" }]));
    expect(MARK_EXPAND).toEqual(derived);
    expect(MARK_EXPAND.link).toEqual({ expand: "none" });
  });

  it("has no list spacing attribute", () => {
    expect(Object.keys(schema.nodes.bullet_list!.spec.attrs ?? {})).toEqual([]);
    expect(Object.keys(schema.nodes.ordered_list!.spec.attrs ?? {})).toEqual(["order"]);
    expect(schema.nodes.list_item!.spec.content).toBe("paragraph block*");
  });
});

it("reads the exact encoded internal destination through the Rust-to-editor binding", () => {
  const doc = LoroDoc.fromSnapshot(new Uint8Array(readFileSync(join(TREES, "internal-link.loro"))));
  const node = createNodeFromLoroObj(schema, doc.getMap("doc") as never, new Map());
  const hrefs: unknown[] = [];
  node.descendants((child) => { for (const mark of child.marks) if (mark.type.name === "link") hrefs.push(mark.attrs.href); });
  expect(hrefs).toEqual(["cloudless://team.cloudless.documents.team/documents/" + "a".repeat(64) + "#caf%C3%A9%25%28one%29"]);
});
