/**
 * A tag, `{…}` expression, comment or unusual entity that was already in the
 * text, held whole and shown as a small fixed chip. It can be moved or
 * deleted like a character and never edited, and it is written back exactly
 * as it was read.
 */
import { Node } from '@tiptap/core';

export const CHIP_NODE = 'sourceChip';

/** The most of a chip's source its face shows; the rest is in its title. */
const FACE = 28;

function faceOf(raw: string): string {
  const line = raw.replace(/\s+/g, ' ').trim();
  return line.length > FACE ? `${line.slice(0, FACE - 1)}…` : line;
}

/** `known` says whether a chip's source was read from this text: only those
 *  are taken from pasted HTML, so a page cannot put code in through a paste. */
export function chipNode(known: (raw: string) => boolean) {
  return Node.create({
    name: CHIP_NODE,
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return { raw: { default: '', rendered: false } };
    },
    parseHTML() {
      return [
        {
          tag: 'span[data-cw-source]',
          getAttrs: (el: HTMLElement) => {
            const raw = el.getAttribute('data-cw-source') ?? '';
            return known(raw) ? { raw } : false;
          },
        },
      ];
    },
    renderHTML({ node }) {
      const raw = String(node.attrs.raw ?? '');
      return [
        'span',
        { class: 'cw-source-chip', 'data-cw-source': raw, title: raw, contenteditable: 'false' },
        faceOf(raw),
      ];
    },
    renderText: ({ node }) => String(node.attrs.raw ?? ''),
  });
}
