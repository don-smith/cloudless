// @vitest-environment happy-dom
/// <reference types="node" />
// Verifies: TEAM.SYS.DOCS-R13, TEAM.SYS.DOCS-R11, TEAM.SYS.DOCS-R05 — tables are edited as tables:
// cells, rows, columns and alignment, through the keyboard and the docked toolbar, within the cell
// budget, and concurrently without lost text or a repair storm.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { createNodeFromLoroObj, updateLoroToPmState } from "loro-prosemirror";
import type { LoroDocType } from "loro-prosemirror";
import type { Node } from "prosemirror-model";
import { EditorState, NodeSelection, TextSelection } from "prosemirror-state";
import type { Command } from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it } from "vitest";
import { guardHostOf, tableOverflow } from "./guard";
import type { GuardHost, GuardRefusal } from "./guard";
import { MARK_EXPAND, schema } from "./schema";
import type { Align } from "./schema";
import {
  PAD_CELL_TOOLTIP, TableView, cellPos, currentAlign, insertTable, tableCommands, tableContext,
} from "./tables";
import { editorPlugins, initialDocument } from "./view";

const GENESIS = join(import.meta.dirname, "../../../fixtures/body-trees/from-rust/00-genesis.loro");
const mac = /Mac|iP(hone|[oa]d)/.test(globalThis.navigator?.platform ?? "");

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function paragraph(text = ""): Node {
  return schema.node("paragraph", null, text ? [schema.text(text)] : []);
}

/** A table of `rows` (the first is the header), with header alignments. */
function table(rows: string[][], align: Align[] = []): Node {
  return schema.node("table", null, rows.map((cells, row) => schema.node("table_row", null, cells.map((text, column) =>
    schema.node(row === 0 ? "table_header" : "table_cell", row === 0 ? { align: align[column] ?? null } : null, text ? [schema.text(text)] : [])))));
}

function grid(columns: number, rows: number): string[][] {
  return Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => `r${row}c${column}`));
}

/** The cell texts of the first table in `doc`, row by row; a header cell shows its alignment. */
function cells(doc: Node): string[][] {
  let found: Node | null = null;
  doc.descendants((node) => { if (found === null && node.type.name === "table") found = node; return found === null; });
  if (found === null) return [];
  const rows: string[][] = [];
  (found as Node).forEach((row) => {
    const texts: string[] = [];
    row.forEach((cell) => texts.push(`${cell.type.name === "table_header" && cell.attrs.align ? `[${String(cell.attrs.align)}]` : ""}${cell.textContent}`));
    rows.push(texts);
  });
  return rows;
}

function kinds(doc: Node): string[][] {
  const rows: string[][] = [];
  doc.descendants((node) => {
    if (node.type.name !== "table_row") return true;
    const names: string[] = [];
    node.forEach((cell) => names.push(cell.type.name === "table_header" ? "th" : "td"));
    rows.push(names);
    return false;
  });
  return rows;
}

/** The position before the first table in `doc`. */
function tablePos(doc: Node): number {
  let pos = -1;
  doc.descendants((node, at) => { if (pos < 0 && node.type.name === "table") pos = at; return pos < 0; });
  return pos;
}

/** Puts the caret at the end (or start) of cell (`row`, `column`) of the first table. */
function caret(view: EditorView, row: number, column: number, at: "end" | "start" = "end"): void {
  const pos = tablePos(view.state.doc);
  const before = cellPos(view.state.doc.nodeAt(pos)!, pos, row, column)!;
  const cell = view.state.doc.nodeAt(before)!;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at === "end" ? before + 1 + cell.content.size : before + 1)));
}

function caretCell(view: EditorView): [number, number] | null {
  const context = tableContext(view.state);
  return context === null ? null : [context.row, context.column];
}

function selectedText(view: EditorView): string {
  const { from, to } = view.state.selection;
  return view.state.doc.textBetween(from, to);
}

function run(view: EditorView, command: Command): boolean {
  return command(view.state, view.dispatch, view);
}

function typeText(view: EditorView, text: string): void {
  const { from, to } = view.state.selection;
  view.dispatch(view.state.tr.insertText(text, from, to));
}

