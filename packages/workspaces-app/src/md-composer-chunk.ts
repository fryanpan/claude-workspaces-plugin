/**
 * The lazily-loaded half of the composer editor: Tiptap, configured for a box
 * somebody types a comment into. Reached ONLY through the dynamic `import()`
 * in md-composer.ts, so the board build splits it into its own chunk and the
 * board's entry stays a board. Import nothing from here statically.
 *
 * The extension list is the description editor's, minus what a composer has
 * no use for: no Collaboration (the words are private until they are posted,
 * so there is no room to join), no thread decorations or suggestion marks
 * (nobody comments on a comment being written), no tables or mermaid. What is
 * left is the part Bryan asked for — markdown, live, as you type.
 */
import { Editor } from '@tiptap/core';
import Placeholder from '@tiptap/extension-placeholder';
import { Fragment, type Node, DOMParser as PmParser, Slice } from '@tiptap/pm/model';
import { Selection } from '@tiptap/pm/state';
import { Markdown } from 'tiptap-markdown';
import {
  type BoxParser,
  ComposerStarterKit,
  isShellCommand,
  readAsTyped,
} from './composer-markdown.ts';
import type {
  ComposerEditor,
  ComposerFocusOpts,
  ComposerSelection,
  CreateComposerEditorOpts,
} from './md-composer.ts';
import { keepSelectAllInside } from './select-all-inside.ts';

