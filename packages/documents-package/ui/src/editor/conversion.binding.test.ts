// @vitest-environment happy-dom
// Verifies: TEAM.SYS.DOCS-R11, TEAM.SYS.DOCS-R05 — an existing Preserved Block can become a
// structured node by rewriting its own Loro map in place, and an Editor bound through
// `loro-prosemirror` 0.4.4 follows that remote change and converges with the converting peer.
//
// This is the binding check that in-place conversion of existing Documents relies on: one peer sets
// the block map's `nodeName` from `preserved_block` to `table`, then replaces its `attributes` and
// `children` containers. A second peer, with an editor open on the same body, imports the update.
import { LoroDoc, LoroList, LoroMap, LoroText } from "loro-crdt";
import { LoroSyncPlugin, createNodeFromLoroObj, updateLoroToPmState } from "loro-prosemirror";
import { Node } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MARK_EXPAND, schema } from "./schema";

const SOURCE = "| a | b |\n|---|:-:|\n| 1 | 2 |";

// A zero-delay tick: the binding applies remote updates and its first sync on the next task.
const sleep = () => new Promise((resolve) => setTimeout(resolve, 0));

const text = (value: string) => ({ type: "text", text: value });
const p = (value: string) => ({ type: "paragraph", content: [text(value)] });

/** A body with a paragraph, a preserved table and a paragraph, written by the binding. */
function legacyBody(): Uint8Array {
  const doc = new LoroDoc();
  doc.setPeerId(1n);
  doc.configTextStyle(MARK_EXPAND);
  const pm = Node.fromJSON(schema, {
    type: "doc",
    content: [p("before"), { type: "preserved_block", attrs: { kind: "table" }, content: [text(SOURCE)] }, p("after")],
  });
  updateLoroToPmState(doc as never, new Map(), EditorState.create({ schema, doc: pm }));
  doc.commit();
  return doc.export({ mode: "snapshot" });
}

function replica(snapshot: Uint8Array, peer: bigint): LoroDoc {
  const doc = new LoroDoc();
  doc.import(snapshot);
  doc.setPeerId(peer);
  doc.configTextStyle(MARK_EXPAND);
  return doc;
}

const views: EditorView[] = [];

async function bind(doc: LoroDoc): Promise<EditorView> {
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const view = new EditorView(mount, { state: EditorState.create({ schema, plugins: [LoroSyncPlugin({ doc: doc as never })] }) });
  views.push(view);
  await sleep();
  return view;
}

function children(map: LoroMap): LoroList {
  return map.get("children") as LoroList;
}

/** Rewrites the body's block at `index` into a structured table, in place, as conversion would. */
function convertInPlace(doc: LoroDoc, index: number, rows: string[][]): void {
  const block = children(doc.getMap("doc")).get(index) as LoroMap;
  expect(block.get("nodeName")).toBe("preserved_block");
  block.set("nodeName", "table");
  block.setContainer("attributes", new LoroMap());
  const list = block.setContainer("children", new LoroList());
  rows.forEach((cells, r) => {
    const row = list.insertContainer(r, new LoroMap());
    row.set("nodeName", "table_row");
    row.setContainer("attributes", new LoroMap());
    const cellList = row.setContainer("children", new LoroList());
    cells.forEach((value, c) => {
      const cell = cellList.insertContainer(c, new LoroMap());
      cell.set("nodeName", r === 0 ? "table_header" : "table_cell");
      const attributes = cell.setContainer("attributes", new LoroMap());
      attributes.set("colspan", 1);
      attributes.set("rowspan", 1);
      if (r === 0 && c === 1) attributes.set("align", "center");
      const content = cell.setContainer("children", new LoroList());
      if (value) content.insertContainer(0, new LoroText()).insert(0, value);
    });
  });
  doc.commit();
}

/** The cell texts of the first table in a ProseMirror document. */
function tableOf(doc: Node): string[][] | null {
  let found: string[][] | null = null;
  doc.descendants((node) => {
    if (found || node.type.name !== "table") return !found;
    found = [];
    node.forEach((row) => {
      const cells: string[] = [];
      row.forEach((cell) => cells.push(cell.textContent));
      found!.push(cells);
    });
    return false;
  });
  return found;
}

function types(doc: Node): string[] {
  const out: string[] = [];
  doc.forEach((node) => out.push(node.type.name));
  return out;
}

