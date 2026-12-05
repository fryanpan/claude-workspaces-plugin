/**
 * The margin phase of a markdown document's boot: everything that reports on
 * comments the reader is not looking at.
 *
 * Three mounts and one jump, together because they are one loop. The balloon
 * margin draws the cards; the suggestions summary counts what is pending
 * across the doc; the comment hints say how many threads sit above and below
 * the fold — and all three have to be told again after every editor
 * transaction, which is the single `transaction` listener at the end.
 *
 * `jumpToThread` is here rather than at the call site because it is the one
 * behaviour the three share: a tap on a hint has to land on the card wherever
 * that card currently lives (a balloon in the margin, the mobile inline list,
 * the modal, or the desktop drawer), and only this module knows all four.
 */
import { suggestOps } from '@claude-workspaces/core';
import type { Node as ProseNode } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { balloonMarginVisible } from '../card-placement.ts';
import { type CommentHintsHandle, mountCommentHints } from '../comment-hints.ts';
import type { EditorHandle } from '../editor.ts';
import type { MountScope } from '../mount-scope.ts';
import { type BlockLocator, mountReadingHold } from '../reading-hold.ts';
import { type RecentNoteCardsHandle, mountRecentNoteCards } from '../recent-note-cards.ts';
import { type MarkupMarginHandle, mountMarkupMargin } from '../redline/markup-margin.ts';
import type { ReviewChrome } from '../review-chrome.ts';
import { mountSuggestionsSummary } from '../suggestions/suggestions-summary.ts';
import { threadCards } from '../thread-morph.ts';
import { type FootnoteNotesHandle, mountFootnoteNotes } from './footnote-notes.ts';
import { isRemoteSync } from './remote-edit-scroll.ts';
import { docWorkingLine, docWorkingNode } from './working-line.ts';

export interface DocMarginOptions {
  docId: string;
  ydoc: Y.Doc;
  scope: MountScope;
  editor: EditorHandle;
  /** The `#editor` element — the scroll container the hints measure against. */
  editorMount: HTMLElement;
  chrome: ReviewChrome;
  /** Passed straight to the footnote notes, whose captions may hold a
   *  relative link: the same context `createEditor` resolves the doc body's
   *  relative links against, so both land in the same place. */
  docLink?: { workspaceId: string; relPath: string; navigate: (url: string) => void };
}

export interface DocMarginHandle {
  /** Scroll a thread's balloon into view; false when it has none. */
  revealThreadBalloon: (id: string) => boolean;
  /** Re-run the balloon layout — after a seen-state change, say. */
  scheduleRelayout: () => void;
}

/**
 * Names a top-level block of the prose by its ProseMirror node, so the
 * reading hold can find the block's element after a remote update has
 * rewritten the view around it (`reading-hold.ts`, `BlockLocator`). The sync
 * plugin hands back the SAME node object for every block the update did not
 * touch, so the node is the line; a block the update rewrote is a new node,
 * is not found, and the hold rides the next line it was holding. Anything
 * that is not a top-level node of the prose (an in-flow card, a widget) is
 * not named and is held by its element.
 */
function proseBlockLocator(editor: EditorHandle): BlockLocator {
  const view = editor.editor.view;
  /** Where each top-level node of one document starts, built once per
   *  document: the hold asks after every mutation, for up to four lines. */
  let index: { doc: ProseNode; at: Map<ProseNode, number> } | null = null;
  const offsetOf = (node: ProseNode): number | undefined => {
    const doc = view.state.doc;
    if (index?.doc !== doc) {
      const at = new Map<ProseNode, number>();
      doc.forEach((child, offset) => at.set(child, offset));
      index = { doc, at };
    }
    return index.at.get(node);
  };
  return {
    mark: (el) => {
      if (el.parentElement !== view.dom) return null;
      try {
        const before = view.posAtDOM(el, 0) - 1;
        // A widget's element answers a position too: only the element of the
        // node that starts there is a block of the doc.
        if (view.nodeDOM(before) !== el) return null;
        return view.state.doc.nodeAt(before);
      } catch {
        return null;
      }
    },
    find: (mark) => {
      const offset = offsetOf(mark as ProseNode);
      if (offset === undefined) return null;
      const dom = view.nodeDOM(offset);
      return dom instanceof Element ? dom : null;
    },
  };
}

