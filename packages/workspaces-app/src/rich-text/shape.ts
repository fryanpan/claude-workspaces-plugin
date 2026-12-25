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

/** What the words of `blocks` are, one after another. */
function wordsOf(blocks: readonly PMNode[]): string {
  let inside = '';
  let last = '';
  for (const block of blocks) {
    block.forEach((child) => {
      if (child.type.name === 'hardBreak' || child.text?.trim() === '') return;
      const marks = child.marks.map((m) => m.type.name).sort();
      const part = `${child.type.name}(${marks.join(' ')})`;
      if (part !== last) inside += part;
      last = part;
    });
  }
  return inside;
}

/** Two blocks of one shape and with the same words look the same. Empty lines,
 *  spaces and line breaks are left out: a source does not keep all of them, and
 *  in a table's cell two line breaks and a new paragraph are written alike. */
export function shapeOf(node: PMNode): string {
  const name = CELL.test(node.type.name) ? 'cell' : node.type.name;
  if (node.isTextblock) {
    const inside = wordsOf([node]);
    if (inside === '') return '';
    const language = String(node.attrs.language ?? '');
    return `${name}${NAMED_CODE.has(language) ? `:${language}` : ''}<${inside}>`;
  }
  let inside = '';
  let run: PMNode[] = [];
  const endRun = () => {
    const words = wordsOf(run);
    if (words) inside += `paragraph<${words}>`;
    run = [];
  };
  node.forEach((child) => {
    if (name === 'cell' && child.type.name === 'paragraph') run.push(child);
    else {
      endRun();
      inside += shapeOf(child);
    }
  });
  endRun();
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
