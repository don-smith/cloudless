// @vitest-environment happy-dom
/// <reference types="node" />
// Verifies: TEAM.SYS.DOCS-R13, TEAM.SYS.DOCS-R11 — task items show a checkbox a person can tick,
// collaboratively, become tasks from `[ ] ` and `[x] `, and continue as unticked tasks on Enter.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { createNodeFromLoroObj } from "loro-prosemirror";
import type { LoroDocType } from "loro-prosemirror";
import { DOMParser, DOMSerializer } from "prosemirror-model";
import type { Node } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it } from "vitest";
import type { GuardHost } from "./guard";
import { MARK_EXPAND, schema } from "./schema";
import { TASK_BOX_LABEL } from "./tasks";
import { editorPlugins, initialDocument } from "./view";

const GENESIS = join(import.meta.dirname, "../../../fixtures/body-trees/from-rust/00-genesis.loro");

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function paragraph(text = ""): Node {
  return schema.node("paragraph", null, text ? [schema.text(text)] : []);
}

/** A list item: `checked` null is an ordinary item. */
function item(text: string, checked: boolean | null = null, ...rest: Node[]): Node {
  return schema.node("list_item", { checked }, [paragraph(text), ...rest]);
}

function bullets(...items: Node[]): Node {
  return schema.node("bullet_list", null, items);
}

/** Every list item in `doc`, in order, as `[checked, own text]`. */
function items(doc: Node): [boolean | null, string][] {
  const out: [boolean | null, string][] = [];
  doc.descendants((node) => {
    if (node.type.name === "list_item") out.push([node.attrs.checked as boolean | null, node.firstChild?.textContent ?? ""]);
    return true;
  });
  return out;
}

const idleGuard: GuardHost = { unsentBytes: () => 0, flush: () => {}, refused: () => {} };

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
async function bound(loro: LoroDoc): Promise<EditorView> {
  const mount = document.createElement("div");
  document.body.append(mount);
  const view = new EditorView(mount, {
    state: EditorState.create({ schema, doc: initialDocument(loro), plugins: editorPlugins(loro, idleGuard, () => true) }),
  });
  views.push(view);
  await nextTask();
  return view;
}

/** An editor over `blocks`, bound to its own Loro document. */
async function editing(...blocks: Node[]): Promise<{ view: EditorView; loro: LoroDoc }> {
  const loro = genesisPeer(80n);
  const view = await bound(loro);
  view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, blocks));
  await nextTask();
  return { view, loro };
}

/** What Loro holds, read back as a ProseMirror document. */
function stored(loro: LoroDoc): Node {
  return createNodeFromLoroObj(schema, (loro as unknown as LoroDocType).getMap("doc"), new Map());
}

/** Puts the caret at offset `at` (or the end) of the paragraph holding `text`. */
function caretIn(view: EditorView, text: string, at?: number): void {
  let pos = -1;
  view.state.doc.descendants((node, offset) => {
    if (pos < 0 && node.type.name === "paragraph" && node.textContent === text) pos = offset + 1 + (at ?? node.content.size);
    return pos < 0;
  });
  expect(pos).toBeGreaterThan(0);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
}

/** Types `text` as the browser would: each character goes through the input rules first. */
function type(view: EditorView, text: string): void {
  for (const character of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (handler) => handler(view, from, to, character, () => view.state.tr));
    if (!handled) view.dispatch(view.state.tr.insertText(character, from, to));
  }
}

function press(view: EditorView, key: string): boolean {
  const event = new KeyboardEvent("keydown", { key });
  return view.someProp("handleKeyDown", (handler) => handler(view, event)) ?? false;
}

function boxes(view: EditorView): HTMLInputElement[] {
  return [...view.dom.querySelectorAll<HTMLInputElement>("input.task-box")];
}