/** What a fresh reader makes of a Loro body. */
function read(doc: LoroDoc): Node {
  return createNodeFromLoroObj(schema, doc.getMap("doc") as never, new Map());
}

function exchange(a: LoroDoc, b: LoroDoc): void {
  const toB = a.export({ mode: "update", from: b.oplogVersion() });
  const toA = b.export({ mode: "update", from: a.oplogVersion() });
  b.import(toB);
  a.import(toA);
}

describe("in-place conversion of a Preserved Block through the binding", () => {
  // The binding logs, and drops the node, when it cannot build one from the tree.
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { errors = vi.spyOn(console, "error"); });
  afterEach(() => {
    expect(errors).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    for (const view of views.splice(0)) view.destroy();
    document.body.innerHTML = "";
  });

  it("shows the table in an open editor that receives the conversion, and both peers converge", async () => {
    const snapshot = legacyBody();
    const editor = replica(snapshot, 2n);
    const converter = replica(snapshot, 3n);
    const view = await bind(editor);
    expect(types(view.state.doc)).toEqual(["paragraph", "preserved_block", "paragraph"]);
    const blockId = (children(editor.getMap("doc")).get(1) as LoroMap).id;

    convertInPlace(converter, 1, [["a", "b"], ["1", "2"]]);
    exchange(editor, converter);
    await sleep();

    expect(types(view.state.doc)).toEqual(["paragraph", "table", "paragraph"]);
    expect(tableOf(view.state.doc)).toEqual([["a", "b"], ["1", "2"]]);
    expect(view.state.doc.child(1).child(0).child(1).attrs.align).toBe("center");
    expect(() => view.state.doc.check()).not.toThrow();
    // The same map, now a table: nothing was deleted and inserted.
    expect((children(editor.getMap("doc")).get(1) as LoroMap).id).toBe(blockId);
    expect(editor.toJSON()).toEqual(converter.toJSON());
    expect(view.state.doc.eq(read(editor))).toBe(true);
    expect(read(converter).eq(read(editor))).toBe(true);
  });

  it("keeps the editor's later local edits inside the converted table in step with the converter", async () => {
    const snapshot = legacyBody();
    const editor = replica(snapshot, 4n);
    const converter = replica(snapshot, 5n);
    const view = await bind(editor);
    const converterView = await bind(converter);

    convertInPlace(converter, 1, [["a", "b"], ["1", "2"]]);
    exchange(editor, converter);
    await sleep();

    // Type at the end of the body cell holding "2".
    let at = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === "table_cell" && node.textContent === "2") at = pos + 1 + node.content.size;
    });
    expect(at).toBeGreaterThan(0);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)).insertText("!"));
    await sleep();
    exchange(editor, converter);
    await sleep();

    expect(tableOf(view.state.doc)).toEqual([["a", "b"], ["1", "2!"]]);
    expect(tableOf(converterView.state.doc)).toEqual([["a", "b"], ["1", "2!"]]);
    expect(editor.toJSON()).toEqual(converter.toJSON());
    expect(view.state.doc.eq(converterView.state.doc)).toBe(true);
  });

  it("converges on one table when two peers convert the same block concurrently, beside a concurrent edit", async () => {
    const snapshot = legacyBody();
    const editor = replica(snapshot, 6n);
    const first = replica(snapshot, 7n);
    const second = replica(snapshot, 8n);
    const view = await bind(editor);

    // The editor types into the first paragraph while both conversions happen offline.
    view.dispatch(view.state.tr.insertText("typed ", 1));
    await sleep();
    convertInPlace(first, 1, [["a", "b"], ["1", "2"]]);
    convertInPlace(second, 1, [["a", "b"], ["1", "2"]]);
    exchange(first, second);
    exchange(editor, first);
    exchange(editor, second);
    exchange(first, second);
    await sleep();

    for (const doc of [first, second]) expect(doc.toJSON()).toEqual(editor.toJSON());
    expect(types(view.state.doc)).toEqual(["paragraph", "table", "paragraph"]);
    expect(view.state.doc.child(0).textContent).toBe("typed before");
    expect(tableOf(view.state.doc)).toEqual([["a", "b"], ["1", "2"]]);
    expect(view.state.doc.eq(read(editor))).toBe(true);
  });
});
