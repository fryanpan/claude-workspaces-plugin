import { anchors } from '@claude-workspaces/core';
import { type AnyExtension, Editor } from '@tiptap/core';
// IMPORTANT: these must come from @tiptap/y-tiptap, not y-prosemirror.
// Tiptap's Collaboration extension registers the sync plugin under its own
// PluginKey instance re-exported from @tiptap/y-tiptap; importing from
// y-prosemirror gets a *different* key and `getState()` always returns
// undefined — which was the real cause of "no selection" errors.
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from '@tiptap/y-tiptap';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { keepComposerFocusThroughEdits } from './composer-keep.ts';
import { pickDocImages } from './doc-image-upload.ts';
import { wireLinkClicks } from './doc/link-click.ts';
import { FIRST_PAINT_CLASS } from './doc/prose-paint.ts';
import type { NotesLinkAffordanceOptions } from './notes-link-affordance.ts';
import { proseExtensions } from './prose-extensions.ts';
import type { InlineThreadCard } from './review-surface.ts';
import { componentSelectionRange, domSelectionRange } from './selection-range.ts';
import type { SettleWashOptions } from './settle-wash.ts';
import { type ThreadRange, setThreadDecorations } from './thread-decorations.ts';

/**
 * WYSIWYG markdown editor backed by Tiptap (ProseMirror) + Yjs collaboration.
 * Storage: content lives in a Y.XmlFragment named `prose`. (The pre-Tiptap
 * `content` Y.Text migration was removed 2026-07 after a scan showed no
 * persisted doc still needed it; `content` is now the CODE/DIFF surface.)
 */

export interface EditorHandle {
  editor: Editor;
  getSelectionRel: () => { start: Uint8Array; end: Uint8Array; snippet: string } | null;
  /** Any range as the same anchor bytes — a passage pointed at by voice. */
  rangeRel: (
    from: number,
    to: number,
  ) => { start: Uint8Array; end: Uint8Array; snippet: string } | null;
  resolveRel: (startRel: Uint8Array, endRel: Uint8Array) => { from: number; to: number } | null;
  /** See `ReviewSurface.docToken`: the current ProseMirror document. */
  docToken: () => unknown;
  scrollToPos: (pos: number, opts?: { focus?: boolean }) => void;
  /** Brief highlight pulse on a text range — used when clicking a thread in the panel. */
  pulseRange: (from: number, to: number) => void;
  /** Update which thread anchors should be highlighted in the editor. */
  setThreadRanges: (ranges: ThreadRange[], activeId: string | null) => void;
  /** Place comment cards in the flow, under the block they are anchored in
   *  (the mobile inline comment surface). Empty array clears them. */
  setInlineCards: (cards: InlineThreadCard[]) => void;
  /** Keep the words a comment is being written about marked; null clears. */
  markPending: (range: { from: number; to: number } | null) => void;
  /** Adopt the caret the browser just placed at these viewport coordinates.
   *  See `ReviewSurface.placeCaretAtPoint` for why a click handler needs it. */
  placeCaretAtPoint: (clientX: number, clientY: number) => boolean;
  getText: () => string;
  setMarkdown: (md: string) => void;
  getMarkdown: () => string;
  destroy: () => void;
  /** The Aa bar's "Attach image": pick files and add them beside the doc.
   *  Absent on a surface with no doc to store them beside. */
  attachImage?: () => void;
}

export interface CreateEditorOpts {
  parent: HTMLElement;
  ydoc: Y.Doc;
  awareness: Awareness;
  fragmentName?: string;
  onSelectionChange?: () => void;
  onUpdate?: () => void;
  user?: { name: string; color: string };
  seedMarkdown?: string;
  /** Surface-specific extensions appended to the standard list (e.g. the
   *  redline surface's live-markup decorations). */
  extraExtensions?: AnyExtension[];
  /** When the doc belongs to a workspace, Cmd/Ctrl+Click on a relative link
   *  to a sibling file navigates in-SPA (via `navigate`) instead of opening
   *  a raw relative URL that 404s. Omit for standalone docs. */
  docLink?: { workspaceId: string; relPath: string; navigate: (url: string) => void };
  /** The doc whose folder a relative image path is fetched from
   *  (`docAssetsBase`). Omit and the browser resolves it against the page,
   *  which finds nothing. */
  imageDocId?: string;
  /**
   * The two taps a note's task links accept: turning the note-taker's
   * "related: …?" question into a real link, and undoing one that was wrong
   * (`notes-link-affordance.ts`). Omit and the plugin is not installed —
   * every surface that is not a workspace doc.
   */
  notesLinks?: NotesLinkAffordanceOptions;
  /** Doc surface with a meeting strip: wash freshly arrived remote notes so
   *  the eye can follow the live transcript up into the note it became
   *  (settle-wash.ts). Absent = no plugin, nothing watched. */
  settleWash?: SettleWashOptions;
  /**
   * Whether the surface accepts typing AT ALL, from its first paint. Defaults
   * to `true` — the markdown surface owns its own view/edit toggle and calls
   * `setEditable` itself.
   *
   * Passed at CONSTRUCTION rather than corrected afterwards on purpose: a
   * surface built editable and locked a moment later is editable for that
   * moment, which is the whole failure the write gate exists to prevent.
   */
  editable?: boolean;
}

