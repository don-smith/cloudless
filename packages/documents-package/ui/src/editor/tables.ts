import { CellSelection, tableEditing } from "prosemirror-tables";
import type { Node, NodeType } from "prosemirror-model";
import { Plugin, PluginKey, TextSelection } from "prosemirror-state";
import type { Command, EditorState, Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import type { EditorView, NodeView, ViewMutationRecord } from "prosemirror-view";
import { loroSyncPluginKey } from "loro-prosemirror";
import { MAX_TABLE_CELLS, guardHostOf } from "./guard";
import { schema } from "./schema";
import type { Align } from "./schema";

/**
 * Editing GFM tables: the commands of the docked table toolbar and the keyboard, the rule that
 * keeps tables rectangular on local edits only, the rendering of alignment and of short rows,
 * and the table's scroll frame.
 *
 * A table is `table` > `table_row` > `table_header` | `table_cell`, with no spans. Its first row is
 * the header row; only header cells carry `align`. Concurrent structural edits may leave rows of
 * different lengths: that is a valid stored state, drawn with pad cells, and the next local edit
 * to that table pads it (rule 1). Remote changes never trigger a normalising write.
 */

const nodes = {
  paragraph: schema.nodes.paragraph,
  table: schema.nodes.table!,
  table_row: schema.nodes.table_row!,
  table_header: schema.nodes.table_header!,
  table_cell: schema.nodes.table_cell!,
};

/** Whether `tr` replays the Loro document into the view: a remote import, an undo, or the load. */
function replaysLoro(tr: Transaction): boolean {
  const type = (tr.getMeta(loroSyncPluginKey) as { type?: string } | undefined)?.type;
  return type === "non-local-updates" || type === "update-state";
}

// ---------------------------------------------------------------- the shape of one table

/** A table in a document: its node and the position before it. */
type TableAt = Readonly<{ node: Node; pos: number }>;

/** The table around the selection, and the rows and columns its selection covers (inclusive). */
export type TableContext = TableAt & Readonly<{ top: number; bottom: number; left: number; right: number; row: number; column: number }>;

/** The row and column of the cell that `$cell` (a position directly before a cell) points at. */
function cellIndex(state: EditorState, before: number): { table: TableAt; row: number; column: number } {
  const $cell = state.doc.resolve(before);
  const rowDepth = $cell.depth;
  return {
    table: { node: $cell.node(rowDepth - 1), pos: $cell.before(rowDepth - 1) },
    row: $cell.index(rowDepth - 1),
    column: $cell.index(rowDepth),
  };
}

/** The position before the cell around `pos`, or `null` outside a table. */
function cellBefore(state: EditorState, pos: number): number | null {
  const $pos = state.doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const role = $pos.node(depth).type.spec.tableRole as string | undefined;
    if (role === "cell" || role === "header_cell") return $pos.before(depth);
  }
  return null;
}

/** The table the selection is in, and which of its rows and columns the selection covers. */
export function tableContext(state: EditorState): TableContext | null {
  const { selection } = state;
  let anchor: number | null;
  let head: number | null;
  if (selection instanceof CellSelection) {
    anchor = selection.$anchorCell.pos;
    head = selection.$headCell.pos;
  } else {
    anchor = cellBefore(state, selection.anchor);
    head = cellBefore(state, selection.head);
  }
  if (head === null) return null;
  const at = cellIndex(state, head);
  const from = anchor === null ? at : cellIndex(state, anchor);
  if (from.table.pos !== at.table.pos) return { ...at.table, top: at.row, bottom: at.row, left: at.column, right: at.column, row: at.row, column: at.column };
  return {
    ...at.table,
    top: Math.min(from.row, at.row),
    bottom: Math.max(from.row, at.row),
    left: Math.min(from.column, at.column),
    right: Math.max(from.column, at.column),
    row: at.row,
    column: at.column,
  };
}