describe("the task item schema", () => {
  it("serialises a task item for the clipboard and parses it back", () => {
    const list = bullets(item("todo", false), item("done", true), item("plain"));
    const dom = DOMSerializer.fromSchema(schema).serializeFragment(schema.node("doc", null, [list]).content);
    const holder = document.createElement("div");
    holder.append(dom);
    expect(holder.innerHTML).toContain('<li class="task-item" data-checked="true">');
    expect(holder.querySelectorAll("li")[2]!.hasAttribute("data-checked")).toBe(false);
    const parsed = DOMParser.fromSchema(schema).parse(holder);
    expect(items(parsed)).toEqual([[false, "todo"], [true, "done"], [null, "plain"]]);
  });

  it("parses a GitHub-style task item with a checkbox as a task item", () => {
    const holder = document.createElement("div");
    holder.innerHTML = '<ul><li><input type="checkbox" checked> shipped</li><li><p><input type="checkbox"> next</p></li><li>plain</li></ul>';
    expect(items(DOMParser.fromSchema(schema).parse(holder))).toEqual([[true, "shipped"], [false, "next"], [null, "plain"]]);
  });
});

describe("the checkbox", () => {
  it("shows a labelled checkbox on a task item only", async () => {
    const { view } = await editing(bullets(item("todo", false), item("done", true), item("plain")));
    const shown = boxes(view);
    expect(shown).toHaveLength(2);
    expect(shown.map((box) => box.checked)).toEqual([false, true]);
    expect(shown.every((box) => box.getAttribute("aria-label") === TASK_BOX_LABEL)).toBe(true);
    expect(view.dom.querySelector("li.task-item[data-checked='true']")?.textContent).toBe("done");
    expect(view.dom.querySelectorAll("li:not(.task-item)")).toHaveLength(1);
  });

  it("ticks and clears the item through the document and stores it in Loro", async () => {
    const { view, loro } = await editing(bullets(item("todo", false), item("plain")));
    boxes(view)[0]!.click();
    expect(items(view.state.doc)).toEqual([[true, "todo"], [null, "plain"]]);
    expect(boxes(view)[0]!.checked).toBe(true);
    await nextTask();
    expect(items(stored(loro))).toEqual([[true, "todo"], [null, "plain"]]);
    // The binding stores no null: an ordinary item has no `checked` at all.
    const json = JSON.stringify(loro.getMap("doc").toJSON());
    expect(json.match(/"checked"/g)).toHaveLength(1);
    boxes(view)[0]!.click();
    expect(items(view.state.doc)).toEqual([[false, "todo"], [null, "plain"]]);
  });

  it("does not change when the editor is read-only", async () => {
    const { view } = await editing(bullets(item("todo", false)));
    view.setProps({ editable: () => false });
    boxes(view)[0]!.click();
    expect(items(view.state.doc)).toEqual([[false, "todo"]]);
    expect(boxes(view)[0]!.checked).toBe(false);
  });

  it("keeps the caret where it was and its events from the editor", async () => {
    const { view } = await editing(bullets(item("todo", false)), paragraph("after"));
    caretIn(view, "after", 2);
    const before = view.state.selection.from;
    const box = boxes(view)[0]!;
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    box.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    box.click();
    expect(view.state.selection.from).toBe(before);
    // An item that stops being a task loses its checkbox; one that becomes a task gains it.
    view.dispatch(view.state.tr.setNodeMarkup(1, undefined, { checked: null }));
    expect(boxes(view)).toHaveLength(0);
    view.dispatch(view.state.tr.setNodeMarkup(1, undefined, { checked: false }));
    expect(boxes(view)).toHaveLength(1);
  });
});

describe("typing a task", () => {
  it("turns a list item into a task item from `[ ] ` and `[x] ` at its start", async () => {
    const { view } = await editing(bullets(item(""), item("")));
    caretIn(view, "", 0);
    type(view, "[ ] open");
    expect(items(view.state.doc)[0]).toEqual([false, "open"]);
    const second = view.state.doc.firstChild!.child(0).nodeSize + 1 + 1 + 1;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, second)));
    type(view, "[X] closed");
    expect(items(view.state.doc)).toEqual([[false, "open"], [true, "closed"]]);
  });

  it("leaves `[ ] ` as text outside a list item and after other text", async () => {
    const { view } = await editing(paragraph(""), bullets(item("a")));
    caretIn(view, "", 0);
    type(view, "[ ] x");
    expect(view.state.doc.firstChild!.textContent).toBe("[ ] x");
    caretIn(view, "a");
    type(view, " [ ] ");
    expect(items(view.state.doc)).toEqual([[null, "a [ ] "]]);
  });

  it("starts a task list from `- [ ] ` typed in an empty paragraph", async () => {
    const { view } = await editing(paragraph(""));
    caretIn(view, "", 0);
    type(view, "- [ ] first");
    expect(items(view.state.doc)).toEqual([[false, "first"]]);
  });
});

