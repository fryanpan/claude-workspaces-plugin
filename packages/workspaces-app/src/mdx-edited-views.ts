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
import type { NodeView } from '@tiptap/pm/view';

/** The view of a block whose component a person is editing in. */
export interface EditedView {
  view: NodeView;
  /** Whether `next` is that block (`ComponentMount.edits`). */
  shows: (next: PMNode, editor: Editor) => boolean | null;
  /** Go on as the view of `next`, at `getPos`. */
  take: (next: PMNode, getPos: NodeViewRendererProps['getPos']) => void;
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