function widest(table: Node): number {
  let width = 0;
  table.forEach((row) => { width = Math.max(width, row.childCount); });
  return width;
}

/** The position before cell (`row`, `column`) of the table before `tablePos`, or `null` when the row is short. */
export function cellPos(table: Node, tablePos: number, row: number, column: number): number | null {
  if (row >= table.childCount) return null;
  let pos = tablePos + 1;
  for (let index = 0; index < row; index += 1) pos += table.child(index).nodeSize;
  const cells = table.child(row);
  if (column >= cells.childCount) return null;
  pos += 1;
  for (let index = 0; index < column; index += 1) pos += cells.child(index).nodeSize;
  return pos;
}

/** The cell type of row `row`: the first row holds header cells. */
function cellType(row: number): NodeType {
  return row === 0 ? nodes.table_header : nodes.table_cell;
}

/**
 * Makes the table before `tablePos` in `tr` rectangular with the right cell kinds: every row is
 * padded at its end to the widest row, header cells hold the first row and only the first row.
 * Each fix is the smallest step that makes it (an insert, or one cell's markup), so a concurrent
 * edit to any cell stays where it is. Returns whether it changed anything.
 */
function normalise(tr: Transaction, tablePos: number): boolean {
  const table = tr.doc.nodeAt(tablePos);
  if (table?.type !== nodes.table) return false;
  const width = widest(table);
  let changed = false;
  // From the last row up, so the positions of the rows above stay as computed.
  let rowEnd = tablePos + table.nodeSize - 1;
  for (let row = table.childCount - 1; row >= 0; row -= 1) {
    const cells = table.child(row);
    const rowStart = rowEnd - cells.nodeSize;
    const type = cellType(row);
    const missing = width - cells.childCount;
    if (missing > 0) {
      tr.insert(rowEnd - 1, Array.from({ length: missing }, () => type.create()));
      changed = true;
    }
    let pos = rowStart + 1;
    cells.forEach((cell) => {
      if (cell.type !== type) {
        const { colspan, rowspan, colwidth } = cell.attrs as Record<string, unknown>;
        tr.setNodeMarkup(pos, type, type === nodes.table_header ? { colspan, rowspan, colwidth, align: null } : { colspan, rowspan, colwidth });
        changed = true;
      }
      pos += cell.nodeSize;
    });
    rowEnd = rowStart;
  }
  return changed;
}

/** Every table in `doc` that is not the same node in `old`, by position (as `fixTables` finds them). */
function changedTables(old: Node | null, doc: Node, offset: number, found: (pos: number) => void): void {
  doc.forEach((child, childOffset, index) => {
    const before = old !== null && index < old.childCount ? old.child(index) : null;
    if (before === child) return;
    const pos = offset + childOffset;
    if (child.type === nodes.table) found(pos);
    else if (!child.isTextblock && !child.isLeaf) changedTables(before !== null && before.type === child.type ? before : null, child, pos + 1, found);
  });
}

// ---------------------------------------------------------------- plugins

/**
 * `prosemirror-tables`' table editing (cell selection, arrow keys between cells, pasting cells),
 * with its normaliser replaced by {@link normalise} and run on local edits only. A transaction
 * that replays the Loro document (a remote import, an undo, the first load) is never answered
 * with a normalising write: two Installations would otherwise each repair the same rows, and
 * their repairs would merge into ever longer rows.
 */
export function localTableEditing(): Plugin {
  const plugin = tableEditing({ allowTableNodeSelection: false });
  const original = plugin.spec.appendTransaction;
  plugin.spec.appendTransaction = function (transactions, oldState, newState) {
    if (transactions.some(replaysLoro)) return null;
    if (transactions.some((tr) => tr.docChanged)) {
      const positions: number[] = [];
      changedTables(oldState.doc, newState.doc, 0, (pos) => positions.push(pos));
      const tr = newState.tr;
      let changed = false;
      for (const pos of positions.reverse()) changed = normalise(tr, pos) || changed;
      if (changed) return tr;
    }
    return original?.call(this, transactions, oldState, newState);
  };
  return plugin;
}

