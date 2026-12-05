// @vitest-environment happy-dom
/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import type { Node } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HEADING_COPY_CLASS, headingLinksOf } from "./heading-copy";
import { headingLinks } from "./heading-links";
import type { HeadingLink } from "./heading-links";
import { MARK_EXPAND, schema } from "./schema";
import { DocumentEditor } from "./view";

const GENESIS = join(import.meta.dirname, "../../../fixtures/body-trees/from-rust/00-genesis.loro");

function genesisPeer(peer: bigint): LoroDoc {
  const doc = new LoroDoc();
  doc.import(new Uint8Array(readFileSync(GENESIS)));
  doc.setPeerId(peer);
  doc.configTextStyle(MARK_EXPAND);
  return doc;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const editors: DocumentEditor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const heading = (text: string, level = 2): Node => schema.node("heading", { level }, text ? schema.text(text) : undefined);
const paragraph = (text: string): Node => schema.node("paragraph", null, text ? schema.text(text) : undefined);

/** A rendered editor over `blocks`, bound to `loro`, copying heading links through `copy`. */
async function editorOver(blocks: Node[], options: {
  loro?: LoroDoc; editable?: boolean; copy?: (heading: HeadingLink) => Promise<{ ok: boolean }>;
} = {}): Promise<{ editor: DocumentEditor; view: EditorView; loro: LoroDoc; copy: ReturnType<typeof vi.fn> }> {
  const copy = vi.fn(options.copy ?? (async () => ({ ok: true })));
  const editor = new DocumentEditor({
    guard: { unsentBytes: () => 0, flush: () => undefined },
    onCopyMarkdown: () => undefined, onComment: () => undefined, copyHeading: copy,
  });
  editors.push(editor);
  document.body.append(editor.element);
  const loro = options.loro ?? genesisPeer(41n);
  editor.bind(loro, true);
  await nextTask();
  const view = editor.editorView!;
  if (blocks.length > 0) view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, blocks));
  await nextTask();
  if (options.editable === false) editor.bind(loro, false);
  return { editor, view, loro, copy };
}

function controls(view: EditorView): HTMLElement[] {
  return [...view.dom.querySelectorAll<HTMLElement>(`.${HEADING_COPY_CLASS}`)];
}

/** Everything the Loro body holds: its value and its version. */
function loroState(loro: LoroDoc): string {
  return JSON.stringify({ value: loro.toJSON(), version: loro.oplogVersion().toJSON() });
}

function caretIn(view: EditorView, headingIndex: number): void {
  const link = headingLinks(view.state.doc)[headingIndex]!;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, link.pos + 1)));
}