function press(view: EditorView, chord: string): boolean {
  const parts = chord.split("-");
  const key = parts.pop()!;
  const has = (name: string) => parts.includes(name);
  const event = new KeyboardEvent("keydown", {
    key, shiftKey: has("Shift"), ctrlKey: has("Mod") && !mac, metaKey: has("Mod") && mac,
  });
  return view.someProp("handleKeyDown", (handler) => handler(view, event)) ?? false;
}

class Host implements GuardHost {
  readonly refusals: GuardRefusal[] = [];
  unsentBytes(): number { return 0; }
  flush(): void {}
  refused(reason: GuardRefusal): void { this.refusals.push(reason); }
}

/** The guard host a view was created with. */
function guardHost(view: EditorView): Host {
  return guardHostOf(view.state) as Host;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A Loro peer holding the Rust genesis, with the binding's mark configuration. */
function genesisPeer(peer: bigint): LoroDoc {
  const doc = new LoroDoc();
  doc.import(new Uint8Array(readFileSync(GENESIS)));
  doc.setPeerId(peer);
  doc.configTextStyle(MARK_EXPAND);
  return doc;
}

/** A rendered editor with every editor plugin, bound to `loro`. */
async function bound(loro: LoroDoc, host = new Host()): Promise<{ view: EditorView; host: Host }> {
  const mount = document.createElement("div");
  document.body.append(mount);
  const view = new EditorView(mount, {
    state: EditorState.create({ schema, doc: initialDocument(loro), plugins: editorPlugins(loro, host, () => true) }),
  });
  views.push(view);
  await nextTask();
  return { view, host };
}

/** An editor over `blocks`, bound to its own Loro document, with every editor plugin. */
async function editing(...blocks: Node[]): Promise<{ view: EditorView; host: Host; loro: LoroDoc }> {
  const loro = genesisPeer(70n);
  const { view, host } = await bound(loro);
  view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, blocks));
  host.refusals.length = 0;
  await nextTask();
  return { view, host, loro };
}

/** What Loro holds, read back as a ProseMirror document. */
function stored(loro: LoroDoc): Node {
  return createNodeFromLoroObj(schema, (loro as unknown as LoroDocType).getMap("doc"), new Map());
}

