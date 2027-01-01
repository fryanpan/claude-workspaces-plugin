import { type Anchor, type DocMeta, type DocType, attachmentIdOf } from '@claude-workspaces/core';
import { classifyActor } from '../actor-identity.ts';
import { refuseHeldCopies } from '../doc-copies.ts';
import { createConflictWith } from '../doc-create-conflict.ts';
import { RESERVED_DOC_PREFIXES, isReservedDocId } from '../doc-ids.ts';
import { compactDocRow, matchesDocFilters, pageDocs, parseListDocsQuery } from '../doc-listing.ts';
import { normalizeDocOriginRepo, resolveOriginRepoCheckout } from '../doc-origin-repo.ts';
import { heldDrives } from '../held-drives.ts';
import { filedFolder } from '../library-folders.ts';
/**
 * The doc, thread and bind REST block, in the order it is matched.
 *
 * These routes were written as one long if-chain inside `createServer` and
 * the sequence was kept exactly through the move, so the file stays auditable
 * against the pre-split closure. Order is behaviour here in two ways:
 *
 *  - `…/docs/:docId/threads/:threadId/promote` is matched BEFORE the general
 *    `…/docs/:docId/...` resource block, because the resource block's own
 *    `threads/<id>` subroute would otherwise answer it;
 *  - inside the resource block, `threads/by_find` sits below `threads` POST
 *    and the exact-`rest` tests sit above every prefix match, so a longer
 *    path can never be swallowed by a shorter one's handler.
 *
 * THREE entry points because the block sits in three places, not one. The
 * doc create/list pair runs above the board's own routes; the promote route
 * runs below the board's goal list; and the resource block runs far below
 * both, under the meeting and calendar routes. Each entry point is called
 * from the position its routes occupied, so nothing overtakes anything.
 *
 * The guard against reordering is the per-route HTTP suite — `docs-*.test.ts`,
 * `threads-*.test.ts`, `bind-*.test.ts`, `promote-*.test.ts` — each of which
 * fails if its path starts reaching a different handler.
 *
 * Dependencies arrive in an explicit context rather than captured from the
 * `createServer` closure, following `task-routes-context.ts`. The context and
 * request shapes themselves, and the body parsers more than one of the four
 * doc route modules calls, live in `docs-routes-context.ts` — so the three
 * modules this one delegates to import their vocabulary from there and not
 * back out of their own caller.
 *
 * The third entry point, `handleDocResourceRoutes`, is itself a chain of
 * three: this file still owns the `/workspaces/:workspaceId/docs/:docId/...` match and resolves
 * `docId` / `doc` / `rest` once (both halves of the alias contract — see
 * the comment inside the function), then delegates to `doc-resource.ts`
 * (the doc's own reads/writes, its task chips, the meeting-float asks, its
 * origin repo, and content/status/diff/activity), `doc-threads-routes.ts`
 * (creating a thread and every per-thread mutation) and `doc-edit-routes.ts`
 * (whole-doc rewrite, disk reparse, agent anchors, find_and_replace,
 * suggestions, the structural deletes) — the same shape `routes/tasks.ts`
 * uses for its six. Call order among the three is fixed but NOT
 * load-bearing, same reasoning as `tasks.ts`: every `rest` check inside them
 * is exact-string-plus-method equality (or a regex anchored past the exact
 * strings), so no two of the ~30 subroutes can match the same request and a
 * fixed delegation order cannot make one answer a path meant for another.
 */
import { matchRest, restIs } from '../middleware/workspace-scope.ts';
import { browserCannotBindBody, isBrowserRequest } from '../middleware/write-gate.ts';
import {
  captureMockup,
  checkMockupSource,
  isHtmlMockupSource,
  readMockupHtml,
} from '../mockup-capture.ts';
import { type BoardApp, mockupLinkWarning, rootRelativePageLinks } from '../mockup-page-links.ts';
import { recordMockupVersion } from '../mockup-versions.ts';
import { OUT_OF_SHARE_SCOPE, firstRefOutOfScope } from '../share/ref-scope.ts';
import {
  BAD_OPTIONS_ERROR,
  BAD_REF_ERROR,
  createdVisibility,
  parseLinks,
  parseNeeds,
  parseOptions,
} from '../task-create.ts';
import {
  ASSIGNEE_REQUIRED_ERROR,
  ASSIGNEE_REQUIRED_MESSAGE,
  BAD_ASSIGNEE_KIND_ERROR,
  BAD_ASSIGNEE_KIND_MESSAGE,
  parseAssigneeKind,
  resolveAssignee,
} from '../task-owner.ts';
import { placeableGoals } from '../task-queue.ts';
import { clipToWordBoundary } from '../task-title.ts';
import { treeFsMode } from '../tree-fs.ts';
import { handleDocAssetsRoute } from './doc-assets.ts';
import { handleDocComponentAgentRoute } from './doc-component-agent.ts';
import { handleDocComponentsRoute } from './doc-components.ts';
import { handleDocEditRoutes } from './doc-edit-routes.ts';
import { handleDocFileMoveRoute } from './doc-file-move.ts';
import { handleDocFilesRoute } from './doc-files.ts';
import { handleDocHeldRoute } from './doc-held-routes.ts';
import type { DocCreateAnswer, DocCreateBody } from './doc-lifecycle-contract.ts';
import { handleDocMapKeyRoute } from './doc-map-key.ts';
import { handleDocMetadataRoute } from './doc-metadata.ts';
import { handleDocResourceCore } from './doc-resource.ts';
import { handleDocThreadLinkedItemRoute } from './doc-thread-linked-item.ts';
import type { ThreadPromoteAnswer, ThreadPromoteBody } from './doc-threads-contract.ts';
import { handleDocThreadRoutes } from './doc-threads-routes.ts';
import { handleDocTitleRoute } from './doc-title.ts';
import { handleDocVoiceFeedbackRoute } from './doc-voice-feedback.ts';
import { docWriteNeed } from './doc-write-access.ts';
import type {
  DocResourceRouteRequest,
  DocRouteRequest,
  DocRoutesContext,
} from './docs-routes-context.ts';
import {
  LEAD_MOCK_PATH_MESSAGE,
  handleMockupUpload,
  readDocCreateBody,
  tooLarge,
} from './mockup-upload.ts';
import { answerAs, sent } from './route-contract.ts';
import { handleWhiteboardRoutes } from './whiteboard-routes.ts';
/** The anchor's display snippet, whichever anchor kind carries it — an
 *  orphan keeps its original's snippet. */
