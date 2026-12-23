import type { Node } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import type { Command } from "prosemirror-state";
import { schema } from "./schema";

/**
 * Backspace in empty front matter turns it into an empty paragraph, so that front matter can be
 * removed from the keyboard like any other block.
 */
export const clearEmptyFrontMatter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== schema.nodes.front_matter || $from.parent.content.size > 0) return false;
  if (dispatch) {
    const tr = state.tr.setBlockType($from.before(), $from.after(), schema.nodes.paragraph);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, $from.pos)).scrollIntoView());
  }
  return true;
};

/** Whether the selection is inside front matter, where block styles do not apply. */
export function selectionInFrontMatter(state: { selection: { $from: { parent: Node } } }): boolean {
  return state.selection.$from.parent.type === schema.nodes.front_matter;
}