describe("table commands", () => {
  it("insert rows above and below, never above the header", async () => {
    const { view } = await editing(table([["A", "B"], ["1", "2"]]));
    caret(view, 0, 0);
    expect(tableCommands.rowAbove(view.state)).toBe(false);
    expect(run(view, tableCommands.rowBelow)).toBe(true);
    expect(cells(view.state.doc)).toEqual([["A", "B"], ["", ""], ["1", "2"]]);
    caret(view, 2, 1);
    expect(run(view, tableCommands.rowAbove)).toBe(true);
    expect(run(view, tableCommands.rowBelow)).toBe(true);
    expect(cells(view.state.doc)).toEqual([["A", "B"], ["", ""], ["", ""], ["1", "2"], ["", ""]]);
    expect(kinds(view.state.doc)).toEqual([["th", "th"], ["td", "td"], ["td", "td"], ["td", "td"], ["td", "td"]]);
    // The caret stays in its cell.
    expect(view.state.selection.$from.parent.textContent).toBe("2");
  });

  it("delete rows, never the header row alone", async () => {
    const { view } = await editing(table([["A", "B"], ["1", "2"], ["3", "4"]]));
    caret(view, 0, 1);
    expect(tableCommands.rowDelete(view.state)).toBe(false);
    caret(view, 1, 1);
    expect(run(view, tableCommands.rowDelete)).toBe(true);
    expect(cells(view.state.doc)).toEqual([["A", "B"], ["3", "4"]]);
    expect(caretCell(view)).toEqual([1, 1]);
    expect(run(view, tableCommands.rowDelete)).toBe(true);
    expect(cells(view.state.doc)).toEqual([["A", "B"]]);
    expect(caretCell(view)).toEqual([0, 1]);
  });

  it("insert columns left and right with a header cell in the header row", async () => {
    const { view } = await editing(table([["A", "B"], ["1", "2"]], ["right", "center"]));
    caret(view, 1, 0);
    expect(run(view, tableCommands.columnLeft)).toBe(true);
    caret(view, 0, 2);
    expect(run(view, tableCommands.columnRight)).toBe(true);
    expect(cells(view.state.doc)).toEqual([["", "[right]A", "[center]B", ""], ["", "1", "2", ""]]);
    expect(kinds(view.state.doc)).toEqual([["th", "th", "th", "th"], ["td", "td", "td", "td"]]);
  });

  it("inserts a column into a table that is only a header row", async () => {
    const { view } = await editing(table([["A"]]));
    caret(view, 0, 0);
    expect(run(view, tableCommands.columnRight)).toBe(true);
    expect(run(view, tableCommands.rowBelow)).toBe(true);
    expect(kinds(view.state.doc)).toEqual([["th", "th"], ["td", "td"]]);
  });

  it("delete columns, never every column", async () => {
    const { view } = await editing(table([["A", "B", "C"], ["1", "2", "3"]]));
    caret(view, 1, 1);
    expect(run(view, tableCommands.columnDelete)).toBe(true);
    expect(cells(view.state.doc)).toEqual([["A", "C"], ["1", "3"]]);
    expect(caretCell(view)).toEqual([1, 1]);
    const pos = tablePos(view.state.doc);
    const node = view.state.doc.nodeAt(pos)!;
    view.dispatch(view.state.tr.setSelection(CellSelection.create(view.state.doc, cellPos(node, pos, 0, 0)!, cellPos(node, pos, 1, 1)!)));
    expect(tableCommands.columnDelete(view.state)).toBe(false);
    expect(run(view, tableCommands.tableDelete)).toBe(true);
    expect(cells(view.state.doc)).toEqual([]);
    expect(view.state.doc.childCount).toBeGreaterThan(0);
  });

  it("align the selected columns on the header, and clear an alignment chosen again", async () => {
    const { view } = await editing(table([["A", "B", "C"], ["1", "2", "3"]]));
    caret(view, 1, 1);
    expect(currentAlign(view.state)).toBeNull();
    expect(run(view, tableCommands.alignRight)).toBe(true);
    expect(cells(view.state.doc)[0]).toEqual(["A", "[right]B", "C"]);
    expect(currentAlign(view.state)).toBe("right");
    expect(run(view, tableCommands.alignRight)).toBe(true);
    expect(cells(view.state.doc)[0]).toEqual(["A", "B", "C"]);
    const pos = tablePos(view.state.doc);
    const node = view.state.doc.nodeAt(pos)!;
    view.dispatch(view.state.tr.setSelection(CellSelection.colSelection(view.state.doc.resolve(cellPos(node, pos, 0, 0)!), view.state.doc.resolve(cellPos(node, pos, 0, 2)!))));
    expect(run(view, tableCommands.alignCenter)).toBe(true);
    expect(cells(view.state.doc)[0]).toEqual(["[center]A", "[center]B", "[center]C"]);
    expect(currentAlign(view.state)).toBe("center");
  });

  it("apply to no selection outside a table", async () => {
    const { view } = await editing(paragraph("text"), table([["A"]]));
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
    for (const command of Object.values(tableCommands)) expect(command(view.state)).toBe(false);
  });

  it("stop adding rows and columns at the cell budget", async () => {
    // 10 columns × 100 rows is exactly the budget.
    const { view } = await editing(table(grid(10, 100)));
    caret(view, 5, 5);
    for (const name of ["rowAbove", "rowBelow", "columnLeft", "columnRight"] as const) expect(tableCommands[name](view.state)).toBe(false);
    for (const name of ["rowDelete", "columnDelete", "alignLeft", "tableDelete"] as const) expect(tableCommands[name](view.state)).toBe(true);
    expect(run(view, tableCommands.rowDelete)).toBe(true);
    expect(tableCommands.rowBelow(view.state)).toBe(true);
    expect(tableCommands.columnRight(view.state)).toBe(false);
  });
});

