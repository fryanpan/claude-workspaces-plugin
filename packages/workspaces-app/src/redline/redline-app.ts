import { type FeedbackClient, connect, suggestOps } from '@claude-workspaces/core';
import { contentArrived, mountCode } from '../code/code-app.ts';
import { isEditableRedlineMember } from '../code/editable-policy.ts';
import { renderDiffNav, wireDiffNavRefresh } from '../diff-nav.ts';
import { docSocketUrl } from '../doc-path.ts';
import type { ChromeSelection } from '../doc/anchor-body.ts';
import { el } from '../doc/chrome-dom.ts';
import { wireThreadRangeClicks } from '../doc/chrome-panels.ts';
import { mountFileConflictNotice } from '../doc/file-conflict-notice.ts';
import { openThreadId } from '../doc/open-thread.ts';
import type { MountContext } from '../mount-context.ts';
import type { MountScope } from '../mount-scope.ts';
import { wireFlatDocSpot } from '../presence/flat-doc-spot.ts';
import { startReadingTracker } from '../reading-tracker.ts';
import { mountReviewChrome } from '../review-chrome.ts';
import type { ReviewSurface } from '../review-surface.ts';
import { navigateTo, remountCurrent } from '../router.ts';
import { lockDocToReading } from '../signin/write-gate.ts';
import { mountSuggestionsSummary } from '../suggestions/suggestions-summary.ts';
import { getMarkdownMount } from '../surface-registry.ts';
import { createLiveRedlineEditor } from './live-redline-editor.ts';
import { type MarkupMarginHandle, mountMarkupMargin } from './markup-margin.ts';
import { createRedlineEditor } from './redline-editor.ts';
import {
  type OpenedCompanion,
  type RedlineRequests,
  type RedlineViewMode,
  readViewMode,
  requestCompanion,
  startRedlineRequests,
  writeViewMode,
} from './redline-requests.ts';

/**
 * Mount the Word-style redline surface for a markdown file in a diff review.
 *
 * Sibling of `code/code-app.ts`: same diff-nav, base-text fetch, reading
 * tracker, chrome mount and comment pill. What differs is the surface and a
 * third view mode. For LIVE working-tree diffs the surface is the EDITABLE
 * collaborative editor over the companion doc (the same doc the File view and
 * the agent tools use) with ins/del markup rendered as live decorations;
 * pinned reviews and deleted members keep the read-only derived redline.
 *
 * Every listener is bound to `ctx.scope` so navigating to another file tears
 * this mount down cleanly; the router owns the client (closed on dispose).
 */

export { readViewMode, type RedlineViewMode } from './redline-requests.ts';

/**
 * Wire the view toggle for a markdown diff doc.
 *
 * Switching between the redline (Tiptap) and the source diff (CodeMirror)
 * swaps the whole surface. Now that ReviewChrome tears down cleanly, the swap
 * happens in place: the mode change persists to localStorage and the router
 * re-mounts the current doc (no reload, no lost history entry) — the fresh
 * mount reads the new mode and picks redline vs. code.
 */
function wireToggle(
  docId: string,
  current: RedlineViewMode,
  scope: MountScope,
  ownAll = false,
): void {
  const toggle = document.getElementById('view-toggle');
  const btnRedline = document.getElementById('view-redline') as HTMLButtonElement | null;
  const btnDiff = document.getElementById('view-diff') as HTMLButtonElement | null;
  const btnFile = document.getElementById('view-file') as HTMLButtonElement | null;
  if (!toggle || !btnRedline || !btnDiff || !btnFile) return;

  toggle.classList.remove('hidden');
  btnRedline.classList.remove('hidden'); // markdown-only; hidden by default

  const paint = (btn: HTMLButtonElement, active: boolean) => {
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  };
  paint(btnRedline, current === 'redline');
  paint(btnDiff, current === 'diff');
  paint(btnFile, current === 'file');

  const go = (mode: RedlineViewMode) => {
    if (mode === current) return;
    writeViewMode(docId, mode);
    remountCurrent();
  };
  // In redline mode (and the markdown-editor File view, ownAll), code-app
  // isn't running, so this file owns all three buttons. In diff/file mode
  // on the CODE surface, code-app already wired Diff/File to an in-place
  // CodeMirror swap (no reload) — only Redline needs a handler there.
  scope.listen(btnRedline, 'click', () => go('redline'));
  if (current === 'redline' || ownAll) {
    scope.listen(btnDiff, 'click', () => go('diff'));
    scope.listen(btnFile, 'click', () => go('file'));
  }
}

