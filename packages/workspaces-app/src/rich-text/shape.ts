/**
 * What a block is, apart from its words: which nodes are in which, and which
 * marks its words carry. Core writes what it has no spelling for as bare
 * words, so two blocks may be written alike and still not look alike.
 */
import type { Node as PMNode } from '@tiptap/pm/model';

const LISTS = new Set(['bulletList', 'orderedList']);
const CELL = /^table(?:Cell|Header)$/;
/** Code blocks whose words are not between fences in the source. */
const NAMED_CODE = new Set(['math-display', 'mdx-flow', 'yaml-frontmatter']);

/** Two blocks of one shape and with the same words look the same. Empty lines,
 *  spaces and line breaks are left out: a source does not keep all of them. */
export function shapeOf(node: PMNode): string {
  const name = CELL.test(node.type.name) ? 'cell' : node.type.name;
  let inside = '';
  if (node.isTextblock) {
    let last = '';
    node.forEach((child) => {
      if (child.type.name === 'hardBreak' || child.text?.trim() === '') return;
      const marks = child.marks.map((m) => m.type.name).sort();
      const part = `${child.type.name}(${marks.join(' ')})`;
      if (part !== last) inside += part;
      last = part;
    });
    if (inside === '') return '';
    const language = String(node.attrs.language ?? '');
    return `${name}${NAMED_CODE.has(language) ? `:${language}` : ''}<${inside}>`;
  }
  node.forEach((child) => {
    inside += shapeOf(child);
  });
  return `${name}<${inside}>`;
}

/** False for a table cell that is merged with another, or that holds more than
 *  paragraphs and lists of one level. */
export function fitsCell(node: PMNode): boolean {
  if (!CELL.test(node.type.name)) return true;
  if ((node.attrs.colspan ?? 1) > 1 || (node.attrs.rowspan ?? 1) > 1) return false;
  let fits = true;
  node.forEach((block) => {
    if (LISTS.has(block.type.name)) {
      block.forEach((item) => {
        if (item.childCount > 1) fits = false;
      });
    } else if (block.type.name !== 'paragraph') fits = false;
  });
  return fits;
}