describe("inserting a table", () => {
  it("replaces an empty paragraph, puts a paragraph after it, and selects the first header", async () => {
    const { view, loro } = await editing(paragraph("intro"), paragraph());
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, view.state.doc.content.size - 1)));
    expect(run(view, insertTable(3, 2))).toBe(true);
    expect(cells(view.state.doc)).toEqual([["Column 1", "Column 2"], ["", ""], ["", ""]]);
    expect(view.state.doc.child(1).type.name).toBe("table");
    expect(view.state.doc.lastChild?.type.name).toBe("paragraph");
    expect(selectedText(view)).toBe("Column 1");
    typeText(view, "Name");
    await nextTask();
    expect(cells(stored(loro))[0]).toEqual(["Name", "Column 2"]);
  });

  it("goes after the block holding the caret, also from inside a table or a list", async () => {
    const list = schema.node("bullet_list", null, [schema.node("list_item", null, [paragraph("item")])]);
    const { view } = await editing(paragraph("intro"), list);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
    expect(run(view, insertTable(2, 2))).toBe(true);
    expect(view.state.doc.child(1).type.name).toBe("table");
    // In a cell: after the table, never inside it.
    expect(run(view, insertTable(1, 1))).toBe(true);
    expect(view.state.doc.child(2).type.name).toBe("table");
    // In a list item: inside the item, after its paragraph.
    const item = view.state.doc.lastChild!;
    let itemText = 0;
    view.state.doc.descendants((node, pos) => { if (node.isText && node.text === "item") itemText = pos; });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, itemText + 2)));
    expect(run(view, insertTable(2, 3))).toBe(true);
    expect(item.type.name).toBe("bullet_list");
    expect(view.state.doc.lastChild!.firstChild!.childCount).toBe(3);
    expect(view.state.doc.lastChild!.firstChild!.child(1).type.name).toBe("table");
  });

  it("goes after a selected block", async () => {
    const { view } = await editing(paragraph("intro"), schema.node("horizontal_rule"), paragraph("end"));
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, view.state.doc.child(0).nodeSize)));
    expect(run(view, insertTable(2, 2))).toBe(true);
    expect(view.state.doc.child(2).type.name).toBe("table");
  });

    it("offers no size beyond the cell budget", () => {
    const state = EditorState.create({ schema });
    expect(insertTable(101, 10)(state)).toBe(false);
    expect(insertTable(0, 3)(state)).toBe(false);
    expect(insertTable(8, 8)(state)).toBe(true);
  });
});

describe("table keys", () => {
  it("Tab and Shift-Tab move between cells row by row; Tab in the last cell adds a row", async () => {
    const { view } = await editing(table([["A", "B"], ["1", "2"]]), paragraph("after"));
    caret(view, 0, 0);
    expect(press(view, "Tab")).toBe(true);
    expect(caretCell(view)).toEqual([0, 1]);
    expect(selectedText(view)).toBe("B");
    expect(press(view, "Tab")).toBe(true);
    expect(caretCell(view)).toEqual([1, 0]);
    expect(press(view, "Shift-Tab")).toBe(true);
    expect(caretCell(view)).toEqual([0, 1]);
    caret(view, 0, 0);
    expect(press(view, "Shift-Tab")).toBe(true);
    expect(caretCell(view)).toEqual([0, 0]);
    caret(view, 1, 1);
    expect(press(view, "Tab")).toBe(true);
    expect(cells(view.state.doc)).toEqual([["A", "B"], ["1", "2"], ["", ""]]);
    expect(caretCell(view)).toEqual([2, 0]);
    typeText(view, "x");
    expect(cells(view.state.doc)[2]).toEqual(["x", ""]);
  });

  it("Enter moves to the cell below, adding a row at the end", async () => {
    const { view } = await editing(table([["A", "B"], ["1", "2"]]));
    caret(view, 0, 1);
    expect(press(view, "Enter")).toBe(true);
    expect(caretCell(view)).toEqual([1, 1]);
    expect(press(view, "Enter")).toBe(true);
    expect(cells(view.state.doc)).toEqual([["A", "B"], ["1", "2"], ["", ""]]);
    expect(caretCell(view)).toEqual([2, 1]);
  });

  it("Shift-Enter and Mod-Enter change nothing in a cell, and keys outside tables work as before", async () => {
    const { view } = await editing(table([["A", "B"], ["1", "2"]]), paragraph("after"));
    caret(view, 1, 0);
    const before = view.state.doc;
    expect(press(view, "Shift-Enter")).toBe(true);
    expect(press(view, "Mod-Enter")).toBe(true);
    expect(view.state.doc.eq(before)).toBe(true);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, view.state.doc.content.size - 1)));
    expect(press(view, "Enter")).toBe(true);
    expect(view.state.doc.childCount).toBe(3);
    expect(press(view, "Tab")).toBe(false);
  });

  it("Tab in the last cell of a full table tells the Member, and adds nothing", async () => {
    const { view, host } = await editing(table(grid(10, 100)));
    caret(view, 99, 9);
    const before = view.state.doc;
    expect(press(view, "Tab")).toBe(true);
    expect(press(view, "Enter")).toBe(true);
    expect(view.state.doc.eq(before)).toBe(true);
    expect(host.refusals).toEqual(["table_too_large", "table_too_large"]);
  });
});