/**
 * `requests` are the base text and the companion open, which `app.ts` sends
 * before this chunk has loaded (`redline-requests.ts`); a caller that did
 * not gets them sent here.
 */
export async function mountRedline(
  ctx: MountContext,
  requests: RedlineRequests = startRedlineRequests(ctx),
): Promise<void> {
  const { docId, client, user, scope } = ctx;
  const mode = readViewMode(docId);

  // The base text this file is compared against, awaited before mounting so
  // the surface boots straight into the redline.
  // The companion's socket may already be open (`redline-requests.ts`). A
  // branch below that never shows the companion closes it; this is the
  // backstop for one that is still connecting when the reader leaves.
  const releaseSocket = (): void => void requests.socket?.then((c) => c?.close());
  scope.onCleanup(releaseSocket);
  const diffInfo = await requests.diff;
  if (scope.disposed) return; // navigated away during the fetch

  // No base text (repo worktree pruned) means there is no redline to compute;
  // and the reviewer may simply prefer the source diff. Either way that is
  // exactly what the code surface already does well.
  if (diffInfo?.baseText == null || mode !== 'redline') {
    // File mode on a LIVE working-tree .md member = the full markdown
    // editor over the companion doc (edits land in the working tree; the
    // redline/diff re-render as they flush). Falls back to the raw-source
    // code view when the companion can't be opened (pinned, no workspace,
    // server error).
    if (mode === 'file' && ctx.workspaceId && !ctx.diffTarget) {
      const mounted = await mountEditableFileView(ctx, requests.companion, requests.socket);
      if (scope.disposed) return;
      if (mounted) {
        if (diffInfo?.baseText != null) wireToggle(docId, 'file', scope, true);
        return;
      }
    }
    // Pass the persisted choice through: mountCode defaults diff docs to
    // unified-diff mode, so a restored 'file' selection would otherwise paint
    // the File button active over a diff surface.
    releaseSocket();
    await mountCode(ctx, mode === 'file' ? 'file' : 'diff');
    // A navigation that superseded us during mountCode's in-flight fetch already
    // disposed this scope and hid the toggle; wireToggle would re-show it,
    // stranding the Redline/Diff/File bar over the next document (finding #2).
    if (scope.disposed) return;
    if (diffInfo?.baseText != null) wireToggle(docId, mode, scope);
    return;
  }
  const baseText = diffInfo.baseText;

  if (ctx.workspaceId) {
    const workspaceId = ctx.workspaceId;
    void (async () => {
      const isDiffNav = await renderDiffNav(docId, workspaceId, false, scope);
      if (scope.disposed) return;
      if (isDiffNav) scope.onCleanup(wireDiffNavRefresh(docId, workspaceId, scope));
    })();
  }

  document.body.classList.add('diff-mode', 'redline-mode');

  const editorMount = el<HTMLElement>('editor');
  const commentPill = el<HTMLButtonElement>('comment-pill');

  let selection: ChromeSelection | null = null;

  // The editable companion editor is the default redline surface for a live
  // working-tree diff. When policy says read-only (pinned target, deleted
  // member) — or the companion can't be opened — fall back to the derived
  // read-only redline over the member doc's `content`.
  const companion = isEditableRedlineMember({
    diffTarget: ctx.diffTarget,
    workspaceId: ctx.workspaceId,
    diffStatus: diffInfo.status,
  })
    ? await openCompanionDoc(ctx, requests.companion, requests.socket)
    : null;
  if (!companion) releaseSocket();
  if (scope.disposed) return;

  // Both surfaces fire onSelectionChange synchronously during construction —
  // before `surface` is bound — so guard the callback until construction
  // returns (otherwise it hits `surface` in the TDZ).
  let surfaceReady = false;
  const onSelectionChange = (): void => {
    if (!surfaceReady) return;
    const sel = surface.getSelectionRel();
    if (sel) {
      selection = sel;
      positionPill();
    } else {
      hidePill();
    }
  };

  const isAdded = diffInfo.status === 'added';
  const liveSurface = companion
    ? createLiveRedlineEditor({
        parent: editorMount,
        ydoc: companion.client.ydoc,
        awareness: companion.client.awareness,
        baseText,
        isAdded,
        onSelectionChange,
        // Read-only from its first paint for a browser the server refuses —
        // not locked a round trip later, which is a round trip of live
        // editor.
        //
        // This line was dead when it was written, and the comment beside it
        // was wrong. The companion open (`openCompanionDoc`) was itself
        // caught by the server's write gate, so for a signed-out reader
        // `companion` came back null, this editor was never constructed, and
        // the surface fell back to the derived redline over the MEMBER doc —
        // where the chrome reads a different set of comment threads. It only
        // LOOKED locked, by accident of the fallback. The route is exempt now
        // (server/middleware/write-gate.ts: opening a doc you may read is a
        // read), so the companion opens for everybody, the threads are the
        // same ones everybody else is reading, and THIS is what locks it.
        editable: ctx.canWrite,
        imageDocId: companion.docId,
        docLink: ctx.workspaceId
          ? { workspaceId: ctx.workspaceId, relPath: ctx.relPath, navigate: navigateTo }
          : undefined,
      })
    : null;
  const surface: ReviewSurface & { getSelectionRel: () => ChromeSelection | null } =
    liveSurface ??
    createRedlineEditor({
      parent: editorMount,
      ydoc: client.ydoc,
      baseText,
      isAdded,
      onSelectionChange,
    });
  surfaceReady = true;
  scope.onCleanup(() => surface.destroy());
  // The text and its markup arrive after this mount returns: the companion
  // syncs, then the markup debounce runs the comparison.
  if (liveSurface && companion) {
    ctx.contentDrawn = contentArrived(companion.client).then(() => liveSurface.nextMarkup());
  }

  // The chrome has to agree with the surface. Signed out this said
  // "Editing: notes.md" and "All changes saved" over an editor that would
  // take nothing, and the shell's edit toggle stayed lit — a no-op, because
  // only the markdown mount wires it, but a lit control is a promise.
  if (!ctx.canWrite) lockDocToReading({});

  // Threads live where the surface anchors them: the companion doc's prose
  // fragment on the editable surface (interoperable with the agent's
  // create_thread on markdown docs), the member doc's `content` on the
  // read-only one.
  const chromeDocId = companion ? companion.docId : docId;
  const chromeYdoc = companion ? companion.client.ydoc : client.ydoc;
  const chrome = mountReviewChrome({
    docId: chromeDocId,
    user,
    ydoc: chromeYdoc,
    surface,
    // Must be the client whose ydoc the chrome is reading — the companion's
    // when there is one, or the drawer would go on saying "Loading" against a
    // doc that has already arrived (and vice versa).
    whenSynced: (cb) => (companion ? companion.client : client).onReady(cb),
    scope,
    canWrite: ctx.canWrite,
    labelHint: ctx.sourceUrl || ctx.relPath || undefined,
    selectHint: 'Select some text first to leave a comment.',
    reanchorHint: 'Select new text first, then click Re-anchor.',
    // The cached selection covers iOS blurring the surface between the pill
    // appearing and being tapped.
    getSelection: () => surface.getSelectionRel() ?? selection,
    hidePill,
    // The margin below mounts only on the editable surface — the read-only
    // fallback keeps inline <del> and needs the drawer as its thread surface.
    hasBalloonMargin: Boolean(liveSurface),
  });

  // The balloon margin renders deletions extracted by the editable surface
  // plus open comment threads; the read-only fallback keeps its inline <del>
  // rendering and has no margin (no companion doc to type into).
  let margin: MarkupMarginHandle | null = null;
  if (liveSurface) {
    margin = mountMarkupMargin({
      editorEl: editorMount,
      view: liveSurface.handle.editor.view,
      getDeletions: () => liveSurface.getDeletions(),
      threads: () => chrome.collectThreads(),
      chrome,
      getSuggestions: () => suggestOps.listSuggestions(chromeYdoc),
      docId: chromeDocId,
      scope,
    });
    // Doc-level "N pending suggestions" topbar badge — same affordance the
    // plain markdown surface mounts (app.ts), wired to the companion doc so
    // it tracks the SAME suggestions the balloons above render.
    const suggestionsSummary = mountSuggestionsSummary({
      docId: chromeDocId,
      ydoc: chromeYdoc,
      scope,
    });
    // Every transaction (typing, remote edits, the debounced markup recompute
    // dispatching its meta, thread activation/decoration changes) can move
    // anchors or change the deletions/threads/suggestions list.
    const onTransaction = (): void => {
      margin?.scheduleRelayout();
      suggestionsSummary.scheduleRefresh();
    };
    liveSurface.handle.editor.on('transaction', onTransaction);
    scope.onCleanup(() => liveSurface.handle.editor.off('transaction', onTransaction));
  }

  // Tap-on-highlight → focus the thread. Only comments have anchors that
  // decorate the doc (deletions never render inline here — that's the whole
  // point of the margin), so this is purely the comment-balloon "vice versa".
  wireThreadRangeClicks({
    editorMount,
    chrome,
    surface,
    scope,
    revealBalloon: margin
      ? (id) => (margin as MarkupMarginHandle).revealThreadBalloon(id)
      : undefined,
  });

  scope.onCleanup(startReadingTracker({ docId, user, scrollEl: editorMount }));
  wireToggle(docId, 'redline', scope);

  if (isAdded) {
    // Added file: nothing to mark up — render clean instead of underlining
    // the whole document.
    showBanner('New file in this diff');
  } else if (diffInfo.status === 'renamed' && diffInfo.oldPath) {
    showBanner(`Renamed from ${diffInfo.oldPath}`);
  } else if (diffInfo.status === 'deleted') {
    showBanner('This file was deleted in this diff — the content shown is the base version.');
  }

  function positionPill(): void {
    if (!document.getElementById('composer')?.classList.contains('hidden')) {
      hidePill();
      return;
    }
    const winSel = window.getSelection();
    if (!winSel || winSel.rangeCount === 0 || winSel.isCollapsed) {
      hidePill();
      return;
    }
    try {
      const rects = winSel.getRangeAt(0).getClientRects();
      const last = rects.length > 0 ? rects[rects.length - 1] : null;
      if (!last) {
        hidePill();
        return;
      }
      const gap = 8;
      const pillW = 36;
      let left = last.right + gap;
      const top = Math.max(8, last.top - 2);
      if (left + pillW > window.innerWidth - 8) left = Math.max(8, last.right - pillW);
      commentPill.classList.remove('caret');
      commentPill.style.left = `${Math.max(8, left)}px`;
      commentPill.style.top = `${top}px`;
      commentPill.classList.remove('hidden');
    } catch {
      hidePill();
    }
  }
  function hidePill(): void {
    commentPill.classList.add('hidden');
    commentPill.classList.remove('caret');
  }
  // Where the person here is, for the workspace's presence room.
  wireFlatDocSpot({
    docId,
    document,
    openThread: openThreadId,
    revealThread: (id) => chrome.revealThread(id),
    find: (quote) => {
      const root = document.getElementById('editor');
      if (!root) return false;
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!n.textContent?.includes(quote)) continue;
        n.parentElement?.scrollIntoView({ block: 'center' });
        return true;
      }
      return false;
    },
    scope,
  });
  scope.listen(commentPill, 'mousedown', (ev) => ev.preventDefault());
  scope.listen(commentPill, 'click', () => chrome.openComposer());

  const onMeta = () => chrome.renderDocLabel();
  chromeYdoc.getMap('meta').observe(onMeta);
  scope.onCleanup(() => chromeYdoc.getMap('meta').unobserve(onMeta));
  (companion ? companion.client : client).onReady(() => {
    if (scope.disposed) return;
    chrome.renderDocLabel();
    chrome.redrawThreads();
  });
}

