/**
 * The `mdx-flow` views on this page whose component a person is editing in.
 *
 * A change to the doc's file replaces blocks, and ProseMirror matches views to
 * the new ones by kind and order. It can then offer an edited component's view
 * to another tag, or make a second view for its own. The node view asks here
 * (`mdx-flow-block.ts`), so that the tag keeps the view it had: moved or made
 * again, it would lose the focus and caret of what is open in it.
 */
import type { Editor, NodeViewRendererProps } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type NodeView } from '@tiptap/pm/view';

/** The view of a block whose component a person is editing in. */
export interface EditedView {
  view: NodeView;
  /** Whether `next` is that block (`ComponentMount.edits`). */
  shows: (next: PMNode, editor: Editor) => boolean;
  /** Go on as the view of `next`, at `getPos`. */
  take: (next: PMNode, getPos: NodeViewRendererProps['getPos']) => void;
  /** Where the block stands in the doc as last drawn. */
  pos: () => number | undefined;
}

/** Those views on this page, by their outermost element. */
const editingBlocks = new Map<HTMLElement, EditedView>();

/** The view that shows `next` while a person edits in it, if one does. */
export function editedViewOf(next: PMNode, editor: Editor): EditedView | undefined {
  return [...editingBlocks.values()].find((v) => v.shows(next, editor));
}

/** Say on `body` whether any component is being edited: the corner buttons
 *  step aside for it on a narrow page (doc.css). A class, since a `:has()` on
 *  `body` is checked again on every key typed. */
export function markEditing(block: HTMLElement, on: EditedView | null): void {
  if (on) editingBlocks.set(block, on);
  else editingBlocks.delete(block);
  document.body.classList.toggle('component-editing', editingBlocks.size > 0);
}

/**
 * Keeps ProseMirror from giving an edited view away unasked. For a block it
 * draws, it takes the view of an equal block up to five places on, and destroys
 * the views it passes. So a decoration goes on each block that could take the
 * edited one's view or pass it: a changed or moved one above it that equals an
 * old one from there down, one below that equals it as it was, and the edited
 * one itself when it equals any other. No other block's view has the same
 * decoration, so none matches, and the edited view is asked before it changes.
 *
 * Blocks above the first change take their own views. Typing in the component
 * changes nothing above it, so it marks nothing there.
 */
export function keepEditedViews(editor: Editor): Plugin {
  const key = new PluginKey<DecorationSet>('keepEditedViews');
  // A block keeps its mark: ProseMirror would update its view to take it off.
  const marked = new WeakSet<PMNode>();
  let drawn: PMNode | null = null;
  const mark = (was: PMNode, now: PMNode) => {
    const [old, next] = [was.children, now.children];
    let head = 0;
    while (head < old.length && old[head] === next[head]) head++;
    for (const edited of editingBlocks.values()) {
      const at = next.findIndex((n, i) => i >= head && edited.shows(n, editor));
      const pos = at < 0 ? undefined : edited.pos();
      const from = pos === undefined ? -1 : old.findIndex((n) => n === was.nodeAt(pos));
      const own = old[from];
      if (!own) continue;
      for (let i = head; i <= at; i++) {
        const n = next[i];
        if (n && old.some((o, k) => (i === at ? k !== from : k >= from) && o.eq(n))) marked.add(n);
        // A block of another kind takes a view over for the same words.
        if (n && i < at && own.content.eq(n.content)) marked.add(n);
      }
      // The view can go to a new block while its old place is still in the list.
      for (const n of next.slice(at + 1)) if (n !== own && own.eq(n)) marked.add(n);
    }
  };
  return new Plugin({
    key,
    view: (view) => {
      drawn = view.state.doc;
      return { update: (v) => void (drawn = v.state.doc) };
    },
    state: {
      init: () => DecorationSet.empty,
      apply(tr, marks) {
        if (!tr.docChanged) return marks;
        if (drawn && editingBlocks.size > 0) mark(drawn, tr.doc);
        const found: Decoration[] = [];
        tr.doc.forEach((block, pos) => {
          if (marked.has(block))
            found.push(Decoration.node(pos, pos + block.nodeSize, {}, { block }));
        });
        return DecorationSet.create(tr.doc, found);
      },
    },
    props: { decorations: (state) => key.getState(state) },
  });
}