describe("the cell budget in the guard", () => {
  it("refuses a change that grows a table past the budget, and allows one that does not grow it", async () => {
    const { view, host } = await editing(paragraph("x"), table(grid(10, 100)));
    expect(tableOverflow(view.state.doc)).toBe(0);
    // A pasted (or dropped) table past the budget is refused whole, with a notice.
    const before = view.state.doc;
    view.dispatch(view.state.tr.insert(0, table(grid(11, 100))));
    expect(view.state.doc.eq(before)).toBe(true);
    expect(host.refusals).toEqual(["table_too_large"]);
    // A row past the budget, however it is added.
    const pos = tablePos(view.state.doc);
    view.dispatch(view.state.tr.insert(pos + view.state.doc.nodeAt(pos)!.nodeSize - 1, schema.node("table_row", null, grid(10, 1)[0]!.map((text) => schema.node("table_cell", null, [schema.text(text)])))));
    expect(view.state.doc.eq(before)).toBe(true);
    expect(host.refusals).toEqual(["table_too_large", "table_too_large"]);
  });

  it("keeps a table grown past the budget concurrently editable, but never larger", async () => {
    // Each peer adds a row to a 990-cell table: each stays within the budget, together they do not.
    const { a: view, b: remote, sync } = await twoPeers(table(grid(10, 99)));
    act(view, 5, 0, tableCommands.rowBelow);
    act(remote, 5, 0, tableCommands.rowBelow);
    await nextTask();
    await sync();
    expect(tableOverflow(view.state.doc)).toBe(10);
    const host = guardHost(view);
    caret(view, 3, 3);
    typeText(view, "typed");
    expect(cells(view.state.doc)[3]![3]).toBe("r3c3typed");
    expect(run(view, tableCommands.rowBelow)).toBe(false);
    expect(run(view, tableCommands.rowDelete)).toBe(true);
    expect(tableOverflow(view.state.doc)).toBe(0);
    expect(host.refusals).toEqual([]);
  });
});