export interface CompanionDoc {
  docId: string;
  client: FeedbackClient;
  sourceUrl: string;
}

/**
 * Open (or create) the companion editable doc for this `.md` diff member and
 * connect its websocket.
 *
 * Exported for the test that a refusal here raises the standing bar and NOT
 * the blocking modal — the failure it had, over a document nobody had
 * touched. Mounting the whole redline surface to assert that would test
 * twenty other things at the same time. The companion is a separate doc with its own socket;
 * the socket closes with the member's scope. Returns null when the companion
 * can't be opened (no workspace binding, server error) so callers can fall
 * back to a read-only surface.
 */
export async function openCompanionDoc(
  ctx: MountContext,
  request: Promise<OpenedCompanion | null> = requestCompanion(ctx),
  socket?: Promise<FeedbackClient | null>,
): Promise<CompanionDoc | null> {
  const opened = await request;
  // Opened beside the request, so its handshake ran while this chunk loaded.
  const early = socket ? await socket : null;
  if (!opened || ctx.scope.disposed) {
    early?.close(); // navigated away — don't keep (or open) a socket
    return null;
  }
  const client = early ?? connect(docSocketUrl(location, opened.docId, 'markdown'));
  ctx.scope.onCleanup(() => client.close());
  mountFileConflictNotice(client);
  return { docId: opened.docId, client, sourceUrl: opened.meta?.sourceUrl ?? '' };
}