/**
 * One stored anchor's absolute position, or null when it has none right now.
 *
 * `relativePositionToAbsolutePosition` walks the Yjs tree and asks the ySync
 * binding's mapping for the ProseMirror node of every sibling it steps over —
 * `mapping.get(t).nodeSize`, unguarded. The mapping is rebuilt by the sync
 * plugin's OWN observer on the prose fragment, so during a remote update that
 * touches both the threads map and the prose there is a window where a Yjs
 * element is already in the tree and not yet in the mapping: the threads
 * observer repaints the panel first, this walk reaches the new element, and
 * the read throws a TypeError on undefined.
 *
 * That throw was never one thread's problem. It escaped the whole collect
 * pass, so Yjs logged "Caught error while handling a Yjs update" and EVERY
 * thread on the doc lost its repaint for that update. An anchor the mapping
 * cannot place is exactly an anchor that does not resolve, so it answers null
 * and takes the existing orphan path; the sync plugin's own dispatch repaints
 * a moment later with the mapping complete, and the thread comes back.
 */
function absFromRel(
  ydoc: Y.Doc,
  type: Y.XmlFragment,
  rel: Y.RelativePosition,
  mapping: Parameters<typeof relativePositionToAbsolutePosition>[3],
): number | null {
  try {
    return relativePositionToAbsolutePosition(ydoc, type, rel, mapping);
  } catch {
    return null;
  }
}