describe("rendering", () => {
  it("aligns body cells from their header and draws short rows with pad cells", async () => {
    const { view } = await editing(table([["A", "B", "C"], ["1", "2", "3"]], ["left", "center", "right"]));
    // A remote edit leaves the last row short (no local normalisation follows it).
    const pos = tablePos(view.state.doc);
    const last = cellPos(view.state.doc.nodeAt(pos)!, pos, 1, 2)!;
    const tr = view.state.tr.delete(last, last + view.state.doc.nodeAt(last)!.nodeSize);
    view.dispatch(tr.setMeta((await import("loro-prosemirror")).loroSyncPluginKey, { type: "non-local-updates" }));
    const dom = view.dom;
    expect([...dom.querySelectorAll("th")].filter((cell) => !cell.classList.contains("table-pad")).map((cell) => cell.getAttribute("data-align"))).toEqual(["left", "center", "right"]);
    const body = [...dom.querySelectorAll("tr")][1]!;
    expect([...body.querySelectorAll("td")].map((cell) => cell.getAttribute("data-align"))).toEqual(["left", "center", null]);
    const pads = [...dom.querySelectorAll(".table-pad")];
    expect(pads).toHaveLength(1);
    expect(pads[0]!.tagName).toBe("TD");
    expect(pads[0]!.getAttribute("title")).toBe(PAD_CELL_TOOLTIP);
    expect(cells(view.state.doc)).toEqual([["[left]A", "[center]B", "[right]C"], ["1", "2"]]);
    expect(dom.outerHTML).not.toMatch(/\sstyle=/);
  });

  it("frames a table in a sideways scroller that marks the edges with more columns", () => {
    const view = new TableView();
    const scroller = view.dom.querySelector<HTMLElement>(".table-scroll")!;
    expect(view.dom.className).toBe("table-frame");
    expect(view.contentDOM.tagName).toBe("TBODY");
    let left = 0;
    Object.defineProperty(scroller, "scrollWidth", { get: () => 900 });
    Object.defineProperty(scroller, "clientWidth", { get: () => 300 });
    Object.defineProperty(scroller, "scrollLeft", { get: () => left });
    view.measure();
    expect(view.dom.dataset.moreStart).toBeUndefined();
    expect(view.dom.dataset.moreEnd).toBe("true");
    left = 300;
    view.measure();
    expect(view.dom.dataset).toMatchObject({ moreStart: "true", moreEnd: "true" });
    left = 600;
    view.measure();
    expect(view.dom.dataset.moreStart).toBe("true");
    expect(view.dom.dataset.moreEnd).toBeUndefined();
    // Its own attributes are not content.
    expect(view.ignoreMutation({ type: "attributes", target: view.dom } as unknown as MutationRecord)).toBe(true);
    expect(view.ignoreMutation({ type: "childList", target: view.contentDOM } as unknown as MutationRecord)).toBe(false);
    view.destroy();
  });
});

describe("normalisation", () => {
  it("pads a short row and fixes header kinds on the next local edit to that table only", async () => {
    const { view, loro } = await editing(table([["A", "B"], ["1", "2"]]), table([["X", "Y"], ["7", "8"]]));
    const { loroSyncPluginKey } = await import("loro-prosemirror");
    // Remote: both tables lose a cell, and the first gets a body cell in its header row.
    let tr = view.state.tr;
    const second = (() => { let found = -1; view.state.doc.forEach((_node, offset, index) => { if (index === 1) found = offset; }); return found; })();
    const secondCell = cellPos(view.state.doc.nodeAt(second)!, second, 1, 1)!;
    tr.delete(secondCell, secondCell + 3);
    const firstPos = tablePos(view.state.doc);
    const firstCell = cellPos(view.state.doc.nodeAt(firstPos)!, firstPos, 1, 1)!;
    tr.delete(firstCell, firstCell + 3);
    tr.setNodeMarkup(cellPos(view.state.doc.nodeAt(firstPos)!, firstPos, 0, 0)!, schema.nodes.table_cell);
    tr = tr.setMeta(loroSyncPluginKey, { type: "non-local-updates" });
    view.dispatch(tr);
    expect(kinds(view.state.doc)).toEqual([["td", "th"], ["td"], ["th", "th"], ["td"]]);
    // A local edit in the first table: it is made whole, the second stays as it is.
    caret(view, 0, 0);
    typeText(view, "!");
    expect(kinds(view.state.doc)).toEqual([["th", "th"], ["td", "td"], ["th", "th"], ["td"]]);
    expect(cells(view.state.doc)).toEqual([["A!", "B"], ["1", ""]]);
    await nextTask();
    expect(kinds(stored(loro)).slice(0, 2)).toEqual([["th", "th"], ["td", "td"]]);
  });

  it("writes nothing when a body with a short row is opened", async () => {
    // As concurrent edits leave it: written straight through the binding, with no editor.
    const source = new LoroDoc();
    source.setPeerId(90n);
    source.configTextStyle(MARK_EXPAND);
    updateLoroToPmState(source as unknown as LoroDocType, new Map(), EditorState.create({ schema, doc: schema.node("doc", null, [schema.node("table", null, [
      schema.node("table_row", null, [schema.node("table_header", null, [schema.text("A")]), schema.node("table_header", null, [schema.text("B")])]),
      schema.node("table_row", null, [schema.node("table_cell", null, [schema.text("1")])]),
    ])]) }));
    source.commit();
    const reader = new LoroDoc();
    reader.import(source.export({ mode: "snapshot" }));
    reader.setPeerId(91n);
    reader.configTextStyle(MARK_EXPAND);
    const version = reader.oplogVersion();
    const { view } = await bound(reader);
    await nextTask();
    expect(cells(view.state.doc)).toEqual([["A", "B"], ["1"]]);
    expect(reader.export({ mode: "update", from: version }).byteLength).toBeLessThan(40);
    expect(reader.oplogVersion().compare(version)).toBe(0);
  });
});