/**
 * Mount the full markdown editor over the companion editable doc for this
 * `.md` diff member. The companion is a separate doc with its own websocket;
 * both close with the member's scope. Returns false when the companion
 * can't be opened, so the caller can fall back to the raw-source view.
 */
async function mountEditableFileView(
  ctx: MountContext,
  request: Promise<OpenedCompanion | null>,
  socket?: Promise<FeedbackClient | null>,
): Promise<boolean> {
  const mountMarkdown = getMarkdownMount();
  if (!mountMarkdown) return false;
  const companion = await openCompanionDoc(ctx, request, socket);
  if (ctx.scope.disposed) return true; // navigated away — report handled
  if (!companion) return false;
  await mountMarkdown({
    ...ctx,
    docId: companion.docId,
    // The sidebar lists the diff MEMBER, not the companion — keep marking it
    // active (mountMarkdown's nav renders would otherwise highlight nothing).
    navDocId: ctx.docId,
    client: companion.client,
    docType: 'markdown',
    sourceUrl: companion.sourceUrl,
    diffTarget: '',
  });
  return true;
}

/** Persistent one-line notice above the editor. Mirrors code-app's banner. */
function showBanner(msg: string): void {
  const pane = document.getElementById('editor-pane');
  if (!pane) return;
  let b = document.getElementById('diff-banner');
  if (!b) {
    b = document.createElement('div');
    b.id = 'diff-banner';
    b.className = 'diff-banner';
    pane.insertBefore(b, pane.firstChild);
  }
  b.textContent = msg;
}