export function createEditor(opts: CreateEditorOpts): EditorHandle {
  // y-prosemirror awareness CURSORS are still a follow-up (once the Tiptap 3
  // cursor extension lands upstream); `awareness` and `user` are accepted now
  // so callers don't churn when that wiring lands — nothing reads them yet.

  const fragmentName = opts.fragmentName ?? 'prose';

  // The doc page's first paint (doc/prose-paint.ts), when there is one: the
  // editor mounts ON it, so the scroll position and the root element survive.
  const painted = opts.parent.querySelector<HTMLElement>(`:scope > .${FIRST_PAINT_CLASS}`);
  const editor = new Editor({
    element: painted ? { mount: painted } : opts.parent,
    editable: opts.editable ?? true,
    extensions: proseExtensions({
      imageDocId: opts.imageDocId,
      synced: {
        ydoc: opts.ydoc,
        fragmentName,
        notesLinks: opts.notesLinks,
        settleWash: opts.settleWash,
      },
      extraExtensions: opts.extraExtensions,
    }),
    onSelectionUpdate: () => opts.onSelectionChange?.(),
    onUpdate: () => opts.onUpdate?.(),
  });
  // The editor has drawn the prose over it; the paint stops following.
  painted?.classList.remove(FIRST_PAINT_CLASS);

  // Content arrives via Yjs sync from the server (which loaded it from the
  // bound .md file). The editor never seeds locally — that would race the
  // server's authoritative content.

  const unwireLinkClicks = wireLinkClicks(editor.view.dom, opts.docLink);
  keepComposerFocusThroughEdits(editor);

  function syncState() {
    return ySyncPluginKey.getState(editor.state);
  }

  function toRel(from: number, to: number, quote?: string) {
    const sync = syncState();
    if (!sync?.binding) return null;
    const { mapping, type } = sync.binding;
    const startRel = absolutePositionToRelativePosition(from, type, mapping);
    const endRel = absolutePositionToRelativePosition(to, type, mapping);
    const snippet = quote ?? editor.state.doc.textBetween(from, to, ' ').slice(0, 80);
    return {
      start: Y.encodeRelativePosition(startRel),
      end: Y.encodeRelativePosition(endRel),
      snippet,
    };
  }

  return {
    editor,
    rangeRel: toRel,
    getSelectionRel() {
      if (!syncState()?.binding) return null;
      // Words a live component drew have no doc position: they anchor to
      // the tag's source, quoting what was selected (selection-range.ts).
      const drawn = componentSelectionRange(editor.view, window.getSelection());
      if (drawn) return toRel(drawn.from, drawn.to, drawn.snippet);
      // ProseMirror's own selection is authoritative in edit mode; in view
      // mode it reads empty, so the raw DOM selection is mapped instead.
      const { from, to, empty } = editor.state.selection;
      if (!empty) return toRel(from, to);
      const dom = domSelectionRange(editor.view, window.getSelection());
      return dom ? toRel(dom.from, dom.to) : null;
    },
    docToken: () => editor.state.doc,
    resolveRel(startRel, endRel) {
      const sync = syncState();
      if (!sync?.binding) return null;
      const { mapping, type } = sync.binding;
      // Undecodable bytes (a hand-written anchor persisted before the routes
      // validated them) answer null, the same as a position that no longer
      // resolves. Throwing here would break every decoration on the doc, not
      // just this one thread's.
      const startDecoded = anchors.decodeRelativePositionSafe(startRel);
      const endDecoded = anchors.decodeRelativePositionSafe(endRel);
      if (!startDecoded || !endDecoded) return null;
      const startAbs = absFromRel(opts.ydoc, type, startDecoded, mapping);
      const endAbs = absFromRel(opts.ydoc, type, endDecoded, mapping);
      if (startAbs == null || endAbs == null) return null;
      const from = Math.min(startAbs, endAbs);
      const to = Math.max(startAbs, endAbs);
      if (from === to) return null;
      return { from, to };
    },
    scrollToPos(pos, scrollOpts) {
      const clamped = Math.max(0, Math.min(pos, editor.state.doc.content.size));
      editor.commands.setTextSelection(clamped);
      editor.commands.scrollIntoView();
      if (scrollOpts?.focus !== false) editor.commands.focus();
    },
    placeCaretAtPoint(clientX, clientY) {
      // Nothing to place when there is no caret to begin with: a visitor who
      // cannot write reads the doc with `editable` false, and moving a
      // selection there would only steal the page's focus.
      if (!editor.isEditable) return false;
      const at = editor.view.posAtCoords({ left: clientX, top: clientY });
      if (!at) return false;
      // setTextSelection only — NOT focus() or scrollIntoView(). The click
      // that brought us here has already focused the editor and the text is
      // already on screen; either call would scroll the doc out from under
      // the reader's finger.
      editor.commands.setTextSelection(at.pos);
      return true;
    },
    pulseRange(from, to) {
      // Pulse the range by emitting a pulseId meta; the extension adds a
      // transient .pulse class. We pass a synthetic id (from-to) so repeated
      // clicks on the same thread retrigger the animation.
      const pulseId = `pulse-${from}-${to}-${Date.now()}`;
      setThreadDecorations(editor.view, { pulseId });
      setTimeout(() => setThreadDecorations(editor.view, { pulseId: null }), 1200);
    },
    setThreadRanges(ranges, activeId) {
      setThreadDecorations(editor.view, { ranges, activeId });
    },
    markPending(range) {
      setThreadDecorations(editor.view, { pending: range });
    },
    setInlineCards(cards) {
      setThreadDecorations(editor.view, {
        inlineCards: cards.map((c) => ({ id: c.id, el: c.el })),
      });
    },
    getText() {
      return editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n');
    },
    setMarkdown(md) {
      editor.commands.setContent(md, { emitUpdate: true });
    },
    getMarkdown() {
      type MarkdownStorage = { getMarkdown: () => string };
      const store = (editor.storage as unknown as { markdown?: MarkdownStorage }).markdown;
      return store?.getMarkdown() ?? this.getText();
    },
    ...(opts.imageDocId
      ? { attachImage: () => pickDocImages(editor, opts.imageDocId as string) }
      : {}),
    destroy() {
      unwireLinkClicks();
      editor.destroy();
      // A mounted-on root is left in place, empty, by ProseMirror.
      painted?.remove();
    },
  };
}