describe("heading copy controls", () => {
  it("puts one contenteditable=false control at the end of each heading, in the slug order", async () => {
    const { view } = await editorOver([heading("Intro"), paragraph("text"), heading("Café", 1), heading("Intro", 3)]);
    const found = controls(view);
    expect(found.map((control) => control.dataset.headingSlug)).toEqual(["intro", "café", "intro-1"]);
    for (const [index, control] of found.entries()) {
      expect(control.getAttribute("contenteditable")).toBe("false");
      expect(control.parentElement?.tagName).toBe(["H2", "H1", "H3"][index]);
      // Only ProseMirror's own cursor helpers may follow it.
      let next = control.nextSibling;
      while (next !== null) {
        expect((next as Element).className, "after the control").toMatch(/ProseMirror-(separator|trailingBreak)/);
        next = next.nextSibling;
      }
      expect(control.parentElement?.classList.contains("teamarness-inline-copy-host")).toBe(true);
      expect(control.textContent).toBe("");
    }
    expect(found[1]!.querySelector("button")?.getAttribute("aria-label")).toBe("Copy link to heading Café");
    expect(view.dom.querySelector("p .heading-copy")).toBeNull();
  });

  it("copies without changing the body, the Loro state or the selection", async () => {
    const { view, loro, copy } = await editorOver([heading("Intro"), paragraph("text"), heading("Plan")]);
    const body = view.state.doc.toJSON();
    const before = loroState(loro);
    caretIn(view, 0);
    const selection = view.state.selection.toJSON();
    const button = controls(view)[1]!.querySelector("button")!;
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    button.click();
    await nextTask();
    expect(copy).toHaveBeenCalledExactlyOnceWith(headingLinks(view.state.doc)[1]);
    expect(copy.mock.calls[0]![0]).toMatchObject({ slug: "plan", text: "Plan" });
    expect(view.state.doc.toJSON()).toEqual(body);
    expect(view.state.selection.toJSON()).toEqual(selection);
    await nextTask();
    expect(loroState(loro)).toBe(before);
    // The confirmation shows on that heading's control.
    expect(button.hasAttribute("data-teamarness-copied")).toBe(true);
  });

  it("leaves the Loro body exactly as an editor without controls leaves it", async () => {
    const blocks = [heading("One"), paragraph("p"), heading("Two", 4)];
    const withControls = await editorOver(blocks, { loro: genesisPeer(51n) });
    const without = new DocumentEditor({ guard: { unsentBytes: () => 0, flush: () => undefined }, onCopyMarkdown: () => undefined, onComment: () => undefined });
    editors.push(without);
    const plain = genesisPeer(51n);
    without.bind(plain, true);
    await nextTask();
    const view = without.editorView!;
    view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, blocks));
    await nextTask();
    expect(controls(view)).toEqual([]);
    expect(loroState(withControls.loro)).toBe(loroState(plain));
  });

  it("uses the same slugs as currentHeading and scrollToLocation", async () => {
    const { editor, view } = await editorOver([heading("A"), paragraph("x"), heading("A-1"), heading("A"), heading("")]);
    const slugs = controls(view).map((control) => control.dataset.headingSlug);
    expect(slugs).toEqual(["a", "a-1", "a-2", "section"]);
    expect(headingLinksOf(view.state).map((link) => link.slug)).toEqual(slugs);
    for (const [index, slug] of slugs.entries()) {
      caretIn(view, index);
      expect(editor.currentHeading?.slug).toBe(slug);
    }
    const surface = editor.scroller;
    surface.getBoundingClientRect = () => ({ top: 10 } as DOMRect);
    for (const [index, control] of controls(view).entries()) {
      control.parentElement!.getBoundingClientRect = () => ({ top: 10 + (index + 1) * 100 } as DOMRect);
    }
    for (const [index, slug] of slugs.entries()) {
      surface.scrollTop = 0;
      editor.scrollToLocation(slug);
      expect(surface.scrollTop, slug).toBe((index + 1) * 100);
    }
  });

  it("works in read-only mode", async () => {
    const { view, loro, copy } = await editorOver([heading("Read only")], { editable: false });
    expect(view.editable).toBe(false);
    const before = loroState(loro);
    controls(view)[0]!.querySelector("button")!.click();
    await nextTask();
    expect(copy).toHaveBeenCalledOnce();
    expect(copy.mock.calls[0]![0]).toMatchObject({ slug: "read-only" });
    expect(loroState(loro)).toBe(before);
  });

  it("shows nothing as copied when the copy fails", async () => {
    const { view } = await editorOver([heading("Fails")], { copy: async () => ({ ok: false }) });
    const button = controls(view)[0]!.querySelector("button")!;
    button.click();
    await nextTask();
    expect(button.hasAttribute("data-teamarness-copied")).toBe(false);
  });

  it("reassigns slugs when a concurrent edit inserts an earlier heading with the same text", async () => {
    const a = genesisPeer(61n);
    const b = genesisPeer(62n);
    a.subscribeLocalUpdates((update) => { b.import(update); });
    b.subscribeLocalUpdates((update) => { a.import(update); });
    const { editor, view, copy } = await editorOver([heading("Notes"), paragraph("body")], { loro: a });
    const remote = new DocumentEditor({ guard: { unsentBytes: () => 0, flush: () => undefined }, onCopyMarkdown: () => undefined, onComment: () => undefined });
    editors.push(remote);
    remote.bind(b, true);
    await nextTask();
    await nextTask();
    const other = remote.editorView!;
    expect(other.state.doc.child(0).textContent).toBe("Notes");
    expect(controls(view).map((control) => control.dataset.headingSlug)).toEqual(["notes"]);
    other.dispatch(other.state.tr.insert(0, heading("Notes")));
    await nextTask();
    await nextTask();
    expect(view.state.doc.childCount).toBe(3);
    expect(controls(view).map((control) => control.dataset.headingSlug)).toEqual(["notes", "notes-1"]);
    // The heading that was first is now the second; its control, caret and scroll target agree.
    controls(view)[1]!.querySelector("button")!.click();
    await nextTask();
    expect(copy.mock.calls.at(-1)![0]).toMatchObject({ slug: "notes-1", pos: view.state.doc.child(0).nodeSize });
    caretIn(view, 1);
    expect(editor.currentHeading?.slug).toBe("notes-1");
  });
});
