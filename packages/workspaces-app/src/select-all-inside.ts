import type { Editor } from '@tiptap/core';

/**
 * SELECT ALL STAYS IN THE BOX. An editor drawn inside the doc's own editing
 * host (a reply box in an inline card, a component's rich text) sits under a
 * `contenteditable=false`, and WebKit's native select-all widens to the
 * HIGHEST editable ancestor, stepping over it. So iOS's Select All menu, which
 * never sends a keydown for Tiptap's Mod-a to catch, selected the whole doc
 * from inside a comment. WebKit announces it first with a cancellable
 * `selectstart` aimed at that outer host: refuse it and select this editor
 * instead. A selection starting inside the editor targets its own nodes, so a
 * drag or a long-press is untouched. Returns the unbind.
 */
export function keepSelectAllInside(editor: Editor, doc: Document): () => void {
  const onSelectStart = (ev: Event): void => {
    const dom = editor.view.dom;
    const target = ev.target;
    if (!(target instanceof Node) || target === dom || !target.contains(dom)) return;
    const anchor = doc.getSelection()?.anchorNode ?? null;
    if (!anchor || !dom.contains(anchor)) return;
    ev.preventDefault();
    editor.commands.selectAll();
  };
  doc.addEventListener('selectstart', onSelectStart, true);
  return () => doc.removeEventListener('selectstart', onSelectStart, true);
}
