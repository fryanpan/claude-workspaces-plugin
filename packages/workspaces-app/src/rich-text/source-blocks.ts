/**
 * A range of a component's source as editor blocks, and an editor's blocks as
 * the markdown core would write for them.
 *
 * `written(node)` is that markdown with every literal character marked
 * (`source-codec.ts`), so two blocks that read alike are written alike and
 * comparing the strings says whether a block changed. It is kept per node:
 * ProseMirror reuses the nodes an edit did not touch, so only a changed block
 * is written again.
 */
import {
  getProseFragment,
  readMarkdown,
  serializeBlockToMarkdown,
} from '@claude-workspaces/core/prose';
import { Fragment, type Mark, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { CHIP_NODE } from './chip-node.ts';
import {
  Chips,
  type Masked,
  type SourceMode,
  encodeCode,
  encodeHref,
  encodeText,
  literal,
  mask,
  plain,
} from './source-codec.ts';

export interface WrittenBlock {
  written: string;
  /** A plain paragraph, which may start or end in the middle of a line. */
  paragraph: boolean;
  node: PMNode;
}

/** A block that is in the source, at `from`..`to` of it. */
export interface SourceBlock extends WrittenBlock {
  from: number;
  to: number;
  /** The same span of the masked text. */
  maskFrom: number;
  maskTo: number;
}

export interface ParsedSource {
  source: string;
  masked: Masked;
  /** The blocks that hold something, in order. */
  blocks: SourceBlock[];
  doc: PMNode;
}

/** A run of a block's words, or a node that is not text. */
interface Part {
  text: string | null;
  node: PMNode;
  marks: readonly Mark[];
  code: boolean;
}

const LISTS = new Set(['bulletList', 'orderedList']);
const isCodeMark = (m: Mark) => m.type.name === 'code' || m.type.name === 'math';

export class SourceGrammar {
  readonly chips = new Chips();
  private readonly memo = new WeakMap<PMNode, string>();

  constructor(
    private readonly schema: Schema,
    readonly mode: SourceMode,
    readonly indent: string,
  ) {}

  /** Read `source`, whose first line starts with `outside` before the range.
   *  Throws, with words a person can read, when the editor could not hold all
   *  of it. */
  parse(source: string, outside = ''): ParsedSource {
    const indent = this.mode === 'comment' ? this.indent : outside;
    const masked = mask(source, this.chips, this.mode, indent);
    const { fragment, lines, starts } = readMarkdown(masked.text);
    const words = textOf(fragment);
    const root = yXmlFragmentToProseMirrorRootNode(fragment, this.schema);
    if (root.childCount !== starts.length || wordsOf(root) !== words) {
      throw new Error('This text holds something the editor cannot show.');
    }
    const lineAt = [0];
    for (const l of lines) lineAt.push((lineAt[lineAt.length - 1] ?? 0) + l.length + 1);
    const nodes: PMNode[] = [];
    const blocks: SourceBlock[] = [];
    root.forEach((raw, _offset, k) => {
      const first = lines[starts[k] ?? 0] ?? '';
      const node = startingAt(this.unmask(raw), first);
      nodes.push(node);
      const written = this.written(node);
      if (written === '') return;
      let last = (starts[k + 1] ?? lines.length) - 1;
      while (last > (starts[k] ?? 0) && (lines[last] ?? '').trim() === '') last--;
      let maskFrom = lineAt[starts[k] ?? 0] ?? 0;
      const maskTo = (lineAt[last] ?? 0) + (lines[last] ?? '').length;
      // A list's indentation says how deep its items are; any other block's
      // is only where the author put it.
      if (!LISTS.has(node.type.name)) {
        while (/[ \t]/.test(masked.text[maskFrom] ?? '')) maskFrom++;
      }
      blocks.push({
        written,
        paragraph: node.type.name === 'paragraph',
        node,
        from: masked.at[maskFrom] ?? source.length,
        to: maskTo > 0 ? (masked.end[maskTo - 1] ?? source.length) : 0,
        maskFrom,
        maskTo,
      });
    });
    const empty = this.schema.nodes.paragraph?.create();
    if (nodes.length === 0 && empty) nodes.push(empty);
    return { source, masked, blocks, doc: this.schema.topNodeType.create(null, nodes) };
  }

  /** The blocks of an editor's document that hold something. Two lists with
   *  only an empty line between them are one, as they are in the source. */
  blocksOf(doc: PMNode): WrittenBlock[] {
    const out: WrittenBlock[] = [];
    doc.forEach((node) => {
      for (const part of this.mode === 'comment' ? linesOf(node) : [node]) {
        const last = out.at(-1);
        const joins = last?.node.type === part.type && LISTS.has(part.type.name);
        const block = joins ? last.node.copy(last.node.content.append(part.content)) : part;
        const written = this.written(block);
        if (written === '') continue;
        if (joins) out.pop();
        out.push({ written, paragraph: block.type.name === 'paragraph', node: block });
      }
    });
    return out;
  }

  written(node: PMNode): string {
    const known = this.memo.get(node);
    if (known !== undefined) return known;
    const fragment = getProseFragment(new Y.Doc());
    prosemirrorToYXmlFragment(
      this.schema.topNodeType.create(null, [this.encode(node, false)]),
      fragment,
    );
    const el = fragment.get(0);
    let out = el instanceof Y.XmlElement ? serializeBlockToMarkdown(el) : '';
    if (node.type.name === 'table') out = unpadded(out);
    if (node.type.name === 'orderedList') out = numberedFrom(out, Number(node.attrs.start ?? 1));
    // MDX reads a paragraph opening on either word as code.
    if (this.mode === 'text' && node.type.name === 'paragraph' && /^(?:im|ex)port\b/.test(out)) {
      out = literal(out[0] as string) + out.slice(1);
    }
    this.memo.set(node, out);
    return out;
  }

  private unmask(node: PMNode): PMNode {
    if (node.isText) return node;
    const kids: PMNode[] = [];
    const inCode = node.type.spec.code === true;
    node.forEach((child) => {
      if (child.isText) kids.push(...this.unmaskText(child, inCode));
      else kids.push(this.unmask(child));
    });
    const attrs = mapStrings(node.attrs, (v) => plain(v, this.chips));
    return node.type.create(attrs, Fragment.fromArray(kids), node.marks);
  }

  private unmaskText(node: PMNode, inCode: boolean): PMNode[] {
    const marks = node.marks.map((m) =>
      m.type.create(mapStrings(m.attrs, (v) => plain(v, this.chips))),
    );
    const chip = this.schema.nodes[CHIP_NODE];
    const out: PMNode[] = [];
    let run = '';
    const flush = () => {
      // A line break inside a paragraph is a space, which is how it is drawn.
      const text = inCode || marks.some(isCodeMark) ? run : run.replace(/\n/g, ' ');
      if (text) out.push(this.schema.text(text, marks));
      run = '';
    };
    for (const ch of node.text ?? '') {
      const raw = this.chips.rawOf(ch);
      if (raw === null || inCode || !chip) run += plain(ch, this.chips);
      else {
        flush();
        out.push(chip.create({ raw }, null, marks));
      }
    }
    flush();
    return out;
  }

  private encode(node: PMNode, inCell: boolean): PMNode {
    if (node.type.spec.code) {
      const text = encodeCode(node.textContent, inCell);
      return node.type.create(storable(node) ?? node.attrs, text ? this.schema.text(text) : null);
    }
    if (node.isTextblock) {
      return node.type.create(node.attrs, this.encodeInline(node, inCell));
    }
    if (node.type.name === 'image') {
      return node.type.create(this.encodeImage(storable(node) ?? node.attrs));
    }
    const cell = inCell || node.type.name === 'tableCell' || node.type.name === 'tableHeader';
    const kids: PMNode[] = [];
    node.forEach((child, _offset, k) => {
      const kid = this.encode(child, cell);
      // An empty line further down a list item has no spelling of its own.
      const blank = kid.type.name === 'paragraph' && kid.childCount === 0;
      if (node.type.name !== 'listItem' || k === 0 || !blank) kids.push(kid);
    });
    return node.type.create(node.attrs, Fragment.fromArray(kids));
  }

  /** A block's words without the spaces at either end or after a line break,
   *  which core's parser does not keep. */
  private encodeInline(node: PMNode, inCell: boolean): PMNode[] {
    const parts: Part[] = [];
    node.forEach((child) => {
      const code = child.marks.some(isCodeMark);
      const raw = child.type.name === CHIP_NODE ? String(child.attrs.raw ?? '') : null;
      const text =
        raw !== null
          ? this.chips.charFor(raw)
          : child.isText
            ? code
              ? encodeCode(child.text ?? '', inCell)
              : encodeText(child.text ?? '')
            : null;
      parts.push({ text, node: child, marks: child.marks.map((m) => this.encodeMark(m)), code });
    });
    spacesOutside(parts);
    let atStart = true;
    for (const p of parts) {
      if (p.text === null) atStart = true;
      else if (atStart && !p.code) {
        p.text = p.text.replace(/^\s+/, '');
        atStart = p.text === '';
      } else atStart = false;
    }
    // Core drops a break with nothing after it, so the spaces before one go too.
    for (let p = parts.at(-1); p && !p.code; p = parts.at(-1)) {
      p.text = p.text?.replace(/\s+$/, '') ?? null;
      if (p.text) break;
      parts.pop();
    }
    return parts.flatMap((p) =>
      p.text === null ? [p.node] : p.text === '' ? [] : [this.schema.text(p.text, p.marks)],
    );
  }

  private encodeMark(mark: Mark): Mark {
    if (mark.type.name !== 'link') return mark;
    const href = encodeHref(String(mark.attrs.href ?? ''), this.chips);
    return mark.type.create({ ...mark.attrs, href });
  }

  /** An image's line has no escapes in core, so its words are marked as code is. */
  private encodeImage(attrs: Record<string, unknown>): Record<string, unknown> {
    const words = (v: unknown) => (typeof v === 'string' ? encodeCode(v) : v);
    return {
      ...attrs,
      src: typeof attrs.src === 'string' ? encodeHref(attrs.src, this.chips) : attrs.src,
      alt: words(attrs.alt),
      title: words(attrs.title),
      ...('footnotes' in attrs ? { footnotes: words(attrs.footnotes) } : {}),
    };
  }
}

/** A code block's or an image's attributes as the source can hold them, or null
 *  when it holds them already. A language is one word; an image's words lose
 *  what would end them; and core stores a width as `{width=…}`, which inside a
 *  component is an expression, so there is none. */
export function storable(node: PMNode): Record<string, unknown> | null {
  const without = (v: unknown, ends: RegExp, put: string) =>
    typeof v === 'string' ? v.replace(ends, put) : v;
  let attrs: Record<string, unknown> = node.attrs;
  if (node.type.spec.code && typeof attrs.language === 'string') {
    const word = attrs.language.trim().split(/\s/)[0] ?? '';
    attrs = { ...attrs, language: word.replace(/[<>{}&`\ue800-\uefff]/g, '') || null };
  } else if (node.type.name === 'image') {
    attrs = {
      ...attrs,
      alt: without(attrs.alt, /[\]\n]/g, ' '),
      title: without(attrs.title, /["\n]/g, ' '),
      ...('width' in attrs ? { width: null } : {}),
      ...('footnotes' in attrs ? { footnotes: without(attrs.footnotes, /\n/g, ' ') } : {}),
    };
  }
  return Object.keys(attrs).every((k) => attrs[k] === node.attrs[k]) ? null : attrs;
}

function mapStrings(
  attrs: Record<string, unknown>,
  fn: (v: string) => string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(attrs).map(([k, v]) => [k, typeof v === 'string' ? fn(v) : v]),
  );
}

/** Every character of text in the fragment, in order. */
function textOf(node: Y.XmlFragment | Y.XmlElement): string {
  let out = '';
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const op of child.toDelta() as { insert?: unknown }[]) {
        if (typeof op.insert === 'string') out += op.insert;
      }
    } else if (child instanceof Y.XmlElement) out += textOf(child);
  }
  return out;
}

function wordsOf(doc: PMNode): string {
  let out = '';
  doc.descendants((n) => {
    out += n.text ?? '';
  });
  return out;
}

/** A comment item has no line break inside a line: each side is a line. */
function linesOf(node: PMNode): PMNode[] {
  if (node.type.name !== 'paragraph') return [node];
  const lines: PMNode[][] = [[]];
  node.forEach((child) => {
    if (child.type.name === 'hardBreak') lines.push([]);
    else lines[lines.length - 1]?.push(child);
  });
  return lines.length === 1 ? [node] : lines.map((kids) => node.type.create(node.attrs, kids));
}

/** Take the spaces at either end of bold or emphasised words out of the mark,
 *  which markdown would not close beside one: `_so _.` is not emphasis. */
function spacesOutside(parts: Part[]): void {
  const shared = (p: Part, beside: Part | undefined) =>
    p.marks.filter((m) => m.type.name === 'link' || beside?.marks.some((o) => o.eq(m)));
  for (let k = parts.length - 1; k >= 0; k--) {
    const p = parts[k] as Part;
    if (p.text === null || p.code || p.text.trim() === '') continue;
    const [lead, words, tail] = [/^ */, /^ *(.*?) *$/s, / *$/].map((re) => re.exec(p.text ?? ''));
    const out = [{ ...p, text: words?.[1] ?? p.text }];
    if (tail?.[0]) out.push({ ...p, text: tail[0], marks: shared(p, parts[k + 1]) });
    if (lead?.[0]) out.unshift({ ...p, text: lead[0], marks: shared(p, parts[k - 1]) });
    parts.splice(k, 1, ...out);
  }
}

/** A list whose first line is numbered otherwise than 1 starts there. */
function startingAt(node: PMNode, line: string): PMNode {
  const start = node.type.name === 'orderedList' ? /^\s*(\d+)/.exec(line)?.[1] : undefined;
  if (!start || start === '1') return node;
  return node.type.create({ ...node.attrs, start: Number(start) }, node.content, node.marks);
}

/** Core numbers every list from 1. */
function numberedFrom(list: string, start: number): string {
  if (start === 1) return list;
  return list.replace(/^\d+(?=\. )/gm, (n) => String(Number(n) + start - 1));
}

/** Core pads a table's columns to line up, which would touch every row when
 *  one cell grows. A cell's own `|` is marked, so these are all separators. */
function unpadded(table: string): string {
  return table
    .split('\n')
    .map((row, n) => {
      const cells = row.split('|').slice(1, -1);
      return `| ${cells.map((c) => (n === 1 ? '---' : c.trim())).join(' | ')} |`;
    })
    .join('\n');
}
