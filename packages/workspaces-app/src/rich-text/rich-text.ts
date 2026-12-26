/**
 * The doc's markdown editor over part of a component's source text.
 *
 * Same blocks, input rules, shortcuts, list behaviour and formatting menu as
 * the doc page, from the same extension list (`prose-extensions.ts`). What
 * differs is where the words live: not in Yjs but in a range of a tag's
 * source, read through `source-blocks.ts` and written back through
 * `rewrite.ts`, which touches only what a person changed. The source belongs
 * to somebody else, so its undo, its write permission and its remote changes
 * are asked for through `RichTextSource`.
 */
import { Editor, Extension, resolveExtensions } from '@tiptap/core';
import Placeholder from '@tiptap/extension-placeholder';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, Selection, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { docIdFromPathOrNull } from '../doc-path.ts';
import { wireLinkClicks } from '../doc/link-click.ts';
import { proseExtensions } from '../prose-extensions.ts';
import { keepSelectAllInside } from '../select-all-inside.ts';
import { holdSelection, keepSelection } from './caret.ts';
import { chipNode } from './chip-node.ts';
import { type Change, arrived, changesBetween, rebase } from './diff.ts';
import { endOfChange, patchDoc, replaceDoc } from './patch-doc.ts';
import { type Surroundings, rewrite, sameBlocks } from './rewrite.ts';
import { richTextBar } from './rich-text-bar.ts';
import { type ParsedSource, SourceGrammar } from './source-blocks.ts';
import { tidy } from './tidy.ts';

/** The live span of the source being edited. Text inserted at either end is
 *  inside it. */
export interface RichTextRange {
  readonly from: number;
  readonly to: number;
  /** Its place in the source is no longer known, so there is nowhere to write. */
  readonly gone?: boolean;
  text(): string;
}

/** What the editor needs of a component's source; a `ComponentSource` is one. */
export interface RichTextSource {
  readonly canWrite: boolean;
  text(): string;
  /** Called after each change, when a range already reads the new text, with
   *  what changed in the text before it. */
  on(fn: (text: string, by: 'here' | 'elsewhere', changes: readonly Change[]) => void): () => void;
  /** `typing` says the change is one key's, to undo with those around it. */
  edit(changes: Change[], opts?: { typing?: boolean }): { ok: true } | { ok: false; error: string };
  undo(): void;
  redo(): void;
}

export interface RichTextOptions {
  placeholder?: string;
  /** The range is one item of a numbered list inside a comment: Enter adds
   *  an indented line to the item, and only `*\/` is escaped. */
  inComment?: true;
  /** Where the formatting menu goes, laid out in place; else it is fixed
   *  above the text. */
  menuIn?: HTMLElement;
}

export interface RichTextHandle {
  focus(): void;
  destroy(): void;
}

/** ProseMirror reads the last composed letters shortly after the browser
 *  says composition ended. */
const COMPOSITION_SETTLE_MS = 50;

const GONE =
  'This text was changed, moved or taken out of the doc, so what is typed here is not saved.';

/** Whether `changes` are what one key does: a character, which may be stored as
 *  an entity, put in or taken out. The key that completes an entity's name also
 *  escapes the `&` before it. */
const isTyping = (changes: Change[]): boolean => {
  const keyed = changes.filter((c) => c.to > c.from || c.insert !== 'amp;');
  return keyed.length === 1 && keyed.every((c) => c.insert.length <= 8 && c.to - c.from <= 8);
};