/** The alignment of each column, from the header row. */
function alignments(table: Node): Align[] {
  const result: Align[] = [];
  table.firstChild?.forEach((cell) => result.push((cell.attrs.align ?? null) as Align));
  return result;
}

/** What a pad cell tells a Member. */
export const PAD_CELL_TOOLTIP = "A concurrent edit left this row short. The next edit to this table fills it.";

function tableDecorationSet(doc: Node): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type !== nodes.table) return !node.isTextblock;
    const aligned = alignments(node);
    const width = widest(node);
    let rowPos = pos + 1;
    node.forEach((row, _offset, rowIndex) => {
      let cellAt = rowPos + 1;
      row.forEach((cell, _cellOffset, column) => {
        const align = aligned[column];
        if (rowIndex > 0 && align) decorations.push(Decoration.node(cellAt, cellAt + cell.nodeSize, { "data-align": align }));
        cellAt += cell.nodeSize;
      });
      for (let pad = 0; pad < width - row.childCount; pad += 1) {
        const header = rowIndex === 0;
        decorations.push(Decoration.widget(rowPos + row.nodeSize - 1, () => {
          const element = document.createElement(header ? "th" : "td");
          element.className = "table-pad";
          element.title = PAD_CELL_TOOLTIP;
          element.contentEditable = "false";
          return element;
        }, { side: 1 + pad, key: `table-pad-${String(header)}-${String(pad)}`, ignoreSelection: true }));
      }
      rowPos += row.nodeSize;
    });
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

const decorationCache = new WeakMap<Node, DecorationSet>();

/**
 * Draws what the stored table means: body cells take their column's header alignment
 * (`data-align`), and a short row is drawn as wide as the widest with pad cells, as the
 * Canonical Markdown writes it. Each table is drawn in its scroll frame ({@link TableView}).
 * Nothing here is part of the document.
 */
export function tableDecorations(): Plugin {
  return new Plugin({
    props: {
      decorations(state) {
        let set = decorationCache.get(state.doc);
        if (set === undefined) {
          set = tableDecorationSet(state.doc);
          decorationCache.set(state.doc, set);
        }
        return set;
      },
      nodeViews: { table: () => new TableView() },
    },
  });
}

/**
 * The frame of one table: it scrolls sideways inside the Document, and shows a fade at each edge
 * that has more columns beyond it (`data-more-start`, `data-more-end`).
 */
export class TableView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly table: HTMLElement;
  private readonly observer: ResizeObserver | null;
  private frame = 0;
  private readonly measureSoon = (): void => {
    if (this.frame !== 0) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.measure();
    });
  };

  constructor() {
    this.dom = document.createElement("div");
    this.dom.className = "table-frame";
    this.scroller = document.createElement("div");
    this.scroller.className = "table-scroll";
    this.table = document.createElement("table");
    this.table.className = "documents-table";
    this.contentDOM = document.createElement("tbody");
    this.table.append(this.contentDOM);
    this.scroller.append(this.table);
    this.dom.append(this.scroller);
    this.scroller.addEventListener("scroll", this.measureSoon, { passive: true });
    this.observer = typeof ResizeObserver === "function" ? new ResizeObserver(this.measureSoon) : null;
    this.observer?.observe(this.scroller);
    this.observer?.observe(this.table);
    this.measureSoon();
  }

  /** Marks the edges that have more columns beyond them. */
  measure(): void {
    const max = this.scroller.scrollWidth - this.scroller.clientWidth;
    const left = Math.abs(this.scroller.scrollLeft);
    this.flag("moreStart", max > 1 && left > 1);
    this.flag("moreEnd", max > 1 && left < max - 1);
  }

  private flag(name: "moreStart" | "moreEnd", on: boolean): void {
    if ((this.dom.dataset[name] === "true") !== on) {
      if (on) this.dom.dataset[name] = "true";
      else delete this.dom.dataset[name];
    }
  }

  update(node: Node): boolean {
    if (node.type !== nodes.table) return false;
    this.measureSoon();
    return true;
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    if (mutation.type === "selection") return false;
    // The frame's own attributes and scroll state are not content.
    return mutation.target === this.dom || mutation.target === this.scroller || mutation.target === this.table;
  }

  destroy(): void {
    cancelAnimationFrame(this.frame);
    this.scroller.removeEventListener("scroll", this.measureSoon);
    this.observer?.disconnect();
  }
}