/** Two peers bound to one base table, each a rendered editor with every editor plugin. */
async function twoPeers(base: Node): Promise<{ a: EditorView; b: EditorView; loroA: LoroDoc; loroB: LoroDoc; sync: () => Promise<number> }> {
  const loroA = genesisPeer(2n);
  const { view: a } = await bound(loroA);
  a.dispatch(a.state.tr.replaceWith(0, a.state.doc.content.size, [paragraph("before"), base, paragraph("after")]));
  await nextTask();
  const loroB = genesisPeer(3n);
  loroB.import(loroA.export({ mode: "update", from: loroB.oplogVersion() }));
  const { view: b } = await bound(loroB);
  /** Swaps updates until nothing new flows; returns the rounds that carried operations. */
  const sync = async (): Promise<number> => {
    let rounds = 0;
    for (let round = 0; round < 8; round += 1) {
      if (loroA.oplogVersion().compare(loroB.oplogVersion()) === 0) break;
      rounds += 1;
      const toB = loroA.export({ mode: "update", from: loroB.oplogVersion() });
      const toA = loroB.export({ mode: "update", from: loroA.oplogVersion() });
      loroB.import(toB);
      loroA.import(toA);
      await nextTask();
      await nextTask();
    }
    return rounds;
  };
  return { a, b, loroA, loroB, sync };
}

function rowLengths(doc: Node): number[] {
  return cells(doc).map((row) => row.length);
}

type Scenario = Readonly<{ name: string; a: (view: EditorView) => void; b: (view: EditorView) => void; check: (rows: string[][]) => void }>;

function typeIn(view: EditorView, row: number, column: number, text: string): void {
  caret(view, row, column);
  typeText(view, text);
}

function act(view: EditorView, row: number, column: number, command: Command): void {
  caret(view, row, column);
  expect(run(view, command)).toBe(true);
}

// The research harness's two-peer scenarios (research/evidence/loro-tables), on the real editor.
const SCENARIOS: Scenario[] = [
  { name: "a: cells typed in two places", a: (v) => typeIn(v, 1, 1, "-A"), b: (v) => typeIn(v, 2, 2, "-B"),
    check: (rows) => { expect(rows[1]![1]).toBe("r1c1-A"); expect(rows[2]![2]).toBe("r2c2-B"); } },
  { name: "b: one cell typed by both", a: (v) => typeIn(v, 1, 1, "-A"), b: (v) => typeIn(v, 1, 1, "-B"),
    check: (rows) => { expect(rows[1]![1]).toContain("-A"); expect(rows[1]![1]).toContain("-B"); } },
  { name: "c: a row added beside a typed row", a: (v) => act(v, 1, 0, tableCommands.rowBelow), b: (v) => typeIn(v, 2, 1, "-B"),
    check: (rows) => { expect(rows.flat()).toContain("r2c1-B"); expect(rows).toHaveLength(4); } },
  { name: "d: a column added while a row is added", a: (v) => act(v, 0, 1, tableCommands.columnRight), b: (v) => act(v, 2, 0, tableCommands.rowBelow),
    check: (rows) => { expect(rows).toHaveLength(4); expect(rows[0]).toHaveLength(4); } },
  { name: "e: two columns added", a: (v) => act(v, 0, 0, tableCommands.columnRight), b: (v) => act(v, 0, 2, tableCommands.columnRight),
    check: (rows) => { expect(rows[0]).toHaveLength(5); } },
  { name: "f: a column deleted while typed in (delete wins)", a: (v) => act(v, 0, 2, tableCommands.columnDelete), b: (v) => typeIn(v, 1, 2, "-B"),
    check: (rows) => { expect(rows[0]).toEqual(["r0c0", "r0c1"]); } },
  { name: "g: a row deleted while a column is added", a: (v) => act(v, 1, 0, tableCommands.rowDelete), b: (v) => act(v, 0, 1, tableCommands.columnRight),
    check: (rows) => { expect(rows).toHaveLength(2); expect(rows[0]).toHaveLength(4); } },
  { name: "h: a column aligned while a row is added", a: (v) => act(v, 1, 1, tableCommands.alignRight), b: (v) => act(v, 2, 0, tableCommands.rowBelow),
    check: (rows) => { expect(rows[0]![1]).toBe("[right]r0c1"); expect(rows).toHaveLength(4); } },
  { name: "k: a column aligned while a column is inserted before it", a: (v) => act(v, 1, 1, tableCommands.alignRight), b: (v) => act(v, 0, 0, tableCommands.columnRight),
    check: (rows) => { expect(rows[0]![2]).toBe("[right]r0c1"); } },
  { name: "j: a row deleted while typed in (delete wins)", a: (v) => typeIn(v, 2, 2, "-A"), b: (v) => act(v, 2, 0, tableCommands.rowDelete),
    check: (rows) => { expect(rows).toHaveLength(2); expect(rows.flat().join("")).not.toContain("-A"); } },
];