/** Words that turn a paragraph into another block as they are typed. */
const STARTS_BLOCK = /^(?:(?:#{1,6}|[-+*>]|\d+\.|```\S*|~~~\S*|\$\$|___|\*\*\*)\s|---|—-)$/;

/** What a further line of the comment item at `range` starts with: the
 *  indentation its lines already have, or the width of the item's marker. */
function commentIndent(source: RichTextSource, range: RichTextRange): string {
  const more = /\n([ \t]+)\S/.exec(range.text())?.[1];
  if (more) return more;
  const text = source.text();
  const line = text.slice(text.lastIndexOf('\n', range.from - 1) + 1, range.from);
  const marker = /^[ \t]*(?:\{?\/\*+[ \t]*)?(?:(?:\d+[.)]|[-*])[ \t]+)?/.exec(line)?.[0] ?? '';
  return marker.replace(/[^\t]/g, ' ');
}

function surroundings(source: RichTextSource, range: RichTextRange): Surroundings {
  const text = source.text();
  const lead =
    range.from === 0 ? '' : text.slice(text.lastIndexOf('\n', range.from - 1) + 1, range.from);
  const before = lead.trim();
  const nl = text.indexOf('\n', range.to);
  const after = text.slice(range.to, nl < 0 ? text.length : nl).trim();
  return {
    midStart: range.from > 0 && before !== '',
    midEnd: after !== '',
    tagged: before.endsWith('>') || after.startsWith('</'),
    indent: /^[ \t]*/.exec(lead)?.[0] ?? '',
    eol: /\r\n/.test(text) ? '\r\n' : '\n',
    star: lead.endsWith('*'),
  };
}

/** Put the editor for `range` of `source` in `host`. Throws, with words a
 *  person can read, when the text holds something it could not keep. */
export function createRichText(
  host: HTMLElement,
  source: RichTextSource,
  range: RichTextRange,
  opts: RichTextOptions = {},
): RichTextHandle {
  const inComment = opts.inComment === true;
  const imageDocId = docIdFromPathOrNull(location.pathname) ?? undefined;
  let grammar: SourceGrammar | null = null;
  let session: RichTextSession | null = null;

  const wrap = document.createElement('div');
  wrap.className = 'cw-rich';
  const known = (raw: string) => grammar?.chips.has(raw) ?? false;
  const extensions = proseExtensions({
    imageDocId,
    extraExtensions: [
      chipNode(known),
      ...(opts.placeholder ? [Placeholder.configure({ placeholder: opts.placeholder })] : []),
      sourceKeys(() => session, known, inComment),
    ],
  });
  const editor = new Editor({
    element: wrap,
    editable: source.canWrite,
    extensions,
    // A quote cannot be stored in a component's text (`rewrite.ts`), so `> `
    // stays the characters typed.
    enableInputRules:
      inComment ||
      resolveExtensions(extensions)
        .map((e) => e.name)
        .filter((name) => name !== 'blockquote'),
  });
  try {
    const indent = inComment ? commentIndent(source, range) : '';
    grammar = new SourceGrammar(editor.schema, inComment ? 'comment' : 'text', indent);
    session = new RichTextSession(editor, wrap, source, range, grammar);
  } catch (err) {
    editor.destroy();
    throw err;
  }
  host.appendChild(wrap);
  const live = session;
  const bar = richTextBar(editor, wrap, imageDocId, inComment, opts.menuIn);
  const unwire = [
    wireLinkClicks(editor.view.dom, undefined),
    keepSelectAllInside(editor, host.ownerDocument),
  ];
  return {
    focus: () => {
      editor.commands.focus();
    },
    destroy: () => {
      if (editor.isDestroyed) return;
      for (const off of unwire) off();
      live.stop();
      bar?.destroy();
      editor.destroy();
      wrap.remove();
    },
  };
}

/** Undo and redo belong to the source, and in a comment a line break is a
 *  new line of the item. */
function sourceKeys(
  session: () => RichTextSession | null,
  known: (raw: string) => boolean,
  inComment: boolean,
) {
  const undo = () => session()?.history('undo') ?? true;
  const redo = () => session()?.history('redo') ?? true;
  return Extension.create({
    name: 'richTextSource',
    priority: 1001,
    addKeyboardShortcuts() {
      const enter = () =>
        this.editor.commands.first(({ commands }) => [
          () => commands.newlineInCode(),
          () => commands.splitListItem('listItem'),
          () => commands.liftEmptyBlock(),
          () => commands.splitBlock(),
        ]);
      // A heading is one line, and markdown has no underline.
      const lineBreak = () => (inComment ? enter() : this.editor.isActive('heading'));
      return {
        'Mod-u': () => true,
        'Mod-U': () => true,
        'Shift-Enter': lineBreak,
        'Mod-Enter': lineBreak,
        'Mod-z': undo,
        'Shift-Mod-z': redo,
        'Mod-y': redo,
        // The same keys on a Russian layout, as Tiptap's own undo binds them.
        'Mod-я': undo,
        'Shift-Mod-я': redo,
      };
    },
    addProseMirrorPlugins() {
      return [
        new Plugin({
          appendTransaction: (trs, _old, state) => {
            if (!trs.some((t) => t.docChanged && !t.getMeta('preventUpdate'))) return null;
            return tidy(state, known);
          },
          props: {
            // A cell holds words, so what would start a block stays as typed.
            handleTextInput: (view, from, to, text) => {
              const { $from } = view.state.selection;
              if (!/^table(?:Cell|Header)$/.test($from.node(-1)?.type.name ?? '')) return false;
              const line = $from.parent.textBetween(0, $from.parentOffset, '', ' ') + text;
              if (!STARTS_BLOCK.test(line)) return false;
              view.dispatch(view.state.tr.insertText(text, from, to));
              return true;
            },
            handleDOMEvents: {
              // The browser's own Undo, from a menu or a shake.
              beforeinput: (_view, ev) => {
                const type = (ev as InputEvent).inputType;
                if (type !== 'historyUndo' && type !== 'historyRedo') return false;
                ev.preventDefault();
                return type === 'historyUndo' ? undo() : redo();
              },
              compositionend: () => {
                setTimeout(() => session()?.settle(), COMPOSITION_SETTLE_MS);
                return false;
              },
            },
          },
        }),
      ];
    },
  });
}

/** Keeps one editor and one range of source saying the same thing. */
class RichTextSession {
  /** The source as the editor now shows it. */
  private seen: ParsedSource;
  /** What was changed elsewhere since, each set in the text the one before it
   *  left, counted from the range's start. */
  private news: Change[][] = [];
  /** Where the range started when the source last changed. */
  private start: number;
  /** Inside our own `edit`, whose echo is not news. */
  private writing = false;
  /** A change arrived while letters were being composed. */
  private held = false;
  /** The range is gone, or holds something the editor cannot show. */
  private unreadable = false;
  private readonly status = document.createElement('div');
  private readonly unsubscribe: () => void;

  constructor(
    private readonly editor: Editor,
    wrap: HTMLElement,
    private readonly source: RichTextSource,
    private readonly range: RichTextRange,
    private readonly grammar: SourceGrammar,
  ) {
    this.start = range.from;
    this.seen = this.read(range.text());
    this.apply((tr) => replaceDoc(tr, this.seen.doc));
    this.status.className = 'cw-rich-status';
    this.status.setAttribute('role', 'status');
    this.status.hidden = true;
    wrap.appendChild(this.status);
    editor.on('update', () => this.push());
    editor.on('transaction', () => {
      if (this.held && !editor.view.composing) queueMicrotask(() => this.settle());
    });
    this.unsubscribe = source.on((_text, _by, changes) => {
      const { start } = this;
      this.start = range.from;
      if (this.writing) return;
      this.news.push(
        changes.map((c) => ({ from: c.from - start, to: c.to - start, insert: c.insert })),
      );
      this.pull();
    });
    if (range.gone) this.pull();
  }

  stop(): void {
    this.unsubscribe();
  }

  private read(text: string): ParsedSource {
    return this.grammar.parse(text, surroundings(this.source, this.range).indent);
  }

  /** Undo or redo in the source, then put the caret where it changed. */
  history(which: 'undo' | 'redo'): boolean {
    if (this.editor.view.composing || !this.source.canWrite) return true;
    const was = this.editor.state.doc;
    this.source[which]();
    this.pull();
    const at = endOfChange(was, this.editor.state.doc);
    if (at !== null) {
      const { state, view } = this.editor;
      const pos = Math.min(at, state.doc.content.size);
      view.dispatch(state.tr.setSelection(Selection.near(state.doc.resolve(pos), -1)));
    }
    return true;
  }

  /** Take in what arrived during a composition that has now ended. */
  settle(): void {
    if (!this.held || this.editor.isDestroyed || this.editor.view.composing) return;
    this.held = false;
    if (!this.range.gone) this.show();
    this.pull();
  }

  /** Write what a person just changed. */
  private push(): void {
    if (this.range.gone) {
      this.pull();
      return;
    }
    const next = this.grammar.blocksOf(this.editor.state.doc);
    if (sameBlocks(next, this.seen.blocks)) return;
    const around = surroundings(this.source, this.range);
    const wanted = rewrite(this.grammar, this.seen, next, around);
    if (!wanted.ok) {
      this.refuse(wanted.why);
      return;
    }
    const { parsed } = wanted;
    let changes: Change[] = changesBetween(this.seen.source, parsed.source);
    const news = arrived(this.seen.source, this.range.text(), this.news).map((theirs) => {
      const later = rebase(theirs, changes, -1);
      changes = rebase(changes, theirs);
      return later;
    });
    const out = changes.length > 0 ? this.write(changes) : { ok: true as const };
    if (!out.ok) {
      this.refuse(out.error);
      return;
    }
    this.seen = parsed;
    this.news = news;
    this.say('');
    this.pull();
  }

  /** Nothing was written: the editor goes back to what the source holds. */
  private refuse(why: string): void {
    this.say(why);
    this.show();
    this.pull();
  }

  private write(changes: Change[]): ReturnType<RichTextSource['edit']> {
    const from = this.range.from;
    this.writing = true;
    try {
      return this.source.edit(
        changes.map((c) => ({ from: c.from + from, to: c.to + from, insert: c.insert })),
        { typing: isTyping(changes) },
      );
    } finally {
      this.writing = false;
    }
  }

  /** Bring the editor to the range's text as it is now. */
  private pull(): void {
    if (this.range.gone) {
      // The words stay on show, so what was being written can be copied out.
      this.news = [];
      this.unreadable = true;
      this.editor.setEditable(false, false);
      this.say(GONE);
      return;
    }
    const now = this.range.text();
    if (now === this.seen.source) {
      this.news = [];
      this.editor.setEditable(this.source.canWrite, false);
      this.readable();
      return;
    }
    if (this.editor.view.composing) {
      this.held = true;
      return;
    }
    const { doc, selection } = this.editor.state;
    const was = this.seen;
    let hold: ReturnType<typeof holdSelection>;
    try {
      hold = holdSelection(doc, selection, was, this.grammar);
      this.seen = this.read(now);
    } catch (err) {
      this.unreadable = true;
      this.editor.setEditable(false, false);
      this.say(err instanceof Error ? err.message : String(err));
      return;
    }
    this.editor.setEditable(this.source.canWrite, false);
    this.readable();
    const news = arrived(was.source, now, this.news);
    this.news = [];
    this.show((tr) => hold(tr, this.seen, news));
  }

  private readable(): void {
    if (this.unreadable) this.say('');
    this.unreadable = false;
  }

  /** Make the editor show `seen`, changing only the blocks that differ, and
   *  `place` the selection. Without it, what goes is this person's own. */
  private show(place?: (tr: Transaction) => void): void {
    const { editor, seen, grammar } = this;
    if (editor.view.composing) {
      this.held = true;
      return;
    }
    if (sameBlocks(grammar.blocksOf(editor.state.doc), seen.blocks)) return;
    const { doc: was, selection } = editor.state;
    const caret = selection.from;
    const settle = place ?? ((tr: Transaction) => keepSelection(tr, was, selection));
    const written = (node: PMNode) => grammar.written(node);
    this.apply((tr) => {
      patchDoc(
        tr,
        seen.doc,
        (a, b) => a.type === b.type && written(a) === written(b),
        (node, pos) =>
          editor.isFocused &&
          node.isTextblock &&
          written(node) === '' &&
          caret > pos &&
          caret < pos + node.nodeSize,
      );
      settle(tr);
    });
    if (!sameBlocks(grammar.blocksOf(editor.state.doc), seen.blocks)) {
      this.apply((tr) => {
        replaceDoc(tr, seen.doc);
        settle(tr);
      });
    }
  }

  /** A change of ours to the document, which is not a person's typing: it is
   *  not written back, turned into links, or joined into longer lists. */
  private apply(change: (tr: Transaction) => void): void {
    const { state, view } = this.editor;
    const { tr } = state;
    change(tr);
    if (!tr.docChanged) return;
    tr.setMeta(ySyncPluginKey, { isChangeOrigin: true })
      .setMeta('preventAutolink', true)
      .setMeta('preventUpdate', true)
      .setMeta('addToHistory', false);
    view.dispatch(tr);
  }

  private say(text: string): void {
    this.status.textContent = text;
    this.status.hidden = text === '';
  }
}