/** Why a lead may not bind this file, or null. Markdown only: a mockup's
 *  HTML is read by a path that is not judged against the lead's folders, so
 *  a lead sends the HTML instead (`mockup-upload.ts`). */
function leadBindRefusal(
  type: DocType,
  sourceUrl: string | undefined,
  writable: (path: string) => boolean,
): string | null {
  if (type === 'mockup') return LEAD_MOCK_PATH_MESSAGE;
  if (type !== 'markdown') return 'A lead may bind a markdown file only.';
  if (treeFsMode() !== 'contained')
    return 'A lead may bind a file only where the contained file calls are.';
  if (sourceUrl === undefined || !writable(sourceUrl))
    return 'A lead may bind a file only when it is under one of its board’s folders.';
  return null;
}

function anchorSnippetText(anchor: Anchor): string | undefined {
  if (anchor.kind === 'subject') return undefined;
  if (anchor.kind === 'orphan') {
    return anchor.original.snippet?.text;
  }
  return anchor.snippet?.text;
}

/**
 * The doc create and list pair, which run above the board's own routes.
 * `undefined` means neither matched and the caller's chain continues.
 */
export async function handleDocCreateListRoutes(
  ctx: DocRoutesContext,
  rq: DocRouteRequest,
): Promise<Response | undefined> {
  const {
    docStore,
    taskStore,
    dataDir,
    j,
    isValidDocId,
    withReviewUrl,
    boardIndexForListing,
    boardsForDocIndexed,
    homeForDocIndexed,
    fileUnderBoardWorkspace,
  } = ctx;
  const { req, url, scope } = rq;

  /** The first app attached to this board, with its address. */
  const boardApp = (): BoardApp | undefined => {
    if (!scope) return undefined;
    const index = boardIndexForListing();
    const app = docStore
      .list()
      .find(
        (m) =>
          m.type === 'app' &&
          !!m.sourceUrl &&
          (m.workspaceId === scope.workspaceId ||
            boardsForDocIndexed(index, m).has(scope.workspaceId)),
      );
    return app ? withReviewUrl(app, scope.workspaceId) : undefined;
  };

  // --- REST: docs — POST /workspaces/<ws>/docs ---
  //
  // CREATE, and the collection root is where a create belongs. The board is
  // the address rather than an optional `workspaceId` in the body, so there
  // is no longer a version of this call that does not say where the doc goes.
  //
  // `POST /workspaces/<ws>/docs` used to mean ATTACH an existing doc. Two
  // verbs genuinely wanted the same address, and the collision was decided
  // rather than fudged: create is the collection POST, and attach — which is
  // a custom method on the collection, not a create — is `docs:attach`, in
  // the colon spelling this server already uses for `events:stream`. Attach
  // could not have been the nested one: its whole subject is a doc that is
  // NOT on this board yet, and a nested address would be refused by the
  // membership check before the handler ran.
  if (restIs(scope, 'docs') && req.method === 'POST') {
    // A file bind names a host path. Agents only — see
    // browserCannotBindBody for why a page, on any origin, is refused.
    if (isBrowserRequest(req.headers)) return j(403, browserCannotBindBody());
    const raw = await readDocCreateBody(req);
    if (raw === 'too-large') return tooLarge(j);
    const body = sent<DocCreateBody>(raw);
    const docId = (body?.docId as string) ?? '';
    if (!isValidDocId(docId)) return j(400, { error: 'bad docId' });
    if (body?.html !== undefined) return handleMockupUpload(ctx, rq, body, boardApp);
    const type = (body?.type as DocType) ?? 'markdown';
    let sourceUrl = body?.sourceUrl as string | undefined;
    // A markdown doc created WITHOUT a path can be placed by its
    // workspace's configured notes home: the file is derived as
    // `<dir>/<docId>.md` on the home branch and the doc is pinned
    // there (see docStore.setDocOriginRepo), which is what gets planning notes
    // checked in instead of scattered wherever a session's checkout
    // happens to sit. The board comes from the PATH now, so the opt-in
    // is the one that was always the real one: the workspace set a
    // notesHome. It used to also require the caller to repeat the board
    // in `hubWorkspaceId`, which meant the same request could name two
    // different boards.
    let derivedHome: { repoRoot: string; branch: string; relPath: string } | null = null;
    if (type === 'markdown' && !sourceUrl) {
      const notes = scope ? taskStore.notesHome(scope.workspaceId) : undefined;
      if (notes) {
        const fileName = `${docId.replace(/[^a-zA-Z0-9._-]/g, '-')}.md`;
        const norm = normalizeDocOriginRepo({
          repoRoot: notes.repoRoot,
          branch: notes.branch,
          relPath: `${notes.dir}/${fileName}`,
        });
        if (!norm.ok) return j(400, { error: 'bad_notes_home', hint: norm.error });
        heldDrives.refuse(norm.home.repoRoot);
        const placed = resolveOriginRepoCheckout(norm.home);
        if (!placed.placed) {
          return j(409, {
            error: 'notes_home_unplaced',
            reason: placed.reason,
            hint: `The workspace notes home is ${notes.repoRoot} branch "${notes.branch}", but ${
              placed.reason === 'repo-missing'
                ? 'that path is not a git checkout any more'
                : placed.reason === 'path-escapes-checkout'
                  ? 'the notes dir passes through a symlink that leaves the checkout'
                  : 'no worktree has that branch checked out right now'
            }. Check the branch out (git worktree add <path> "${notes.branch}") and retry, or pass an explicit sourceUrl.`,
          });
        }
        derivedHome = norm.home;
        sourceUrl = placed.absPath;
      }
    }
    // A bind reads the file and settles which project it is in, so it waits
    // for a drive that answers.
    if (typeof sourceUrl === 'string') heldDrives.refuse(sourceUrl);
    // Every markdown doc is file-backed. POST /workspaces/:workspaceId/docs is the sole
    // creation path for markdown — sourceUrl is required, and the
    // server attaches the file (loads content + sets up bidirectional
    // disk sync) before returning. Mockup/dev docs are about
    // commenting on running surfaces, not about a markdown buffer,
    // so they don't need a file.
    // Diff docs are created only via POST /api/diffs, which resolves the
    // range and seeds content from git — a bare create can't do that.
    // An app's origin is checked by its own route, which is the only one that
    // knows the loopback rule. Created here, it would be bound unchecked.
    if (type === 'app') {
      return j(400, {
        error: 'use POST /workspaces/{workspaceId}/apps',
        hint: 'A dev server is attached by POST /workspaces/{workspaceId}/apps {docId, origin}, which accepts only a loopback origin.',
      });
    }
    if (type === 'diff') {
      return j(400, {
        error: 'use POST /workspaces/{workspaceId}/attachments',
        hint: 'Diff attachments are created per changed file by POST /workspaces/{workspaceId}/attachments {repo, base, target}.',
      });
    }
    if ((type === 'markdown' || type === 'code') && !sourceUrl) {
      return j(400, {
        error: 'sourceUrl required',
        hint: 'Markdown and code attachments are backed by a file on disk. Pass sourceUrl: "/abs/path/to/file" in the POST body.',
      });
    }
    // A board's lead reaches this route (`middleware/lead-scope.ts`) to bind
    // a markdown file it wrote. The server then reads and writes that file as
    // the owner, so the file must be under a folder registered for the board
    // and the contained calls must be there to reach it (`tree-fs.ts`).
    if (rq.leadBoard) {
      const refused = leadBindRefusal(type, sourceUrl, (path) =>
        ctx.leadWritable(rq.leadBoard ?? '', path),
      );
      if (refused) return j(403, { error: 'out_of_lead_scope', message: refused });
    }
    // A mockup binds to a file OUTSIDE the repo, so this route was the
    // one bind that took a path on faith: an unreachable one bound
    // happily, and the 404 arrived weeks later in front of whoever
    // opened the link. Markdown and code already fail their attach
    // loudly; this is the same courtesy.
    //
    // Both the check AND the read happen here, before the doc exists,
    // for two reasons: a failed bind leaves nothing behind, and the
    // content held from this read is what the capture below stores — so
    // a source that goes away between the two steps is still a refusal
    // rather than a doc bound to a copy nobody took.
    let mockupHtml: string | null = null;
    if (type === 'mockup' && sourceUrl) {
      const unreadable = (reason: string) =>
        j(400, {
          error: 'mockup_source_unreadable',
          path: sourceUrl,
          reason,
          hint: `Cannot read the mockup HTML at ${sourceUrl} (${reason}). Pass an absolute path to a readable file — the server captures its content at bind time so the link keeps working after the file is cleaned up, and it cannot capture a file it cannot read.`,
        });
      const check = checkMockupSource(sourceUrl);
      if (!check.ok) return unreadable(check.reason);
      if (isHtmlMockupSource(sourceUrl)) {
        mockupHtml = readMockupHtml(sourceUrl);
        if (mockupHtml === null) return unreadable('became unreadable while binding');
      }
    }
    // The caller NAMES the doc; the server decides its id. `docId` in
    // the body is therefore a readable alias from here on — which is
    // also what closes the write-anywhere hole this route was: a
    // `task:<realTaskId>` body used to land on that task's live
    // description and file-bind it, 200 and no audit row. A caller
    // cannot address a server-owned namespace by a name it invents.
    // The docId arrives in the BODY, so the per-request prewarm in server.ts
    // — which reads ids out of the URL — never saw it. Re-binding an existing
    // doc hydrates it, and hydration off a cold path is a blocking read; this
    // route was measured parking production for 328 seconds. Prewarming here
    // puts the bytes in hand (or quarantines the path) before the synchronous
    // create below can reach for the file.
    await docStore.prewarmHydration(docId);
    // A name that is already a doc may re-attach that doc's own file and
    // nothing else (finding H3) — see `createConflictWith`.
    const existing = isReservedDocId(docId) ? undefined : docStore.get(docId);
    const conflict = existing ? createConflictWith(existing.meta, { type, sourceUrl }) : null;
    if (existing && conflict) {
      return j(409, {
        error: 'doc_exists',
        docId: existing.docId,
        conflict,
        hint:
          conflict === 'type'
            ? `"${docId}" is already a ${existing.meta.type ?? 'doc'}, and a create cannot change a doc's type. Pick a name that is not in use.`
            : `"${docId}" is already bound to another file, and a create cannot repoint it. If the file moved, call move_doc_file with mode "repoint"; otherwise edit the file it serves from, or pick a name that is not in use.`,
      });
    }
    if ((type === 'markdown' || type === 'code') && sourceUrl) {
      refuseHeldCopies(docStore.repos, sourceUrl);
    }
    const created = docStore.createForCaller(docId, {
      type,
      sourceUrl,
      title: body?.title as string | undefined,
      setId: body?.setId as string | undefined,
      // Dropped from a lead's bind, as from its mock upload: the owner's to set.
      webhookUrl: rq.leadBoard ? undefined : (body?.webhookUrl as string | undefined),
      owner: body?.owner as string | undefined,
      workspaceId: body?.workspaceId as string | undefined,
      relPath: body?.relPath as string | undefined,
      workspaceRoot: body?.workspaceRoot as string | undefined,
      producedBy: body?.producedBy as { agentId?: string; sessionId?: string } | undefined,
    });
    if (!created.ok) {
      return j(400, {
        error: created.error,
        hint: `"${docId}" is in a namespace the server owns (${RESERVED_DOC_PREFIXES.join(', ')}). Pick a docId that isn't.`,
      });
    }
    const doc = created.doc;
    // Canonical from here down. Everything below keys on the doc's own
    // id, never the name the request arrived under — two callers using
    // the two spellings of one doc must not end up with two of anything.
    const canonicalId = doc.docId;
    // Before the file attach, not after: the doc already exists at this
    // point, and the 409 below returns early — filing afterwards would
    // leave a failed bind as the one doc this route can still strand
    // outside a workspace.
    const boardWorkspaceId = fileUnderBoardWorkspace(canonicalId, scope?.workspaceId);
    let attached: ReturnType<typeof docStore.attachFile> | undefined;
    /**
     * One file, several checkouts: bind to the copy that is actually live.
     *
     * The caller names the copy IT can see, which is the one in whatever
     * checkout that session is working in. Since a doc's identity became the
     * repo plus the path, that is a pointer to the document rather than the
     * document's address — a second checkout's bind lands on the same doc, and
     * this is where we decide which copy that doc reads and writes.
     *
     * When two checkouts hold copies edited at once with different bytes, this
     * REFUSES. Picking the larger mtime would be right most of the time, and
     * being right most of the time is what makes the wrong answer expensive:
     * whoever loses never finds out they were guessed at. The 409 carries the
     * candidate table so the caller can re-post naming a checkout.
     */
    if ((type === 'markdown' || type === 'code') && sourceUrl) {
      const verdict = docStore.resolveLiveCopy(canonicalId, {
        withGitStatus: true,
        ...(typeof body?.checkout === 'string' ? { checkout: body.checkout } : {}),
      });
      if (!verdict.ok && verdict.error === 'ambiguous-copy') {
        return j(409, {
          error: 'ambiguous-copy',
          docId: canonicalId,
          candidates: verdict.candidates,
          hint: 'Two checkouts hold different, recently-edited copies of this file. Re-post with checkout: "<checkout root>" naming the one to treat as live.',
        });
      }
      // A doc with no repo identity (a file outside any checkout) answers
      // `no-key`, and its one copy is the path the caller named.
      if (verdict.ok && verdict.live) {
        sourceUrl = verdict.live;
        // Say where it landed. A doc whose recorded source names a copy it is
        // not bound to is the exact shape the migration below has to
        // untangle, and there is no reason to create more of it.
        docStore.noteBoundCopy(canonicalId, verdict.live);
      }
    }
    if (type === 'markdown' && sourceUrl) {
      attached = await docStore.attachFileAsync(canonicalId, sourceUrl);
      if (!attached.ok) return j(409, { error: 'attach_failed', attached });
      // Notes-home creation: pin the doc to the derived home. The pin
      // exports the (possibly still missing) file and takes over the
      // binding, so branch churn from here on follows the branch.
      if (derivedHome) docStore.setDocOriginRepo(canonicalId, derivedHome);
    } else if (type === 'code' && sourceUrl) {
      // The pool door, like the markdown branch above it. `sourceUrl` is
      // whatever the caller put in the body, so this is the same class of
      // path — a synchronous read of one that has stopped answering parks
      // the process, and being the code branch rather than the prose one
      // makes no difference to that.
      attached = await docStore.attachReadonlyFileAsync(canonicalId, sourceUrl);
      if (!attached.ok) return j(409, { error: 'attach_failed', attached });
    }
    // Capture at bind, not merely on first serve: a mock that is bound
    // and then never opened until after its scratch dir is cleaned is
    // exactly the case that produced this. Keyed on the CANONICAL id,
    // so a rebind under the same readable name replaces the same copy.
    if (mockupHtml !== null) {
      // `allowEmpty`: a bind REPLACES, including with nothing. The
      // serve-time refusal protects a capture from its own source being
      // caught mid-write; a rebind names a different file, and holding
      // the old copy there would leave the link resolving to a mockup
      // nobody pointed it at.
      // The round is kept BEFORE the capture and the response, so a rebind
      // that is the next round of an iteration lands in the history even if
      // nobody ever opens the page. Identical bytes record nothing, so a
      // re-post that only re-tags a set adds no round.
      recordMockupVersion(dataDir, canonicalId, mockupHtml);
      const captured = captureMockup(dataDir, canonicalId, mockupHtml, { allowEmpty: true });
      if (captured === 'failed') {
        // The bind READ fine — this is the data dir refusing the write,
        // so it is the box's problem, not the caller's, and it gets a
        // 5xx. It still fails: durability is part of what bind_mock now
        // promises, and a 200 here would hand back a link that reads as
        // durable and is not. That is the shape of the incident.
        //
        // DELIBERATELY not rolled back. The binding itself is in place
        // and works — the doc is exactly as durable as every mockup was
        // before this change — so the response says that rather than
        // claiming nothing happened. Undoing it would mean purging a
        // doc, or restoring a previous sourceUrl, on the one path that
        // only fires when the disk is already refusing writes; that is
        // destructive machinery guarding a condition an operator has to
        // fix anyway, and the capture write is atomic, so a failure here
        // cannot have damaged an existing copy.
        return j(500, {
          error: 'mockup_capture_failed',
          docId: canonicalId,
          path: sourceUrl,
          bound: true,
          hint: `Bound ${canonicalId} to ${sourceUrl}, but could not store its captured copy under the data dir — see the server log for the write error. The binding works and serves from the file; it is NOT durable, so it will 404 once that file is gone. Fix the data dir and bind again.`,
        });
      }
    }
    // Watch the source from the bind, not from the first serve: a mockup
    // bound and then edited before anyone opens it is the ordinary shape of
    // an agent's second round, and the reviewer who arrives later should find
    // the rounds already recorded. Watch-only — nothing here ever writes to
    // the agent's file. See `FileBindings.attachMockupFile`.
    if (type === 'mockup' && sourceUrl && isHtmlMockupSource(sourceUrl)) {
      docStore.bindings.attachMockupFile(canonicalId, sourceUrl);
    }
    // Root-relative page links break inside a mockup; say so at bind time,
    // naming the board's app when it already serves the site whole.
    const pageLinks = mockupHtml === null ? [] : rootRelativePageLinks(mockupHtml);
    const warning = mockupLinkWarning(pageLinks, pageLinks.length ? boardApp() : undefined);
    const decorated = withReviewUrl(doc.meta);
    return j(
      200,
      answerAs<DocCreateAnswer>({
        warning: warning?.message,
        linkWarning: warning,
        docId: doc.docId,
        // The page to hand a person: every make-or-attach answer says `url`.
        url: decorated.reviewUrl || undefined,
        meta: decorated,
        // Where the doc landed, in the same call that created it — a
        // caller who supplied no workspace still learns which one it got.
        hubWorkspaceId: boardWorkspaceId,
        attached,
      }),
    );
  }
  if (restIs(scope, 'docs') && req.method === 'GET') {
    // `?workspaceId=` scopes the listing. Without honouring it here,
    // list_docs accepted the param and silently answered a board-scoped
    // question with every doc on the server. It matches either kind of
    // id a caller holds under the name "workspace": the review tag in
    // meta (folder binds, diff reviews) or a board the doc is filed
    // under — resolved via boardsForDoc so the answer is the same
    // set the event fan-out and coverage readout already use.
    //
    // `?setId=` scopes it to one REVIEW instead. It exists because the
    // sidebar's legacy flat-set path had no way to ask: it fetched every
    // doc on the server — 4,205,683 bytes for 4,062 rows, measured
    // 2026-08-21 — and kept the 6 that shared its setId. Matching goes
    // through `attachmentIdOf` so this route cannot answer differently from
    // the other set queries beside it (grouped diff, repo files, tree),
    // which means a doc restored from an archive carrying only the
    // deprecated `workspaceId` spelling is still found by its set.
    //
    // `?limit=` (or a `?cursor=`) switches the route into PAGED mode:
    // compact rows sorted by most recent activity, `limit` per page,
    // `nextCursor` to continue, `?full=1` for whole meta on that page.
    // Measured 2026-09-01: the unscoped dump was 7,420,585 bytes for
    // 5,919 rows, and a fresh session's first tool call was all of it.
    // Without `limit` the answer is the old one — every row, full meta —
    // because REST callers exist that cannot be restarted. The doc-level
    // filters (`kind`, `query`, `sourcePrefix`) apply in both modes.
    // See doc-listing.ts.
    const q = parseListDocsQuery(url.searchParams);
    const { workspaceId, setId } = q;
    const all = docStore.list();
    // ONE pass over the workspaces for the whole listing. Both the
    // board filter and the reviewUrl below used to run their own scan
    // per row, which is what made an unscoped listing quadratic — and
    // on Bun's single JS thread a quadratic listing stops the server
    // answering anything else while it runs. See `boardIndexForListing`.
    const boardIndex = boardIndexForListing();
    // The PATH names the board, so the listing is that board's — always, and
    // before any query filter. `?workspaceId=` used to be the only scope, and
    // leaving it that way under `/workspaces/<id>/docs` would let a member of
    // one board read another board's listing through it. It survives as a
    // FILTER on top (a review set's tag is spelled the same way), never as a
    // widening.
    const onThisBoard = all.filter(
      (m) =>
        m.workspaceId === scope.workspaceId ||
        boardsForDocIndexed(boardIndex, m).has(scope.workspaceId),
    );
    const byWorkspace = workspaceId
      ? onThisBoard.filter(
          (m) =>
            m.workspaceId === workspaceId || boardsForDocIndexed(boardIndex, m).has(workspaceId),
        )
      : onThisBoard;
    const bySet = setId ? byWorkspace.filter((m) => attachmentIdOf(m) === setId) : byWorkspace;
    const docs = bySet.filter((m) => matchesDocFilters(m, q));
    const decorate = (m: DocMeta) => withReviewUrl(m, homeForDocIndexed(boardIndex, m));
    // Only a board's lead reaches this as a visitor (`middleware/lead-scope.ts`),
    // and it gets the meta a visitor gets: no paths on this machine.
    const { visitor } = rq;
    const shown = (m: DocMeta): unknown => (visitor ? rq.metaFor(decorate(m)) : decorate(m));
    if (q.limit === undefined) {
      return j(200, { docs: docs.map(shown) });
    }
    const project: (m: DocMeta) => unknown = q.full
      ? shown
      : (m: DocMeta) => {
          const row = compactDocRow(decorate(m), {
            boardId: homeForDocIndexed(boardIndex, m),
            threads: docStore.catalog.threadCounts(m.docId),
            folder: filedFolder(scope.board, m, ctx.dataDir),
          });
          if (visitor) row.sourceUrl = undefined;
          return row;
        };
    return j(200, {
      ...pageDocs(docs, { limit: q.limit, cursor: q.cursor }, project),
      full: q.full,
    });
  }
  return undefined;
}