export function mountDocMargin(opts: DocMarginOptions): DocMarginHandle {
  const { docId, ydoc, scope, editor, editorMount, chrome } = opts;

  // The page holds the reader's own line still while the meeting writes into
  // the doc (`reading-hold.ts`) — the same loop as everything else here: a
  // note landing above the fold moves the text the cards are drawn against,
  // and moving the pane by the same amount is what leaves the reader where
  // they were.
  //
  // While the reader is typing — in the doc or in a comment box — the line
  // held is the one they are typing at (`working-line.ts`), and it is re-read
  // whenever THEY move it: a local edit or caret move, or focus going to
  // another box. Only a remote edit is corrected for.
  const view = editor.editor.view;
  const hold = mountReadingHold({
    scroller: editorMount,
    scope,
    locator: proseBlockLocator(editor),
    workingLine: docWorkingLine(view),
    workingNode: docWorkingNode(view),
  });
  const onLocalMove = (props: {
    transaction: Parameters<typeof isRemoteSync>[0];
  }): void => {
    const tr = props.transaction;
    if ((tr.docChanged || tr.selectionSet) && !isRemoteSync(tr)) hold.repick();
  };
  editor.editor.on('transaction', onLocalMove);
  scope.onCleanup(() => editor.editor.off('transaction', onLocalMove));
  // A frame later, not now: a remote edit can take a focused card out of the
  // flow and put it back (`composer-keep.ts`), and a re-read inside that
  // update would take the moved layout as the reading and correct nothing.
  const repickSoon = (): void => {
    requestAnimationFrame(() => {
      if (!scope.disposed) hold.repick();
    });
  };
  scope.listen(document, 'focusin', repickSoon);
  scope.listen(document, 'focusout', repickSoon);
  scope.listen(document, 'selectionchange', repickSoon);

  // The balloon margin: plain markdown docs get comment balloons only (no
  // git base, so no deletions) — reuses the same mount as the redline
  // surface, which is why comment balloons behave identically everywhere.
  // Mounted unconditionally; the `#editor.redline-layout` grid and the
  // `.markup-margin` column both collapse via CSS below 1100px, so this
  // never introduces horizontal scroll on mobile.
  // Declared first so the column can ASK for the note cards while the module
  // that ages them still needs the column's relayout to place them.
  let noteCards: RecentNoteCardsHandle | null = null;
  // Same forward declaration for the indicator: the column reserves the band
  // its strips cover, and the strips are placed against the column.
  let hints: CommentHintsHandle | null = null;
  // The footnote notes place into the same column, for the same reason the
  // provenance cards do: two layout passes over one column fight.
  let footnotes: FootnoteNotesHandle | null = null;
  const margin: MarkupMarginHandle = mountMarkupMargin({
    editorEl: editorMount,
    view: editor.editor.view,
    getDeletions: () => [],
    threads: () => chrome.collectThreads(),
    chrome,
    getSuggestions: () => suggestOps.listSuggestions(ydoc),
    docId,
    getNoteCards: () => [...(noteCards?.cards() ?? []), ...(footnotes?.cards() ?? [])],
    stripInsets: () => hints?.insets() ?? { top: 0, bottom: 0 },
    scope,
  });
  // "Notes agent added notes 30s ago" beside each block the note-taker just
  // wrote — the wide layout's half of the tint. There is no column at phone
  // width, so `balloonMarginVisible` is also the gate that keeps the cards
  // off a phone entirely.
  noteCards = mountRecentNoteCards({
    prose: editor.editor.view.dom,
    visible: balloonMarginVisible,
    onChange: () => margin.scheduleRelayout(),
    scope,
  });
  const cards = noteCards;
  scope.onCleanup(() => cards.destroy());
  // `^[a note]` beside the line it belongs to above 1100px, a tap-to-open
  // card under the line below it, and a numbered list on paper
  // (doc/footnote-notes.ts). The notes are read back off the decorations the
  // editor already drew, so nothing here re-derives where a note is.
  footnotes = mountFootnoteNotes({
    prose: editor.editor.view.dom,
    container: editorMount,
    marginVisible: balloonMarginVisible,
    onChange: () => margin.scheduleRelayout(),
    docLink: opts.docLink,
    scope,
  });
  // Doc-level "N pending suggestions" topbar badge (Accept all / Reject all
  // across every author) — per-suggestion Accept/Reject lives on the
  // balloon/chip card the margin just wired above.
  const suggestionsSummary = mountSuggestionsSummary({ docId, ydoc, scope });
  // The new-content indicator's measurement: what has been written that the
  // reader cannot see, above and below (comment-hints.ts, drawn by
  // new-indicator.ts). Jumping goes the same route a tap on the highlight
  // takes: scroll, pulse, and open the card where it lives (balloon above
  // 1100px, inline below).
  const spanFor = (id: string): HTMLElement | null =>
    editor.editor.view.dom.querySelector<HTMLElement>(
      `.thread-range[data-thread-id="${CSS.escape(id)}"]`,
    );
  const jumpToThread = (id: string): void => {
    chrome.refreshThreadDecorations(id);
    const range = chrome.resolveThreadRange(id);
    if (range) {
      editor.scrollToPos(range.from);
      editor.pulseRange(range.from, range.to);
    }
    // A jump from an off-screen hint lands the SENTENCE a third of the way
    // down, not merely inside the edge: the editor's own scrollIntoView is
    // minimal, and a sentence a few pixels above the fold stays hidden
    // behind the hint that was tapped to reach it.
    const span = spanFor(id);
    if (span) {
      const r = span.getBoundingClientRect();
      const s = editorMount.getBoundingClientRect();
      editorMount.scrollTop += r.top - s.top - s.height * 0.35;
    }
    if (chrome.openInModal(id)) return;
    if (margin.revealThreadBalloon(id)) return;
    if (chrome.isMobile() || chrome.mobile.inlineThreads().some((t) => t.id === id)) {
      chrome.mobile.showThread(id);
      return;
    }
    chrome.revealThread(id);
  };
  hints = mountCommentHints({
    scroller: editorMount,
    marginEl: margin.marginEl,
    floatParent:
      editorMount.closest<HTMLElement>('#editor-pane') ??
      editorMount.parentElement ??
      document.body,
    threads: () => chrome.collectThreads(),
    spanFor,
    cardsFor: (id) => threadCards(id),
    isNew: (t) => chrome.seen.isNew(t),
    markSeen: (t) => chrome.markSeen(t.id),
    onSeen: () => margin.scheduleRelayout(),
    onInsets: () => margin.scheduleRelayout(),
    onJump: jumpToThread,
    dockEl: () => document.querySelector<HTMLElement>('#editor-pane .plan-float'),
    marginVisible: balloonMarginVisible,
    scope,
  });
  const hintsHandle = hints;
  const footnotesHandle = footnotes;
  const onMarginTransaction = (props: { transaction: { docChanged: boolean } }): void => {
    // A CHANGED DOC RE-READS THE ANCHORS. The highlight positions the
    // decoration plugin holds are a cache: absolute positions it maps through
    // every transaction, while the Yjs relative anchors are the truth. A
    // structural edit — a tick grouping a topic, a block replaced, anything
    // arriving as a remote update — can map a range onto itself, and a
    // zero-width range draws no highlight. The card goes with it: the balloon
    // column picks the threads it draws by looking for that highlight, and
    // the in-flow card is a widget decoration built beside it. Measured at
    // 430 on the live board, every inline card left the document on a tick
    // and 276px of flow went with them, while every anchor still resolved.
    // Recomputing from the anchors is what puts them back — in the same
    // transaction, so nothing paints without them.
    if (props.transaction.docChanged) {
      chrome.refreshThreadDecorations(chrome.threadsPanel.getActive());
    }
    // A note landing, stepping down or ageing out arrives as a transaction:
    // re-read the tinted set before the column lays out against it.
    cards.tick();
    footnotesHandle.refresh();
    margin.scheduleRelayout();
    suggestionsSummary.scheduleRefresh();
    // Measured, not just drawn: one per frame. Run on every transaction it
    // forced a layout per keystroke and per remote update, and with three
    // agents editing that was most of the doc page's main thread.
    hintsHandle.scheduleRefresh();
  };
  editor.editor.on('transaction', onMarginTransaction);
  scope.onCleanup(() => editor.editor.off('transaction', onMarginTransaction));

  return {
    revealThreadBalloon: (id) => margin.revealThreadBalloon(id),
    scheduleRelayout: () => margin.scheduleRelayout(),
  };
}