// ---------------------------------------------------------------- commands

/**
 * A command on the table around the selection. `allowed` decides it on the table as stored; `apply`
 * then runs on a transaction in which that table was first made rectangular ({@link normalise}),
 * given the table as it is there.
 */
function tableCommand(
  allowed: (context: TableContext, state: EditorState) => boolean,
  apply: (tr: Transaction, table: TableAt, context: TableContext) => void,
): Command {
  return (state, dispatch) => {
    const context = tableContext(state);
    if (context === null || !allowed(context, state)) return false;
    if (dispatch) {
      const tr = state.tr;
      normalise(tr, context.pos);
      apply(tr, { node: tr.doc.nodeAt(context.pos)!, pos: context.pos }, context);
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Puts the caret at the end of cell (`row`, `column`), or the nearest cell that exists. */
function caretInCell(tr: Transaction, tablePos: number, row: number, column: number, selectContent = false): void {
  const table = tr.doc.nodeAt(tablePos);
  if (table?.type !== nodes.table || table.childCount === 0) return;
  const targetRow = Math.max(0, Math.min(row, table.childCount - 1));
  const cells = table.child(targetRow).childCount;
  if (cells === 0) return;
  const pos = cellPos(table, tablePos, targetRow, Math.max(0, Math.min(column, cells - 1)))!;
  const cell = tr.doc.nodeAt(pos)!;
  const end = pos + 1 + cell.content.size;
  tr.setSelection(TextSelection.create(tr.doc, selectContent ? pos + 1 : end, end));
}

function newRow(width: number): Node {
  return nodes.table_row.create(null, Array.from({ length: width }, () => nodes.table_cell.create()));
}

/** Whether adding `rows` rows and `columns` columns keeps the table within {@link MAX_TABLE_CELLS}. */
function withinBudget(table: Node, rows: number, columns: number): boolean {
  return (table.childCount + rows) * (widest(table) + columns) <= MAX_TABLE_CELLS;
}

/** Inserts a body row before row `index` of the (rectangular) table. */
function insertRowAt(tr: Transaction, table: TableAt, index: number): void {
  let pos = table.pos + 1;
  for (let row = 0; row < index; row += 1) pos += table.node.child(row).nodeSize;
  tr.insert(pos, newRow(widest(table.node)));
}

/** A row above the selection. Never above the header row: GFM's header is the first row. */
const rowAbove = tableCommand(
  (context) => context.top > 0 && withinBudget(context.node, 1, 0),
  (tr, table, context) => insertRowAt(tr, table, context.top),
);

const rowBelow = tableCommand(
  (context) => withinBudget(context.node, 1, 0),
  (tr, table, context) => insertRowAt(tr, table, context.bottom + 1),
);

/** Deletes the selected rows. The header row is never deleted alone: delete the table instead. */
const rowDelete = tableCommand(
  (context) => context.top > 0,
  (tr, table, context) => {
    let from = table.pos + 1;
    for (let row = 0; row < context.top; row += 1) from += table.node.child(row).nodeSize;
    let to = from;
    for (let row = context.top; row <= context.bottom; row += 1) to += table.node.child(row).nodeSize;
    tr.delete(from, to);
    caretInCell(tr, table.pos, context.top, context.column);
  },
);

/** Inserts an empty column before column `index` of the (rectangular) table, a cell in each row. */
function insertColumnAt(tr: Transaction, table: TableAt, index: number): void {
  for (let row = table.node.childCount - 1; row >= 0; row -= 1) {
    const cells = table.node.child(row);
    const at = index < cells.childCount ? cellPos(table.node, table.pos, row, index)! : cellPos(table.node, table.pos, row, 0)! - 1 + cells.nodeSize - 1;
    tr.insert(at, cellType(row).create());
  }
}

const columnLeft = tableCommand(
  (context) => withinBudget(context.node, 0, 1),
  (tr, table, context) => insertColumnAt(tr, table, context.left),
);

const columnRight = tableCommand(
  (context) => withinBudget(context.node, 0, 1),
  (tr, table, context) => insertColumnAt(tr, table, context.right + 1),
);

/** Deletes the selected columns, never every column: delete the table instead. */
const columnDelete = tableCommand(
  (context) => context.right - context.left + 1 < widest(context.node),
  (tr, table, context) => {
    for (let row = table.node.childCount - 1; row >= 0; row -= 1) {
      const from = cellPos(table.node, table.pos, row, context.left)!;
      const last = cellPos(table.node, table.pos, row, context.right)!;
      tr.delete(from, last + table.node.child(row).child(context.right).nodeSize);
    }
    caretInCell(tr, table.pos, context.row, context.left);
  },
);

/** The alignment of the selected columns: one value, or `"mixed"`. */
export function currentAlign(state: EditorState): Align | "mixed" {
  const context = tableContext(state);
  if (context === null) return null;
  const aligned = alignments(context.node);
  let found: Align | "mixed" | undefined;
  for (let column = context.left; column <= context.right; column += 1) {
    const align = aligned[column] ?? null;
    if (found === undefined) found = align;
    else if (found !== align) found = "mixed";
  }
  return found ?? null;
}

/** Aligns the selected columns; choosing their current alignment again clears it. */
function align(value: Exclude<Align, null>): Command {
  return (state, dispatch) => {
    const next = currentAlign(state) === value ? null : value;
    return tableCommand(() => true, (tr, table, context) => {
      for (let column = context.left; column <= context.right; column += 1) {
        const pos = cellPos(table.node, table.pos, 0, column)!;
        const header = tr.doc.nodeAt(pos)!;
        if (header.attrs.align !== next) tr.setNodeMarkup(pos, null, { ...header.attrs, align: next });
      }
    })(state, dispatch);
  };
}

const tableDelete = tableCommand(
  () => true,
  (tr, table) => {
    tr.delete(table.pos, table.pos + table.node.nodeSize);
    const at = Math.min(table.pos, tr.doc.content.size);
    tr.setSelection(TextSelection.near(tr.doc.resolve(at)));
  },
);

/** The docked table toolbar's commands. Each is dry-run to decide whether its button is enabled. */
export const tableCommands = {
  rowAbove,
  rowBelow,
  rowDelete,
  columnLeft,
  columnRight,
  columnDelete,
  alignLeft: align("left"),
  alignCenter: align("center"),
  alignRight: align("right"),
  tableDelete,
} as const;

/** Where a new table goes: in place of an empty paragraph, else after the block holding the caret. */
function insertionPoint(state: EditorState, table: Node): { from: number; to: number } | null {
  const { $from } = state.selection;
  if ($from.depth === 0) {
    // A selected top-level block (a rule, a Preserved Block): after it.
    const index = state.doc.resolve(state.selection.to).index(0);
    return state.doc.canReplaceWith(index, index, table.type) ? { from: state.selection.to, to: state.selection.to } : null;
  }
  const parent = $from.parent;
  if (parent.type === nodes.paragraph && parent.content.size === 0 && $from.depth > 0) {
    const container = $from.node($from.depth - 1);
    const index = $from.index($from.depth - 1);
    if (container.canReplaceWith(index, index + 1, table.type)) return { from: $from.before(), to: $from.after() };
  }
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const container = $from.node(depth - 1);
    const index = $from.index(depth - 1) + 1;
    if (container.type.spec.tableRole === undefined && container.canReplaceWith(index, index, table.type)) {
      const pos = $from.after(depth);
      return { from: pos, to: pos };
    }
  }
  return null;
}

/**
 * A new `columns` × `rows` table (its first row is the header, labelled "Column 1"…), with the first
 * header's text selected for typing over. A paragraph follows it when nothing else would.
 */
export function insertTable(rows: number, columns: number): Command {
  return (state, dispatch) => {
    if (rows < 1 || columns < 1 || rows * columns > MAX_TABLE_CELLS) return false;
    const header = nodes.table_row.create(null, Array.from({ length: columns }, (_, index) => nodes.table_header.create(null, schema.text(`Column ${String(index + 1)}`))));
    const table = nodes.table.create(null, [header, ...Array.from({ length: rows - 1 }, () => newRow(columns))]);
    const place = insertionPoint(state, table);
    if (place === null) return false;
    if (dispatch) {
      const tr = state.tr.replaceWith(place.from, place.to, table);
      const after = place.from + table.nodeSize;
      const $after = tr.doc.resolve(after);
      if ($after.nodeAfter === null && $after.parent.canReplaceWith($after.index(), $after.index(), nodes.paragraph)) tr.insert(after, nodes.paragraph.create());
      const first = place.from + 3;
      tr.setSelection(TextSelection.create(tr.doc, first, first + header.child(0).content.size));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

// ---------------------------------------------------------------- keyboard

/** Adds a body row at the end of the table, or tells the Member the table is full. */
function addRowAtEnd(state: EditorState, context: TableContext, dispatch: (tr: Transaction) => void, column: number, selectContent: boolean): void {
  if (!withinBudget(context.node, 1, 0)) {
    guardHostOf(state)?.refused("table_too_large");
    return;
  }
  const tr = state.tr;
  normalise(tr, context.pos);
  const table = tr.doc.nodeAt(context.pos)!;
  insertRowAt(tr, { node: table, pos: context.pos }, table.childCount);
  caretInCell(tr, context.pos, table.childCount, column, selectContent);
  dispatch(tr.scrollIntoView());
}

/** Tab and Shift-Tab: the next or previous cell, row by row. Tab in the last cell adds a row. */
function nextCell(direction: 1 | -1): Command {
  return (state, dispatch) => {
    const context = tableContext(state);
    if (context === null) return false;
    if (!dispatch) return true;
    const { node, row, column } = context;
    let targetRow = row;
    let targetColumn = column + direction;
    while (targetRow >= 0 && targetRow < node.childCount && (targetColumn < 0 || targetColumn >= node.child(targetRow).childCount)) {
      targetRow += direction;
      if (targetRow < 0 || targetRow >= node.childCount) break;
      targetColumn = direction > 0 ? 0 : node.child(targetRow).childCount - 1;
    }
    if (targetRow >= node.childCount) {
      addRowAtEnd(state, context, dispatch, 0, true);
      return true;
    }
    if (targetRow < 0) return true;
    const tr = state.tr;
    caretInCell(tr, context.pos, targetRow, targetColumn, true);
    dispatch(tr.scrollIntoView());
    return true;
  };
}

/** Enter in a cell: the cell below (cells have no line breaks); in the last row, a new row. */
const cellBelow: Command = (state, dispatch) => {
  const context = tableContext(state);
  if (context === null) return false;
  if (!dispatch) return true;
  if (context.bottom + 1 >= context.node.childCount) {
    addRowAtEnd(state, context, dispatch, context.column, false);
    return true;
  }
  const tr = state.tr;
  caretInCell(tr, context.pos, context.bottom + 1, context.column);
  dispatch(tr.scrollIntoView());
  return true;
};

/** A key that does nothing in a cell (a cell holds no line break). */
const swallowInCell: Command = (state) => tableContext(state) !== null;

/** The table keys. They apply only in a table, and come before every other keymap. */
export function tableKeymap(): Record<string, Command> {
  return {
    Tab: nextCell(1),
    "Shift-Tab": nextCell(-1),
    Enter: cellBelow,
    "Shift-Enter": swallowInCell,
    "Mod-Enter": swallowInCell,
  };
}

// ---------------------------------------------------------------- the docked toolbar

type ToolbarEntry = Readonly<{ id: keyof typeof tableCommands; label: string; icon: string; danger?: boolean; align?: Exclude<Align, null> }>;

/** Inline SVG paths (16 × 16, stroked) of the table toolbar's icons. */
const ICONS: Readonly<Record<string, string>> = {
  rowAbove: '<rect x="2.5" y="9" width="11" height="4.5" rx="1"/><path d="M8 2v5M5.5 4.5h5"/>',
  rowBelow: '<rect x="2.5" y="2.5" width="11" height="4.5" rx="1"/><path d="M8 9v5M5.5 11.5h5"/>',
  rowDelete: '<rect x="2.5" y="5" width="11" height="6" rx="1"/><path d="M6.3 6.6l3.4 2.8M9.7 6.6l-3.4 2.8"/>',
  columnLeft: '<rect x="9" y="2.5" width="4.5" height="11" rx="1"/><path d="M4.5 5.5v5M2 8h5"/>',
  columnRight: '<rect x="2.5" y="2.5" width="4.5" height="11" rx="1"/><path d="M11.5 5.5v5M9 8h5"/>',
  columnDelete: '<rect x="5" y="2.5" width="6" height="11" rx="1"/><path d="M6.6 6.3l2.8 3.4M9.4 6.3l-2.8 3.4"/>',
  alignLeft: '<path d="M2.5 4h11M2.5 8h7M2.5 12h9.5"/>',
  alignCenter: '<path d="M2.5 4h11M4.5 8h7M3.5 12h9"/>',
  alignRight: '<path d="M2.5 4h11M6.5 8h7M4 12h9.5"/>',
  tableDelete: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9M7 7v4M9 7v4"/>',
  table: '<rect x="2" y="3" width="12" height="10" rx="1"/><path d="M2 6.5h12M2 10h12M6 3v10M10 3v10"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
};

/** An icon from {@link ICONS}, built through the DOM (the frame's policy forbids inline styles, not SVG). */
export function tableIcon(name: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const template = document.createElementNS("http://www.w3.org/2000/svg", "g");
  template.innerHTML = ICONS[name] ?? "";
  svg.append(...template.childNodes);
  return svg;
}

const TOOLBAR_GROUPS: ReadonlyArray<Readonly<{ label: string; entries: readonly ToolbarEntry[] }>> = [
  { label: "Row", entries: [
    { id: "rowAbove", label: "Insert row above", icon: "rowAbove" },
    { id: "rowBelow", label: "Insert row below", icon: "rowBelow" },
    { id: "rowDelete", label: "Delete row", icon: "rowDelete", danger: true },
  ] },
  { label: "Column", entries: [
    { id: "columnLeft", label: "Insert column left", icon: "columnLeft" },
    { id: "columnRight", label: "Insert column right", icon: "columnRight" },
    { id: "columnDelete", label: "Delete column", icon: "columnDelete", danger: true },
  ] },
  { label: "Align", entries: [
    { id: "alignLeft", label: "Align column left", icon: "alignLeft", align: "left" },
    { id: "alignCenter", label: "Align column center", icon: "alignCenter", align: "center" },
    { id: "alignRight", label: "Align column right", icon: "alignRight", align: "right" },
  ] },
  { label: "", entries: [{ id: "tableDelete", label: "Delete table", icon: "tableDelete", danger: true }] },
];

const toolbarKey = new PluginKey("documentsTableToolbar");

/**
 * The table toolbar (variant B): while the editor is editable and the selection is in a table, a
 * strip of icon buttons docks to that table's top edge. It lives in a layer beside the
 * ProseMirror DOM inside the scrolling editor surface, so it is never part of the document, and
 * it is placed through the CSSOM (the frame's policy forbids inline style attributes).
 */
export function tableToolbarPlugin(): Plugin {
  return new Plugin({ key: toolbarKey, view: (view) => new TableToolbar(view) });
}

export class TableToolbar {
  readonly element: HTMLElement;
  private readonly container: HTMLElement;
  private readonly buttons: Array<{ element: HTMLButtonElement; entry: ToolbarEntry }> = [];
  private readonly relayout = (): void => this.update(this.view);
  /** The body reflows (a panel opens, a font loads) without a transaction: follow the table. */
  private readonly observer: ResizeObserver | null;

  constructor(private readonly view: EditorView) {
    this.container = view.dom.parentElement ?? view.dom;
    this.element = document.createElement("div");
    this.element.className = "table-toolbar";
    this.element.setAttribute("role", "toolbar");
    this.element.setAttribute("aria-label", "Table");
    this.element.hidden = true;
    // Keep the editor's selection: a press must not move focus first.
    this.element.addEventListener("mousedown", (event) => event.preventDefault());
    TOOLBAR_GROUPS.forEach((group, index) => {
      if (index > 0) {
        const separator = document.createElement("span");
        separator.className = "table-toolbar-separator";
        this.element.append(separator);
      }
      if (group.label) {
        const label = document.createElement("span");
        label.className = "table-toolbar-label";
        label.textContent = group.label;
        this.element.append(label);
      }
      for (const entry of group.entries) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = entry.danger ? "table-tool table-tool--danger" : "table-tool";
        button.title = entry.label;
        button.setAttribute("aria-label", entry.label);
        if (entry.align) button.setAttribute("aria-pressed", "false");
        button.dataset.command = entry.id;
        button.append(tableIcon(entry.icon));
        button.addEventListener("click", () => {
          if (!this.view.editable) return;
          tableCommands[entry.id](this.view.state, this.view.dispatch, this.view);
          this.view.focus();
        });
        this.buttons.push({ element: button, entry });
        this.element.append(button);
      }
    });
    this.container.append(this.element);
    this.observer = typeof ResizeObserver === "function" ? new ResizeObserver(this.relayout) : null;
    this.observer?.observe(view.dom);
    view.dom.ownerDocument.defaultView?.addEventListener("resize", this.relayout);
    this.update(view);
  }

  update(view: EditorView): void {
    const context = view.editable ? tableContext(view.state) : null;
    const frame = context === null ? null : view.nodeDOM(context.pos) as HTMLElement | null;
    if (context === null || frame === null || !this.container.contains(frame)) {
      this.element.hidden = true;
      return;
    }
    const aligned = currentAlign(view.state);
    for (const { element, entry } of this.buttons) {
      element.disabled = !tableCommands[entry.id](view.state, undefined, view);
      if (entry.align) element.setAttribute("aria-pressed", String(aligned === entry.align));
    }
    this.element.hidden = false;
    const box = frame.getBoundingClientRect();
    const origin = this.container.getBoundingClientRect();
    this.element.style.left = `${String(Math.round(box.left - origin.left + this.container.scrollLeft))}px`;
    this.element.style.top = `${String(Math.round(box.top - origin.top + this.container.scrollTop - this.element.offsetHeight))}px`;
  }

  destroy(): void {
    this.observer?.disconnect();
    this.view.dom.ownerDocument.defaultView?.removeEventListener("resize", this.relayout);
    this.element.remove();
  }
}
