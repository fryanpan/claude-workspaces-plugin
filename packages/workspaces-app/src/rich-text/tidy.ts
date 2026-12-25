/**
 * What an editor may show that a component's source has no spelling for. It
 * is taken out as it arrives, so a paste shows only what is stored.
 */
import { MDX_FLOW_LANGUAGE } from '@claude-workspaces/core/prose';
import type { Node as PMNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { RESERVED } from './source-codec.ts';

/** Code blocks core writes without a fence, whose text would be markdown. */
const FENCELESS = new Set([MDX_FLOW_LANGUAGE, 'yaml-frontmatter']);

/** A code block's or an image's attributes as the source can hold them, or null
 *  when it holds them already. A language is one word; an image's words lose
 *  what would end them; and core stores a width as `{width=…}`, which inside a
 *  component is an expression, so only one the source `holds` is kept. */
export function storable(
  node: PMNode,
  holds: (raw: string) => boolean,
): Record<string, unknown> | null {
  const without = (v: unknown, ends: RegExp) => (typeof v === 'string' ? v.replace(ends, ' ') : v);
  let attrs: Record<string, unknown> = node.attrs;
  if (node.type.spec.code && typeof attrs.language === 'string') {
    const first = attrs.language.trim().split(/\s/)[0] ?? '';
    const named = /^[\w+#.-]+$/.test(first) && !FENCELESS.has(first);
    attrs = { ...attrs, language: named ? first : null };
  } else if (node.type.name === 'image') {
    attrs = {
      ...attrs,
      alt: without(attrs.alt, /[\]\n]/g),
      title: without(attrs.title, /["\n]/g),
      ...('width' in attrs && !holds(`{width=${attrs.width}}`) ? { width: null } : {}),
      ...('footnotes' in attrs ? { footnotes: without(attrs.footnotes, /\n/g) } : {}),
    };
  }
  return Object.keys(attrs).every((k) => attrs[k] === node.attrs[k]) ? null : attrs;
}

/** The change that takes out what the source cannot hold, or null. */
export function tidy(state: EditorState, holds: (raw: string) => boolean): Transaction | null {
  const tr = state.tr;
  const { underline } = state.schema.marks;
  state.doc.descendants((node, pos, parent) => {
    const attrs = storable(node, holds);
    if (attrs) tr.setNodeMarkup(tr.mapping.map(pos), undefined, attrs, node.marks);
    // `mdxReadOnly` refuses a step inside a component's block unless it is synced.
    if (attrs && node.attrs.language === MDX_FLOW_LANGUAGE) {
      tr.setMeta(ySyncPluginKey, { isChangeOrigin: true });
    }
    // A table's first row is its headings, and no other cell is one.
    if (node.type.name === 'table') {
      node.forEach((row, rowAt, r) =>
        row.forEach((cell, cellAt) => {
          const type = state.schema.nodes[r === 0 ? 'tableHeader' : 'tableCell'];
          if (!type || cell.type === type) return;
          tr.setNodeMarkup(tr.mapping.map(pos + rowAt + cellAt + 2), type, cell.attrs);
        }),
      );
    }
    // Core numbers a list inside an item from 1.
    if (node.type.name === 'orderedList' && parent?.type.name === 'listItem') {
      if ((node.attrs.start ?? 1) !== 1) tr.setNodeAttribute(tr.mapping.map(pos), 'start', 1);
    }
    if (node.type.name === 'hardBreak' && parent?.type.name === 'heading') {
      const at = tr.mapping.map(pos);
      tr.replaceWith(at, at + 1, state.schema.text(' '));
    }
    if (!node.isText) return;
    if (underline && node.marks.some((m) => m.type === underline)) {
      const at = tr.mapping.map(pos);
      tr.removeMark(at, at + node.nodeSize, underline);
    }
    const text = node.text ?? '';
    for (let k = 0; k < text.length; k++) {
      if (!RESERVED.test(text[k] as string)) continue;
      const at = tr.mapping.map(pos + k);
      tr.delete(at, at + 1);
    }
  });
  return tr.docChanged ? tr : null;
}
