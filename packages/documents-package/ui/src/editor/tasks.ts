import { InputRule } from "prosemirror-inputrules";
import type { Node } from "prosemirror-model";
import { splitListItem } from "prosemirror-schema-list";
import { Plugin } from "prosemirror-state";
import type { Command, Transaction } from "prosemirror-state";
import type { EditorView, NodeView, ViewMutationRecord } from "prosemirror-view";
import { schema } from "./schema";

const listItem = schema.nodes.list_item;

/** The accessible name of a task item's checkbox. */
export const TASK_BOX_LABEL = "Done";

/**
 * A list item. A task item (`checked` true or false) shows a checkbox before its content; ticking
 * it sets `checked` through `setNodeMarkup`, so the change syncs like any other edit. The click is
 * never prevented while editable: the box's own toggle and the new node state agree.
 */
export class ListItemView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  private readonly box: HTMLInputElement | null = null;

  constructor(private node: Node, view: EditorView, getPos: () => number | undefined) {
    this.dom = document.createElement("li");
    if (node.attrs.checked === null) {
      this.contentDOM = this.dom;
      return;
    }
    this.dom.className = "task-item";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "task-box";
    box.setAttribute("aria-label", TASK_BOX_LABEL);
    box.contentEditable = "false";
    // Keep the caret where it is: a press on the box does not move the selection.
    box.addEventListener("mousedown", (event) => event.preventDefault());
    box.addEventListener("click", (event) => {
      const pos = getPos();
      if (!view.editable || pos === undefined) {
        event.preventDefault();
        return;
      }
      view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, checked: !this.node.attrs.checked }));
    });
    this.box = box;
    this.contentDOM = document.createElement("div");
    this.contentDOM.className = "task-content";
    this.dom.append(box, this.contentDOM);
    this.show(node);
  }

  update(node: Node): boolean {
    if (node.type !== this.node.type || (node.attrs.checked === null) !== (this.node.attrs.checked === null)) return false;
    this.node = node;
    this.show(node);
    return true;
  }

  /** Only the checkbox's own events are the node view's; everything else is the editor's. */
  stopEvent(event: Event): boolean {
    return this.box !== null && event.target === this.box;
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    if (this.box === null) return false;
    return mutation.target === this.box || (mutation.type === "attributes" && mutation.target === this.dom);
  }

  private show(node: Node): void {
    if (this.box === null) return;
    const done = node.attrs.checked === true;
    this.box.checked = done;
    this.dom.dataset.checked = String(done);
  }
}

/** Shows every `list_item` through {@link ListItemView}. */
export function taskItemViews(): Plugin {
  return new Plugin({
    props: {
      nodeViews: { list_item: (node, view, getPos) => new ListItemView(node, view, getPos) },
    },
  });
}

/**
 * `[ ] ` or `[x] ` typed at the start of a list item's first paragraph makes the item a task item,
 * unticked or ticked, and removes the typed marker.
 */
export const taskInputRule = new InputRule(/^\[([ xX]?)\]\s$/, (state, match, start, end) => {
  const $start = state.doc.resolve(start);
  if ($start.depth < 2 || $start.node(-1).type !== listItem || $start.index(-1) !== 0) return null;
  const item = $start.node(-1);
  return state.tr
    .delete(start, end)
    .setNodeMarkup($start.before(-1), undefined, { ...item.attrs, checked: (match[1] ?? "").toLowerCase() === "x" });
});

/**
 * Enter in a task item splits it like any list item, and the new item is an unticked task item.
 * Enter in an empty task item leaves the list as usual. Not a task item: not handled.
 */
export const splitTaskItem: Command = (state, dispatch, view) => {
  const { $from } = state.selection;
  if ($from.depth < 2) return false;
  const item = $from.node(-1);
  if (item.type !== listItem || item.attrs.checked === null) return false;
  const itemPos = $from.before(-1);
  const untick = (tr: Transaction): Transaction => {
    const $at = tr.selection.$from;
    if ($at.depth < 2) return tr;
    const created = $at.node(-1);
    const createdPos = $at.before(-1);
    // Only an item after the split one is new; a lifted paragraph's enclosing item is not.
    if (created.type === listItem && created.attrs.checked === true && createdPos > tr.mapping.map(itemPos)) {
      tr.setNodeMarkup(createdPos, undefined, { ...created.attrs, checked: false });
    }
    return tr;
  };
  return splitListItem(listItem, { checked: false })(state, dispatch && ((tr) => dispatch(untick(tr))), view);
};
