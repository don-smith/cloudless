import { INLINE_COPY_HOST_CLASS, createInlineCopyLink } from "@teamarness/package-ui-sdk";
import type { CopySuccessIndicator, InlineCopyResult } from "@teamarness/package-ui-sdk";
import type { Node } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import type { EditorState } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { headingLinks } from "./heading-links";
import type { HeadingLink } from "./heading-links";

/** The class of the widget that holds one heading's copy-link control. */
export const HEADING_COPY_CLASS = "heading-copy";

export type HeadingCopyOptions = Readonly<{
  /** Asks for the heading's link to be copied, such as `context.links.copyLink`. Absent: no controls. */
  copy?: (heading: HeadingLink) => InlineCopyResult | Promise<InlineCopyResult>;
  /** The editor's shared success indicator. */
  indicator: CopySuccessIndicator;
}>;

type HeadingCopyState = Readonly<{ links: readonly HeadingLink[]; decorations: DecorationSet }>;

const key = new PluginKey<HeadingCopyState>("heading-copy");

/**
 * The document's heading links, from the same pass that builds the copy controls, so a control,
 * `currentHeading` and `scrollToLocation` always agree on every slug. Without the plugin (a plain
 * editor) the links are computed here.
 */
export function headingLinksOf(state: EditorState): readonly HeadingLink[] {
  return key.getState(state)?.links ?? headingLinks(state.doc);
}

/**
 * A copy-link control at the end of every heading. It is a widget decoration, so it is never part
 * of the document: the Loro body, the Markdown export, the edit guard and undo never see it. The
 * widget is `contenteditable=false` and stops its own events, so a press neither moves the caret
 * nor edits the body, in editable and read-only mode alike.
 */
export function headingCopyPlugin(options: HeadingCopyOptions): Plugin<HeadingCopyState> {
  const build = (doc: Node): HeadingCopyState => {
    const links = headingLinks(doc);
    const copy = options.copy;
    if (copy === undefined) return { links, decorations: DecorationSet.empty };
    const decorations: Decoration[] = [];
    for (const heading of links) {
      const node = doc.nodeAt(heading.pos);
      if (node === null) continue;
      const end = heading.pos + node.nodeSize;
      decorations.push(
        // The heading reveals its control on hover and focus.
        Decoration.node(heading.pos, end, { class: INLINE_COPY_HOST_CLASS }),
        Decoration.widget(end - 1, (view) => {
          const holder = view.dom.ownerDocument.createElement("span");
          holder.className = HEADING_COPY_CLASS;
          holder.contentEditable = "false";
          holder.dataset.headingSlug = heading.slug;
          const button = createInlineCopyLink({
            label: `Copy link to heading ${heading.text.replace(/[\s\p{Cc}]+/gu, " ").trim() || heading.slug}`,
            title: "Copy link to this heading",
            indicator: options.indicator,
            key: heading.slug,
            copy: () => copy(heading),
            // A re-render may have replaced the control before the copy answered.
            current: () => [...view.dom.querySelectorAll<HTMLElement>(`.${HEADING_COPY_CLASS}`)]
              .find((element) => element.dataset.headingSlug === heading.slug)?.querySelector("button") ?? null,
          });
          // Keep the caret and the editor's focus where they are.
          button.addEventListener("mousedown", (event) => event.preventDefault());
          holder.append(button);
          return holder;
        }, {
          side: 1,
          ignoreSelection: true,
          stopEvent: () => true,
          // The same slug and text keep the same control; any change rebuilds it.
          key: `heading-copy:${heading.slug}:${heading.text}`,
        }),
      );
    }
    return { links, decorations: DecorationSet.create(doc, decorations) };
  };
  return new Plugin<HeadingCopyState>({
    key,
    state: {
      init: (_config, state) => build(state.doc),
      apply: (tr, previous, _old, state) => (tr.docChanged ? build(state.doc) : previous),
    },
    props: {
      decorations: (state) => key.getState(state)?.decorations ?? DecorationSet.empty,
    },
  });
}