/** promote_to_task, which runs below the board's ordered goal list. */
export async function handleDocPromoteRoute(
  ctx: DocRoutesContext,
  rq: DocRouteRequest,
): Promise<Response | undefined> {
  const { docStore, taskStore, j, safeJson, canonicalDocId, workspacesOfDoc, threadUrl } = ctx;
  const { req, scope, authorFor, visitor } = rq;
  // promote_to_task (§3.10): thread → task. Captures the origin ref,
  // the latest HUMAN comment as the verbatim quote (an agent's closing
  // note must never become the quote), and drafts a title + body the
  // caller didn't supply. classifyActor draws the person/agent line —
  // the same one replies and transitions use.
  const promoteMatch = matchRest(scope, /^docs\/([^/]+)\/threads\/([^/]+)\/promote$/);
  if (promoteMatch && req.method === 'POST') {
    const docId = canonicalDocId(decodeURIComponent(promoteMatch[1] ?? ''));
    const threadId = decodeURIComponent(promoteMatch[2] ?? '');
    // Matched before the doc resource block, so it asks for itself. Filing a
    // task is an edit (`route-role-rules.ts`).
    const short = rq.refuseBelow(scope?.workspaceId ?? '', 'edit');
    if (short) return short;
    const body = sent<ThreadPromoteBody>(await safeJson(req));
    /**
     * THE PATH NAMES THE DESTINATION, and this is the clearest thing the
     * cutover fixes on the whole share surface.
     *
     * This was the one route whose destination lived in the BODY: the guard
     * read the path, found the doc in scope and said yes, and then
     * `body.workspaceId` chose a different board and the row landed there.
     * It needed two extra checks to be safe — a `visitor.workspaceId`
     * comparison and a board-existence lookup — and both existed only because
     * the address and the effect were allowed to disagree.
     *
     * Under the canonical shape they cannot. The board is the first segment
     * of the path the guard judged, and the middleware has already refused an
     * unknown one, so there is nothing left here to re-ask. A body
     * `workspaceId` is ignored rather than validated — accepting a second
     * spelling of an argument the path already carries is how they get to
     * disagree again.
     */
    const workspaceId = scope?.workspaceId ?? '';
    const thread = docStore.getThread(docId, threadId);
    if (!thread) return j(404, { error: 'thread not found' });
    const humanComment = [...thread.comments]
      .reverse()
      .find((c) => classifyActor(c.author) === 'person');
    const quote =
      typeof body?.quote === 'string' && body.quote.length > 0 ? body.quote : humanComment?.text;
    const snippet = anchorSnippetText(thread.anchor);
    const titleSource = (quote ?? snippet ?? 'Promoted thread').split('\n')[0] ?? '';
    const title =
      typeof body?.title === 'string' && body.title.trim().length > 0
        ? body.title.trim()
        : // A word boundary, not a character count. This clip used to be
          // `slice(0, 79)`, which is where the board's *"For tasks, I get
          // dumped o…"* came from — the GENERATOR produced that, not
          // whoever spoke it. The replacement is a prefix of the same
          // prefix, so it can only ever read better.
          clipToWordBoundary(titleSource, 80);
    const draftBody =
      typeof body?.body === 'string'
        ? body.body
        : [
            `Promoted from a comment thread${snippet ? ` on "${snippet}"` : ''}.`,
            ...(quote ? ['', `> ${quote}`] : []),
          ].join('\n');
    const promoteNeeds = parseNeeds(body?.needs);
    if (!promoteNeeds.ok) return j(400, { error: "needs must be 'action' | 'decision'" });
    const promoteOptions = parseOptions(body?.options);
    if (!promoteOptions.ok) return j(400, { error: BAD_OPTIONS_ERROR });
    const promoteLinks = parseLinks(body?.links);
    if (!promoteLinks.ok) return j(400, { error: BAD_REF_ERROR });
    // The third body-borne ref surface, and the same rule as the other two
    // (share/ref-scope.ts): a member may annotate their promoted row with
    // things on their own board and nothing else. `origin` needs no check —
    // it is built from the doc and thread this route already scoped.
    if (firstRefOutOfScope(promoteLinks.links, visitor, workspacesOfDoc) !== undefined) {
      return j(403, OUT_OF_SHARE_SCOPE);
    }
    // Same rule as a plain create: a promoted thread lands owned by
    // whoever promoted it unless the call names someone else.
    const promotedBy = authorFor(body?.author);
    const promoteKind = parseAssigneeKind(body?.assigneeKind);
    if (!promoteKind.ok) {
      return j(400, {
        error: BAD_ASSIGNEE_KIND_ERROR,
        message: BAD_ASSIGNEE_KIND_MESSAGE,
      });
    }
    const promoteOwner = resolveAssignee(body?.assignee, promotedBy);
    if (!promoteOwner) {
      return j(400, {
        error: ASSIGNEE_REQUIRED_ERROR,
        message: ASSIGNEE_REQUIRED_MESSAGE,
      });
    }
    // A thread on a PENDING plan doc is part of the plan: its promoted
    // rows are drafts like the batch-filed ones, held until the same
    // approval. A doc with no plan gate (or an approved one) promotes
    // exactly as before.
    const promoteDoc = docStore.get(docId);
    const promoteHold =
      promoteDoc?.meta.planState === 'pending' ? { docId: promoteDoc.docId } : undefined;
    const res = taskStore.createTask(workspaceId, {
      title,
      body: draftBody,
      assignee: promoteOwner,
      assigneeKind: promoteKind.assigneeKind,
      needs: promoteNeeds.needs,
      options: promoteOptions.options,
      // Forward undefined untouched: an omitted goal is what routes the
      // task through triage (an explicit 'chores' would skip it).
      goal: body?.goal as string | undefined,
      order: typeof body?.order === 'number' ? Number(body.order) : undefined,
      dueAt: typeof body?.dueAt === 'number' ? Number(body.dueAt) : undefined,
      links: promoteLinks.links,
      origin: { kind: 'thread', docId, threadId },
      ...(promoteHold !== undefined ? { planHold: promoteHold } : {}),
      ...(quote !== undefined ? { quote } : {}),
      actor: promotedBy ?? undefined,
    });
    if (!res.ok) return j(res.error === 'workspace-not-found' ? 404 : 400, res);
    const promoteVisibility = createdVisibility(
      res.task.status,
      false,
      res.task.planHold !== undefined,
    );
    const warning = ctx.assigneeWarningFor(res.task, promotedBy);
    // The new task's link: a task's thread URL is the task's own page.
    const url = threadUrl(`task:${res.task.id}`, Boolean(visitor));
    return j(
      200,
      answerAs<ThreadPromoteAnswer>({
        task: res.task,
        // Named, not spread, so a renamed answer field fails here; JSON
        // drops an undefined one, as the spread did.
        url,
        ...(promoteVisibility !== undefined ? { visibility: promoteVisibility } : {}),
        // Third create path, same report. Promoting a thread has exactly
        // the same goal semantics as a create, so an agent that learns to
        // read `placement` on one and finds it missing on another is being
        // taught the field is unreliable.
        placement: {
          ...res.placement,
          ...(res.placement.placed
            ? {}
            : { goals: placeableGoals(taskStore.getWorkspace(workspaceId)?.goals ?? []) }),
        },
        ignoredLinks: promoteLinks.ignored.length > 0 ? promoteLinks.ignored : undefined,
        ...(res.shapeGaps !== undefined ? { shapeGaps: res.shapeGaps } : {}),
        ...(warning !== undefined ? { warning } : {}),
      }),
    );
  }
  return undefined;
}

