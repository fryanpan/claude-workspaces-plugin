import { anchors } from '@claude-workspaces/core';
import { SPEAKER_TAG_SCHEME } from '@claude-workspaces/core';
import { type AnyExtension, Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { Table } from '@tiptap/extension-table';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableRow } from '@tiptap/extension-table-row';
import StarterKit from '@tiptap/starter-kit';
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
import { Markdown } from 'tiptap-markdown';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { BlockIdentity } from './block-identity.ts';
import { CommentDeleteGuard } from './comment-delete-guard.ts';
import { keepComposerFocusThroughEdits } from './composer-keep.ts';
import { docAssetsBase, docImageExtension } from './doc-image-src.ts';
import { docImagePaste, pickDocImages } from './doc-image-upload.ts';
import { workspaceIdFromPath } from './doc-path.ts';
import { boardEmbedFramesFor } from './doc/board-embed-frames.ts';
import { FootnoteDecorations } from './doc/footnote-decorations.ts';
import { FIRST_PAINT_CLASS } from './doc/prose-paint.ts';
import { RemoteEditsKeepScroll } from './doc/remote-edit-scroll.ts';
import {
  currentPageHref,
  followedLinkHref,
  isAppPageHref,
  isSchemelessHref,
  relativeTargetHref,
  resolveDocLink,
} from './link-open.ts';
import { ListBehavior } from './list-behavior.ts';
import { MassDeleteUndo } from './mass-delete-undo.ts';
import { MathInline } from './math-inline.ts';
import { MermaidCodeBlock } from './mermaid-code-block.ts';
import { NotesLinkAffordance, type NotesLinkAffordanceOptions } from './notes-link-affordance.ts';
import { PlanPlaceholder } from './plan-placeholder.ts';
import type { InlineThreadCard } from './review-surface.ts';
import { componentSelectionRange, domSelectionRange } from './selection-range.ts';
import { SettleWash, type SettleWashOptions } from './settle-wash.ts';
import { SuggestInput } from './suggest-input.ts';
import { CODE_BLOCK_MARKS, SuggestDelete, SuggestInsert } from './suggest-marks.ts';
import { SuggestionChips } from './suggestions/suggestion-chips.ts';
import { TaskLinkChips } from './task-link-chips.ts';
import { ThreadDecorations, type ThreadRange, setThreadDecorations } from './thread-decorations.ts';
import { YjsObserverGuard } from './yjs-observer-guard.ts';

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
    extensions: [
      StarterKit.configure({
        undoRedo: false, // Yjs Collaboration plugin owns undo/redo
        codeBlock: false, // replaced by MermaidCodeBlock below
        link: {
          openOnClick: false,
          autolink: true,
          // A speaker tag is a link whose href names a VOICE, not a
          // destination (`speaker:B`, see core/speaker-tags.ts). Tiptap
          // renders an href outside its allow-list as `href=""`, which would
          // erase the label the tag exists to carry — so the scheme is
          // declared here. Clicking one still goes nowhere: `safeLinkHref`
          // refuses it, which is the half that decides what may be opened.
          protocols: [SPEAKER_TAG_SCHEME.replace(':', '')],
          // A relative path is a link to a sibling file, and Tiptap's own
          // pattern blanks some of them (`isSchemelessHref` says which).
          isAllowedUri: (url, ctx) => ctx.defaultValidate(url) || isSchemelessHref(url),
          HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
        },
      }),
      // Block identity (`cwId` / `cwAuthor`) declared on every block type, so
      // y-prosemirror neither strips the server's attributes on the next local
      // edit nor counts them as a difference and re-creates the block. In the
      // BASE list because every prose surface binds to a doc the server also
      // writes; deleting it silently un-does the server-side identity work
      // (packages/core/src/prose-outline.ts).
      BlockIdentity,
      // A code block must admit the suggestion marks, or y-prosemirror deletes
      // any code block a proposal touches — see CODE_BLOCK_MARKS.
      MermaidCodeBlock.extend({ marks: CODE_BLOCK_MARKS }),
      // Block-level images. The server-side markdown round-trip (packages/core
      // prose.ts) emits/consumes `image` nodes for `![alt](src)` lines; without
      // this extension the schema has no `image` node and sync would drop them.
      // A relative path is fetched from the doc's own folder (doc-image-src.ts).
      docImageExtension(opts.imageDocId ? docAssetsBase(opts.imageDocId) : undefined, opts.ydoc),
      // A pasted or dropped image file is stored beside the doc first
      // (doc-image-upload.ts); there is nowhere to store it without a doc.
      ...(opts.imageDocId ? [docImagePaste(opts.imageDocId)] : []),
      // `$x_e$` — the `math` mark the server's parser writes, drawn with KaTeX
      // (math-inline.ts). In the base list for the image's reason: without
      // the mark in the schema, sync would drop it and the TeX would lose
      // its dollars on the next write-back.
      MathInline,
      Markdown.configure({
        html: false,
        tightLists: true,
        linkify: true,
        breaks: false,
        transformPastedText: true,
      }),
      // GFM tables. resizable:false keeps the column widths inferred
      // from content — no drag handles competing with the comment pill.
      Table.configure({ resizable: false, HTMLAttributes: { class: 'prose-table' } }),
      TableRow,
      TableHeader,
      TableCell,
      // Suggested-edit marks (Phase 2). Registered in the BASE schema so
      // y-prosemirror never drops an agent-written suggestion from the Yjs
      // doc — see suggest-marks.ts for why this is load-bearing.
      SuggestInsert,
      SuggestDelete,
      // The Suggesting input mode (off until setSuggesting flips it on): in
      // Suggesting, typing/deleting becomes attributed proposals instead of
      // direct edits. Registered in the base list so every prose surface
      // (plain markdown AND the redline lens) gets the same behavior.
      SuggestInput,
      // Mobile "✎ suggestion" chip decoration (commit 5) — same base-schema
      // reasoning as the marks above.
      SuggestionChips,
      Collaboration.configure({
        document: opts.ydoc,
        field: fragmentName,
      }),
      // A dispatch from a Yjs observer must not write a stale doc back over
      // the change being observed — see yjs-observer-guard.ts.
      YjsObserverGuard.configure({ ydoc: opts.ydoc }),
      // A remote edit leaves the page where it is; the reading hold keeps
      // the caret on its pixel (doc/remote-edit-scroll.ts).
      RemoteEditsKeepScroll,
      ThreadDecorations,
      // Delete after a tap on a comment and a select-all does not take the
      // whole doc (comment-delete-guard.ts).
      CommentDeleteGuard,
      // One local edit that removes most of the doc offers an Undo toast
      // (mass-delete-undo.ts).
      MassDeleteUndo,
      // Live status chips beside workspace task links — render-time only,
      // never written into the fragment. In the base list because every
      // prose surface may hold a task link (meeting notes are the driver).
      TaskLinkChips,
      // `^[a note]` in the prose, drawn as a margin note beside the line or a
      // superscript on a phone (doc/footnote-decorations.ts). Render-time
      // only — the note is the literal text and stays that way — and in the
      // base list because a footnote is prose, so any surface may hold one.
      FootnoteDecorations,
      // Accept a suggested link, or take a wrong one back off. Configured or
      // it installs no plugin at all, so it costs the redline and task-body
      // surfaces nothing.
      NotesLinkAffordance.configure(opts.notesLinks ?? {}),
      // Bullet-list ergonomics: Tab-indent for a first/sole list item and
      // auto-join of adjacent same-type lists. Deliberately NOT part of the
      // redline surface (redline-editor.ts builds its own Editor) — adjacent
      // lists are load-bearing there (they carry per-hunk anchors).
      ListBehavior,
      ...(opts.settleWash ? [SettleWash.configure(opts.settleWash)] : []),
      // "Type or say what problem you'd like to solve…" on an unwritten
      // plan doc — render-time only, self-gating on the doc's own meta, so
      // it costs nothing on every other surface.
      PlanPlaceholder.configure({ ydoc: opts.ydoc }),
      // `::sfworks{block="…"}` lines show the board app's live frame under
      // them, and `::html{src="…"}` lines a page from the doc's own folder —
      // render-time only, on a page under a board; elsewhere it installs
      // nothing (doc/board-embed-frames.ts).
      boardEmbedFramesFor(workspaceIdFromPath(location.pathname), opts.imageDocId),
      ...(opts.extraExtensions ?? []),
    ],
    onSelectionUpdate: () => opts.onSelectionChange?.(),
    onUpdate: () => opts.onUpdate?.(),
  });
  // The editor has drawn the prose over it; the paint stops following.
  painted?.classList.remove(FIRST_PAINT_CLASS);

  // Content arrives via Yjs sync from the server (which loaded it from the
  // bound .md file). The editor never seeds locally — that would race the
  // server's authoritative content.

  /**
   * A single tap or click opens the link — on a phone and under a mouse
   * alike.
   *
   * Tiptap's own opener is off (`openOnClick: false`) and this replaces it,
   * because the doc is now EDITABLE for everyone who can write it: the
   * Cmd/Ctrl-click this used to require is a gesture a touch screen does not
   * have, and a reader on a phone had no way at all to follow a link in their
   * own notes. The href is still filtered by `safeLinkHref`, so a
   * script-bearing scheme opens nothing.
   *
   * Three gestures are NOT this one:
   *
   * - Alt/Option-click, the deliberate "put the caret in here". This is the
   *   way to edit a link's own words now that a plain click leaves the page,
   *   and it is the only one: a browser sends the FIRST click of a double
   *   click with `detail === 1`, so by the time a second arrives the link has
   *   already opened. Double-click-to-select and click-to-open cannot both
   *   have the plain gesture, and the spec gives it to opening.
   * - Shift-click, which extends a selection across it.
   * - anything but the primary button, which belongs to the context menu.
   *
   * `ev.detail > 1` is still refused, and it is not that missing fourth
   * gesture: it stops the SECOND click of a double click from opening the
   * same link a second time, in a second tab.
   *
   * Bound at the DOM level so it works whether or not the view is editable.
   */
  const onLinkClick = (ev: MouseEvent) => {
    if (ev.button !== 0 || ev.detail > 1 || ev.altKey || ev.shiftKey) return;
    const target = ev.target as HTMLElement | null;
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    // A link the reader has ALREADY commented on belongs to the comment
    // first. Its words carry a highlight, and that highlight is the only way
    // into the thread from the prose — take the plain click for the link and
    // the reader can never reopen their own comment by pointing at what it is
    // about. So a highlighted link opens its thread on a plain click, and
    // opens the page on a Cmd/Ctrl-click, which is the gesture a mouse user
    // already has for "open this link, but not here". Returning leaves the
    // event to bubble to the `.thread-range` handler on the mount above.
    // Asked of the CLICK TARGET, not of the anchor: a highlight over a link
    // may render as a span inside the `<a>` or as one around it, depending on
    // where the comment's range starts and ends, and only the target is
    // inside both spellings.
    if (!ev.metaKey && !ev.ctrlKey && target?.closest?.('.thread-range')) return;
    const href = followedLinkHref(anchor.getAttribute('href'));
    if (!href) return;
    ev.preventDefault();
    ev.stopPropagation();
    const newTab = ev.metaKey || ev.ctrlKey;
    // A member of a diff review or folder browse names its siblings by path
    // (`resolveDocLink`), and they open in-app. Any other relative path names
    // a FILE only the server can match to a doc on the board: the board's
    // open route answers with its page or a not-found page, the two ends a
    // board link has.
    const inApp = opts.docLink
      ? resolveDocLink({
          href,
          reviewId: opts.docLink.workspaceId,
          relPath: opts.docLink.relPath,
          workspaceId: workspaceIdFromPath(location.pathname),
        })
      : null;
    if (inApp && opts.docLink && !newTab) return opts.docLink.navigate(inApp);
    const to = inApp ?? relativeTargetHref(href, location.pathname) ?? href;
    // An app page opens in this tab, keeping chat and voice; Cmd/Ctrl-click
    // still asks for a new one.
    if (!newTab && isAppPageHref(to, currentPageHref())) return window.location.assign(to);
    window.open(to, '_blank', 'noopener,noreferrer');
  };
  editor.view.dom.addEventListener('click', onLinkClick);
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
      editor.view.dom.removeEventListener('click', onLinkClick);
      editor.destroy();
      // A mounted-on root is left in place, empty, by ProseMirror.
      painted?.remove();
    },
  };
}