describe("Enter in a task item", () => {
  it("adds an unticked task item after a ticked one", async () => {
    const { view } = await editing(bullets(item("done", true)));
    caretIn(view, "done");
    expect(press(view, "Enter")).toBe(true);
    type(view, "next");
    expect(items(view.state.doc)).toEqual([[true, "done"], [false, "next"]]);
  });

  it("splits a ticked item into a ticked one and an unticked one", async () => {
    const { view } = await editing(bullets(item("donenext", true)));
    caretIn(view, "donenext", 4);
    expect(press(view, "Enter")).toBe(true);
    expect(items(view.state.doc)).toEqual([[true, "done"], [false, "next"]]);
  });

  it("adds an ordinary item after an ordinary one", async () => {
    const { view } = await editing(bullets(item("plain")));
    caretIn(view, "plain");
    expect(press(view, "Enter")).toBe(true);
    expect(items(view.state.doc)).toEqual([[null, "plain"], [null, ""]]);
  });

  it("leaves the list from an empty task item, and keeps a ticked parent ticked", async () => {
    const { view } = await editing(bullets(item("a", false), item("", false)));
    caretIn(view, "", 0);
    expect(press(view, "Enter")).toBe(true);
    expect(items(view.state.doc)).toEqual([[false, "a"]]);
    expect(view.state.doc.lastChild!.type.name).toBe("paragraph");

    const nested = await editing(bullets(item("parent", true, bullets(item("child", false), item("", false)))));
    caretIn(nested.view, "", 0);
    expect(press(nested.view, "Enter")).toBe(true);
    const after = items(nested.view.state.doc);
    expect(after[0]).toEqual([true, "parent"]);
    expect(after).toContainEqual([false, "child"]);
  });
});

describe("two peers", () => {
  async function twoPeers(base: Node): Promise<{ a: EditorView; b: EditorView; sync: () => Promise<void> }> {
    const loroA = genesisPeer(4n);
    const a = await bound(loroA);
    a.dispatch(a.state.tr.replaceWith(0, a.state.doc.content.size, [base]));
    await nextTask();
    const loroB = genesisPeer(5n);
    loroB.import(loroA.export({ mode: "update", from: loroB.oplogVersion() }));
    const b = await bound(loroB);
    const sync = async (): Promise<void> => {
      for (let round = 0; round < 4; round += 1) {
        const toB = loroA.export({ mode: "update", from: loroB.oplogVersion() });
        const toA = loroB.export({ mode: "update", from: loroA.oplogVersion() });
        loroB.import(toB);
        loroA.import(toA);
        await nextTask();
        await nextTask();
      }
    };
    return { a, b, sync };
  }

  it("see each other's toggles", async () => {
    const { a, b, sync } = await twoPeers(bullets(item("one", false), item("two", false)));
    boxes(a)[0]!.click();
    await nextTask();
    await sync();
    expect(items(b.state.doc)).toEqual([[true, "one"], [false, "two"]]);
    expect(boxes(b)[0]!.checked).toBe(true);
  });

  it("keep a toggle and concurrent typing in the same item", async () => {
    const { a, b, sync } = await twoPeers(bullets(item("one", false)));
    boxes(a)[0]!.click();
    caretIn(b, "one");
    type(b, " more");
    await nextTask();
    await sync();
    expect(items(a.state.doc)).toEqual([[true, "one more"]]);
    expect(JSON.stringify(a.state.doc.toJSON())).toBe(JSON.stringify(b.state.doc.toJSON()));
  });
});
