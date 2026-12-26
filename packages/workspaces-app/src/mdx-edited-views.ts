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
  shows: (next: PMNode, editor: Editor) => boolean | null;
  /** Go on as the view of `next`, at `getPos`. */
  take: (next: PMNode, getPos: NodeViewRendererProps['getPos']) => void;
  /** Where the block stands in the doc as last drawn. */
  pos: () => number | undefined;
}

/** Those views on this page, by their outermost element. */
const editingBlocks = new Map<HTMLElement, EditedView>();

/** The view that shows `next` while a person edits in it, if one does. */
export function editedViewOf(next: PMNode, editor: Editor): EditedView | undefined {
  return [...editingBlocks.values()].find((v) => v.shows(next, editor) === true);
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
 * the views it passes. So when a change replaces, adds or moves blocks around
 * the edited one, a decoration goes on it and on each block above it that
 * equals an old one from there down. No other block's view has the same
 * decoration, so none matches, and the edited view is asked before it changes.
 *
 * Blocks unchanged at the doc's start and end keep their views as it is. Typing
 * in the component leaves only its own block between those, and marks nothing.
 */
export function keepEditedViews(editor: Editor): Plugin {
  const key = new PluginKey<DecorationSet>('keepEditedViews');
  // A block keeps its mark: ProseMirror would update its view to take it off.
  const marked = new WeakSet<PMNode>();
  let drawn: PMNode | null = null;
  const mark = (was: PMNode, now: PMNode) => {
    const [a, b] = [was.children, now.children];
    const room = Math.min(a.length, b.length);
    let head = 0;
    while (head < room && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < room - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
    const old = a.slice(head, a.length - tail);
    const next = b.slice(head, b.length - tail);
    if (old.length + next.length <= 2) return;
    for (const edited of editingBlocks.values()) {
      const at = next.findIndex((n) => edited.shows(n, editor));
      const pos = at < 0 ? undefined : edited.pos();
      const from = pos === undefined ? -1 : old.findIndex((n) => n === was.nodeAt(pos));
      if (from < 0) continue;
      next.slice(0, at + 1).forEach((n, i) => {
        if (i === at || old.some((o, j) => j >= from && o.eq(n))) marked.add(n);
      });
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
