/**
 * How a comment box turns what is typed into the comment's text, and back.
 *
 * The text is stored as typed: a character is escaped only where the two
 * comment renderers, or this box reading its own draft, would take it for
 * formatting. tiptap-markdown's own writer turns every `<` into `&lt;` and
 * every `[` into `\[`, which readers and agents then saw. The escapes are the
 * ones in `core/comment-escapes.ts`, which the renderers read.
 */
import { isEscape } from '@claude-workspaces/core/comment-escapes';
import type { Mark, Node } from '@tiptap/pm/model';
import { ProseStarterKit } from './mark-input-rules.ts';

/** The part of prosemirror-markdown's writer used here. */
interface Out {
  write(text: string): void;
  text(text: string, escape: boolean): void;
  inAutolink?: boolean;
  bare?: boolean;
}

const RUN = /\*+|_+|~+/g;
/** What `typedText` looks at. A link typed as markdown is one piece, and stays
 *  a link. So is a web address: no reader takes its `_` for a mark. */
const TYPED =
  /\[[^[\]\\*~`\n]+\]\((?:https?:\/\/|\/workspaces\/)[^\s()<>\\]+\)|https?:\/\/[\w.-]+[^\s()<>[\]`\\*~]*|[\\`]|\*+|_+|~+|[[\]]/g;
const STYLES = ['bold', 'italic', 'strike'];
const isStyled = (node: Node): boolean => node.marks.some((m) => STYLES.includes(m.type.name));

/** Whether a run of `*` or `_` could open or close a mark where it stands. */
function couldMark(line: string, at: number, run: string): boolean {
  const before = line[at - 1] ?? ' ';
  const after = line[at + run.length] ?? ' ';
  if (/\s/.test(before) && /\s/.test(after)) return false;
  return run[0] !== '_' || !/^\w\w$/.test(before + after);
}

/** A link that is only its own address: stored, and read back, without marks. */
function isBareLink(mark: Mark, parent: Node, index: number): boolean {
  const { href } = mark.attrs;
  // Any other address (`../plan.md`) is only a link when written as one.
  if (parent.child(index).text !== href || !/^(?:https?:|ftp:|\/workspaces\/)/.test(href))
    return false;
  return index + 1 >= parent.childCount || !mark.isInSet(parent.child(index + 1).marks);
}

/** Whether anything but line breaks follows: the breaks that end a paragraph
 *  are not written. */
function hasWordsAfter(parent: Node, index: number): boolean {
  for (let i = index + 1; i < parent.childCount; i++) {
    if (parent.child(i).type.name !== 'hardBreak') return true;
  }
  return false;
}

/** `line` with what would start a list, a heading, a quote or a rule escaped. */
function plainStart(line: string): string {
  if (/^\s*([*_])(?:\s*\1){2,}\s*$/.test(line)) return line.replace(/[*_]/g, '\\$&');
  return line
    .replace(/^(\s*)(?=(?:[-+*]|#{1,6})(?:\s|$)|>(?! ))/, '$1\\')
    .replace(/^(\s*\d{1,9})(?=[.)](?:\s|$))/, '$1\\');
}

/** One text node's words as they are stored. */
export function typedText(node: Node, parent: Node, index: number): string {
  const text = node.text ?? '';
  let line = parent.textBetween(0, parent.content.size, undefined, '\n');
  let start = 0;
  let styled = false;
  let labelled = line.includes('](');
  parent.forEach((child, offset, i) => {
    if (i === index) start = offset;
    styled ||= isStyled(child);
    const link = child.marks.find((m) => m.type.name === 'link');
    labelled ||= link !== undefined && !isBareLink(link, parent, i);
  });
  // The writer moves a styled run's outer spaces outside its marks first.
  if (parent.child(index) !== node) [line, start] = [text, 0];
  const pairs = (c: string | undefined): boolean =>
    styled ||
    labelled ||
    [...line.matchAll(RUN)].filter((m) => m[0][0] === c && couldMark(line, m.index, m[0])).length >
      1;
  const next = index + 1 < parent.childCount ? parent.child(index + 1).type.name : '';
  const isLast = !hasWordsAfter(parent, index);

  const out = text.replace(TYPED, (run, at: number) => {
    const c = run[0];
    if (c === 'h') return run;
    if (c === '[' && run.length > 1) {
      // Only the label's `_` could be read as a mark; the address is held.
      const end = run.indexOf('](');
      const label = run.slice(0, end).replace(/_+/g, (u, i: number) => {
        return couldMark(line, start + at + i, u) ? u.replace(/_/g, '\\_') : u;
      });
      return label + run.slice(end);
    }
    if (c === '`') return '\\`';
    if (c === '[' || c === ']') return labelled ? `\\${run}` : run;
    if (c === '\\') {
      const ends = at === text.length - 1 ? isLast || next !== 'hardBreak' : text[at + 1] === '\n';
      return ends || isEscape(line, start + at) ? '\\\\' : run;
    }
    const marks =
      c === '~'
        ? run.length > 1 || styled
        : isStyled(node) || (couldMark(line, start + at, run) && pairs(c));
    return marks ? run.replace(/./g, '\\$&') : run;
  });
  const opens = node.marks.length === 0 && (start === 0 || line[start - 1] === '\n');
  return out
    .split('\n')
    .map((l, i) => (i > 0 || opens ? plainStart(l) : l))
    .join('\n');
}

export const WRITERS: Record<string, unknown> = {
  text: (out: Out, node: Node, parent: Node, index: number) =>
    out.text(out.inAutolink ? (node.text ?? '') : typedText(node, parent, index), false),
  // Two spaces, not a backslash: invisible in raw text, and a code block's own
  // `\` at a line's end is left alone.
  hardBreak: (out: Out, _node: Node, parent: Node, index: number) => {
    if (hasWordsAfter(parent, index)) out.write('  \n');
  },
  link: {
    open: (out: Out, mark: Mark, parent: Node, index: number) => {
      out.bare = isBareLink(mark, parent, index);
      out.inAutolink = out.bare && /^https?:/.test(mark.attrs.href);
      return out.bare ? '' : '[';
    },
    close: (out: Out, mark: Mark) => {
      const { bare } = out;
      out.bare = out.inAutolink = false;
      // Percent-encoded, since a comment's link ends at the first `)`.
      const href = String(mark.attrs.href).replace(
        /[\s()\\]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
      );
      return bare ? '' : `](${href})`;
    },
    mixable: true,
  },
};

/** The doc editor's StarterKit, writing a comment's text as it was typed. */
export const ComposerStarterKit = ProseStarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) => {
      const serialize = WRITERS[extension.name];
      return serialize
        ? extension.extend({ addStorage: () => ({ markdown: { serialize } }) })
        : extension;
    });
  },
});

/** What this module sets on the box's markdown-it parser, which has no types
 *  here. */
interface InlineState {
  src: string;
  pos: number;
  push(type: string, tag: string, nesting: number): { content: string };
}
export interface BoxParser {
  parse(text: string, opts?: { inline: boolean }): string;
  md: {
    set(opts: { breaks: boolean }): void;
    normalizeLink(url: string): string;
    normalizeLinkText(url: string): string;
    validateLink(url: string): boolean;
    linkify: {
      set(opts: { fuzzyLink: boolean; fuzzyEmail: boolean }): void;
      add(schema: string, off: null): void;
      matchAtStart(text: string): unknown;
    };
    block: { ruler: { disable(rules: string[]): void } };
    inline: {
      ruler: {
        disable(rules: string[]): void;
        at(name: string, rule: (state: InlineState, silent: boolean) => boolean): void;
      };
    };
  };
}

/**
 * Make the box read text the way the comment renderers do. Returns the reader
 * for pasted text, where a backslash is always a character of the text.
 */
export function readAsTyped(parser: BoxParser): (pasted: string) => string {
  const { md } = parser;
  let pasting = false;
  md.set({ breaks: true });
  // Each of these drops characters the box cannot show or the comment keeps.
  md.block.ruler.disable(['table', 'reference', 'lheading']);
  md.inline.ruler.disable(['entity', 'autolink', 'image']);
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
  md.linkify.add('//', null); // `//note.md` is a code comment
  // An address ends at an escape, or at the end of struck words.
  const matchAtStart = md.linkify.matchAtStart.bind(md.linkify);
  md.linkify.matchAtStart = (text) => matchAtStart(text.split(/\\|~~/, 1)[0] as string);
  md.normalizeLink = md.normalizeLinkText = (url) => url;
  // The address is no longer encoded first, so a scheme could hide in spaces.
  const { validateLink } = md;
  md.validateLink = (url) => !/[\s\p{Cc}]/u.test(url) && validateLink(url);
  md.inline.ruler.at('escape', (state, silent) => {
    const { src, pos } = state;
    const next = src[pos + 1];
    if (src[pos] !== '\\' || !next) return false;
    if (next === '\n' && !pasting) {
      if (!silent) state.push('hardbreak', 'br', 0);
    } else if (isEscape(src, pos)) {
      if (!silent) state.push('text_special', '', 0).content = (pasting ? '\\' : '') + next;
    } else {
      return false;
    }
    state.pos = pos + 2;
    return true;
  });
  return (pasted) => {
    pasting = true;
    try {
      return parser.parse(pasted, { inline: true });
    } finally {
      pasting = false;
    }
  };
}

/** Whether pasted text is a shell command over several lines: a line that
 *  ends in ` \`, a here-document, or a `do … done` or `then … fi`. Read as markdown it would lose its
 *  indents, and its `#` lines would be headings. */
export function isShellCommand(text: string): boolean {
  if (/^\s{0,3}(?:```|~~~)/m.test(text)) return false;
  if (/(?:^|[\s;])(?:do|then)$/m.test(text) && /^\s*(?:done|fi)\b/m.test(text)) return true;
  const end = /<<-?\s*(['"]?)(\w+)\1/.exec(text)?.[2];
  const lines = text.split('\n').slice(1);
  return /\s\\\n/.test(text) || (end !== undefined && lines.some((l) => l.trim() === end));
}