export function createComposerEditor(opts: CreateComposerEditorOpts): ComposerEditor {
  let shell: Node | null = null;
  const editor: Editor = new Editor({
    element: opts.parent,
    extensions: [
      ComposerStarterKit.configure({
        // Undo/redo is ON here, unlike the document surfaces — no Yjs history
        // plugin owns it in a composer, and a box with no undo is a box that
        // loses a paragraph to one stray Cmd+A.
        heading: { levels: [1, 2, 3] },
        link: {
          openOnClick: false,
          autolink: true,
          HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
        },
      }),
      Placeholder.configure({ placeholder: opts.placeholder }),
      Markdown.configure({
        html: false,
        tightLists: true,
        linkify: true,
        breaks: true,
        transformPastedText: false, // `clipboardTextParser` below
      }),
    ],
    // Pasted text is read as markdown once, below. A second look at it for
    // marks took the stars from a command's `*.ts foo*`.
    enablePasteRules: ['link'],
    editorProps: {
      clipboardTextParser: (pasted, context, plain) => {
        const { schema } = context.doc.type;
        const text = pasted.replace(/\r\n?/g, '\n');
        // Nothing here falls through to ProseMirror's own reading.
        if (plain) return null as unknown as Slice;
        if (isShellCommand(text)) {
          shell =
            schema.nodes.codeBlock?.create(null, schema.text(text.replace(/\n+$/, ''))) ?? null;
          return new Slice(Fragment.from(shell), 0, 0);
        }
        const { body } = new DOMParser().parseFromString(
          `<body>${readPasted(text)}</body>`,
          'text/html',
        );
        return PmParser.fromSchema(schema).parseSlice(body, { preserveWhitespace: true, context });
      },
      // ProseMirror pastes a lone code block into a line of words as words.
      // One pasted into a list or a quote goes after it: inside, every line of
      // the command would be stored with the item's indent.
      handlePaste: (view, _event, slice): boolean => {
        const block = shell;
        shell = null;
        if (!block || slice.content.firstChild !== block) return false;
        const nested = view.state.selection.$from.depth > 1;
        return editor
          .chain()
          .command(({ commands }) => !nested || commands.deleteSelection() || true)
          .command(({ tr, commands }) =>
            nested
              ? commands.insertContentAt(tr.selection.$from.after(1), block.toJSON())
              : commands.insertContent(block.toJSON()),
          )
          .scrollIntoView()
          .run();
      },
    },
    onUpdate: () => opts.onUpdate(),
  });

  const { parser } = (editor.storage as unknown as { markdown: { parser: BoxParser } }).markdown;
  const readPasted = readAsTyped(parser);
  const unwireSelectAll = keepSelectAllInside(editor, opts.parent.ownerDocument);

  const clamp = (pos: number) => Math.max(0, Math.min(pos, editor.state.doc.content.size));
  // Only prose carries a typed trailing space; a code block's own is its content.
  const endsInParagraph = () => editor.state.doc.lastChild?.type.name === 'paragraph';

  return {
    getMarkdown() {
      type MarkdownStorage = { getMarkdown: () => string };
      const store = (editor.storage as unknown as { markdown?: MarkdownStorage }).markdown;
      const md =
        store?.getMarkdown() ??
        editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n');
      // A space typed last is the reader mid-sentence, and the serializer
      // trims it. Keep it: a rebuilt card seeds its new editor from this
      // value, and without the space the next word ran on ("firstand").
      const tail = endsInParagraph() ? trailingSpaces(editor.state.doc.textContent) : '';
      return tail && !md.endsWith(tail) ? md.replace(/[ ]*$/, tail) : md;
    },
    setMarkdown(md: string) {
      // `emitUpdate: false` is load-bearing rather than an optimisation. A
      // seed that emitted would push the serializer's rendering of the words
      // back into `ta.value`, so a comment handed back after a refused post
      // would come back subtly rewritten instead of verbatim.
      editor.commands.setContent(md, { emitUpdate: false });
      // The parser trims the same space `getMarkdown` kept; put it back,
      // without an update for the reason above.
      const tail = trailingSpaces(md);
      if (tail && endsInParagraph() && !editor.state.doc.textContent.endsWith(tail)) {
        const end = Selection.atEnd(editor.state.doc).from;
        editor.view.dispatch(editor.state.tr.insertText(tail, end).setMeta('preventUpdate', true));
      }
    },
    focus(sel: ComposerSelection | null, opts: ComposerFocusOpts = {}) {
      const scrollIntoView = opts.scroll !== false;
      if (sel) editor.commands.setTextSelection({ from: clamp(sel.from), to: clamp(sel.to) });
      // Tiptap's focus command schedules the caret through
      // `requestAnimationFrame` and never checks that there is one. Every
      // browser has it; a torn-down test environment does not, because vitest
      // deletes each window key from the global when a file finishes. A stray
      // focus landing in that window took a whole 310-file run down with a
      // `ReferenceError` that named nothing a person could act on. Nothing is
      // lost by declining to move a caret on a page that no longer exists.
      if (typeof requestAnimationFrame !== 'function') return;
      // The caret moves NOW, not a frame later. A rebuilt card's box mounts
      // with the hidden textarea still holding focus, and every key in the
      // frame Tiptap waits went into that textarea and was overwritten by the
      // editor's next update: a lead's suggestion landing at 1180 cut a
      // space, or a whole phrase, out of the reply being typed.
      if (!sel) editor.commands.setTextSelection(editor.state.doc.content.size);
      if (!editor.isDestroyed) editor.view.focus();
      editor.commands.focus(sel ? undefined : 'end', { scrollIntoView });
    },
    blur() {
      editor.commands.blur();
    },
    selection() {
      const { from, to } = editor.state.selection;
      return { from, to };
    },
    isFocused: () => editor.isFocused,
    // `emitUpdate: false` for the same reason `setMarkdown` passes it:
    // Tiptap's default is to announce an update, and a composer that answered
    // "the words changed" because it was disabled mid-send would push the
    // editor's rendering of them back over the textarea a caller is about to
    // hand back verbatim.
    setEditable: (on: boolean) => editor.setEditable(on, false),
    textBeforeCaret() {
      const { $from } = editor.state.selection;
      return editor.state.doc.textBetween($from.start(), $from.pos, '\n', ' ');
    },
    replaceBeforeCaret(n: number, text: string) {
      const at = editor.state.selection.from;
      editor
        .chain()
        .focus()
        .insertContentAt({ from: clamp(at - n), to: at }, text)
        .run();
    },
    caretRect() {
      try {
        const c = editor.view.coordsAtPos(editor.state.selection.from);
        return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
      } catch {
        return null;
      }
    },
    destroy: () => {
      unwireSelectAll();
      editor.destroy();
    },
  };
}

/** The run of plain spaces a string ends with: what a reader typed last. */
function trailingSpaces(text: string): string {
  return /[ ]+$/.exec(text)?.[0] ?? '';
}