/**
 * Everything under `/workspaces/:workspaceId/docs/:docId/...` — the doc, its threads, its
 * content and the edit tools. Runs far below the pair above, under the
 * meeting and calendar routes.
 */
export async function handleDocResourceRoutes(
  ctx: DocRoutesContext,
  rq: DocRouteRequest,
): Promise<Response | undefined> {
  const { docStore, j, isValidDocId } = ctx;
  const { scope } = rq;
  const docMatch = matchRest(scope, /^docs\/([^/]+)(?:\/(.*))?$/);
  if (!docMatch) return undefined;
  const addressed = decodeURIComponent(docMatch[1] ?? '');
  const rest = docMatch[2] ?? '';
  if (!isValidDocId(addressed)) return j(400, { error: 'bad docId' });
  // Reading a doc's THREADS binds nothing. Threads live in the `.ydoc`, and
  // this is the request the home queue fans out over every doc on a board —
  // ~7,000 of them on 2026-09-16 woke every dormant file binding on the
  // server, which then flushed weeks-old content over files on disk. Every
  // other subroute below can edit, so every other subroute takes the binding
  // hydrate. See `DocStore.getForRead`.
  // A metadata GET is a read too: it finds the file from the doc's meta
  // (`DocStore.recordedPathOf`) and reads the front matter from the `.ydoc`.
  const readOnly =
    rq.req.method === 'GET' &&
    (rest === 'threads' || rest.startsWith('threads/') || rest === 'metadata');
  const doc = readOnly ? docStore.getForRead(addressed) : docStore.get(addressed);
  if (!doc) return j(404, { error: 'doc not found' });
  // Canonicalize ONCE, here, and the ~30 subroutes below inherit both
  // halves of the alias contract: a readable name resolves, and
  // everything they key on (SSE channels, activity rows, thread ids,
  // filenames) uses the doc's own id. Rebinding the name `docId` is
  // deliberate — it is what makes the subroutes correct by default
  // rather than each one having to remember.
  const docId = doc.docId;
  const docRq: DocResourceRouteRequest = { ...rq, docId, doc, rest };
  // A member's access level, before any subroute writes the threads or the
  // text (`doc-write-access.ts`).
  const need = docWriteNeed(rq.req.method, rest);
  if (need) {
    const short = rq.refuseBelow(
      scope?.workspaceId ?? ctx.resolveWorkspaceForDoc(docId) ?? '',
      need,
    );
    if (short) return short;
  }
  return (
    (await handleDocResourceCore(ctx, docRq)) ??
    (await handleDocAssetsRoute(ctx, docRq)) ??
    (await handleDocComponentsRoute(ctx, docRq)) ??
    (await handleDocComponentAgentRoute(ctx, docRq)) ??
    (await handleDocFilesRoute(ctx, docRq)) ??
    (await handleDocMapKeyRoute(ctx, docRq)) ??
    (await handleDocTitleRoute(ctx, docRq)) ??
    (await handleDocFileMoveRoute(ctx, docRq)) ??
    (await handleDocMetadataRoute(ctx, docRq)) ??
    (await handleDocVoiceFeedbackRoute(ctx, docRq)) ??
    (await handleDocHeldRoute(ctx, docRq)) ??
    (await handleDocThreadLinkedItemRoute(ctx, docRq)) ??
    (await handleDocThreadRoutes(ctx, docRq)) ??
    (await handleDocEditRoutes(ctx, docRq)) ??
    (await handleWhiteboardRoutes(ctx, docRq))
  );
}