describe("two peers", () => {
  for (const scenario of SCENARIOS) {
    it(`converge without a repair storm: ${scenario.name}`, async () => {
      const { a, b, loroA, loroB, sync } = await twoPeers(table(grid(3, 3)));
      scenario.a(a);
      scenario.b(b);
      await nextTask();
      const rounds = await sync();
      // One exchange carries both sides' edits; nothing answers a remote change with a write.
      expect(rounds).toBe(1);
      expect(JSON.stringify(a.state.doc.toJSON())).toBe(JSON.stringify(b.state.doc.toJSON()));
      expect(JSON.stringify(loroA.getMap("doc").toJSON())).toBe(JSON.stringify(loroB.getMap("doc").toJSON()));
      expect(JSON.stringify(stored(loroA).toJSON())).toBe(JSON.stringify(a.state.doc.toJSON()));
      scenario.check(cells(a.state.doc));
      // The next local edit makes the table rectangular, and that converges too.
      typeIn(a, 0, 0, "!");
      await nextTask();
      await sync();
      expect(new Set(rowLengths(a.state.doc)).size).toBe(1);
      expect(JSON.stringify(b.state.doc.toJSON())).toBe(JSON.stringify(a.state.doc.toJSON()));
    });
  }

  it("leave a ragged table ragged over many exchanges until a local edit (scenario d)", async () => {
    const { a, b, sync } = await twoPeers(table(grid(3, 3)));
    act(a, 0, 1, tableCommands.columnRight);
    act(b, 2, 0, tableCommands.rowBelow);
    await nextTask();
    await sync();
    const ragged = rowLengths(a.state.doc);
    expect(ragged).toEqual([4, 4, 4, 3]);
    for (let round = 0; round < 8; round += 1) expect(await sync()).toBe(0);
    expect(rowLengths(a.state.doc)).toEqual(ragged);
    expect(rowLengths(b.state.doc)).toEqual(ragged);
    expect(b.dom.querySelectorAll(".table-pad")).toHaveLength(1);
  });

  it("undo only the person's own table command", async () => {
    const { a, b, sync } = await twoPeers(table(grid(2, 2)));
    act(a, 1, 0, tableCommands.rowBelow);
    await nextTask();
    await sync();
    typeIn(b, 1, 1, "-B");
    await nextTask();
    await sync();
    expect(press(a, "Mod-z")).toBe(true);
    await nextTask();
    await sync();
    expect(cells(a.state.doc)).toEqual([["r0c0", "r0c1"], ["r1c0", "r1c1-B"]]);
    expect(cells(b.state.doc)).toEqual(cells(a.state.doc));
  });
});
