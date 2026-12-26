/**
 * The `/api/docs/:id/...` resource block's content-edit family: whole-doc
 * rewrite, disk reparse, agent anchors (and their edit/insert/delete
 * subroutes), find_and_replace, suggestions (list/resolve-all/accept/
 * reject), and the three structural deletes. Split out of
 * `routes/docs.ts`'s `handleDocResourceRoutes`; see that file's header for
 * why call order across the three families is not load-bearing.
 *
 * The ticket named the exact-string routes only; the `agent_anchors/:id/...`
 * and `suggestions/:id/(accept|reject)` prefix matches are each a
 * continuation of the route directly above it (creating an anchor vs.
 * editing/deleting one; listing suggestions vs. resolving one), so they
 * moved here with their family rather than staying unassigned.
 */
import type { User, prose } from '@claude-workspaces/core';
import { NOTES_AUTHOR_ID } from '../notes-doc-access.ts';
import { isCategoryAuthor } from '../task-owner.ts';
import { taskIdOfBodyDoc } from '../task-projection.ts';
import { treeFsMode } from '../tree-fs.ts';
import {
  type BlockEditsBody,
  type CreateAnchorAnswer,
  type CreateAnchorBody,
  type DeleteBlockAtAnchorBody,
  type DeleteBlocksInRangeBody,
  type DeleteSectionBody,
  type EditAtAnchorBody,
  type FindAndReplaceBody,
  type InsertBlocksAtAnchorBody,
  type ResolveAllSuggestionsBody,
  type SuggestionVerdictBody,
} from './doc-edits-contract.ts';
import type { SetContentBody } from './doc-lifecycle-contract.ts';
import {
  type DocResourceRouteRequest,
  type DocRoutesContext,
  PLACEMENT_INVALID,
  parsePlacement,
  parseSuggestionAuthor,
  scopedEditGuard,
  withSyncError,
} from './docs-routes-context.ts';
import { answerAs, sent } from './route-contract.ts';

/** Most edits one `block_edits` call may carry. A batch is one transaction, so
 *  the ceiling is what stops a single request holding the doc's write lock
 *  (and every reader's view of it) for an unbounded walk. */
const MAX_BLOCK_EDITS = 50;
/** Longest markdown one edit may carry — a block, not a document. */
const MAX_EDIT_MARKDOWN = 20_000;

/**
 * Who decided a suggestion verdict, or undefined when the caller cannot be
 * named. A verdict is never refused for that — an unnamed session could
 * accept before this field existed — it just carries no `actor`, so the
 * channel line says nothing rather than "by agent" or a malformed name.
 */
function verdictActor(who: User | undefined): User | undefined {
  if (!who || typeof who.id !== 'string' || typeof who.name !== 'string') return undefined;
  if (who.name.trim() === '' || isCategoryAuthor(who)) return undefined;
  return who;
}

/** A non-empty string, which is what every id and markdown field has to be.
 *  `typeof` rather than truthiness: `0` and `false` are not ids either, and a
 *  number that stringifies to one is exactly the value worth refusing. */
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Validate a `block_edits` body's `edits` into the union `prose.applyBlockEdits`
 * takes, or say which entry and which field is wrong.
 *
 * Every branch names the INDEX as well as the field: a batch is applied as one
 * transaction, so "one of your fifty edits is malformed" is not an answer a
 * caller can act on. Nothing is coerced — a numeric `blockId` is a caller bug
 * that would otherwise be silently stringified into an id matching no block,
 * and the batch would report `unknown-block` for a reason nowhere in the reply.
 */
export function parseBlockEdits(
  raw: unknown,
): { ok: true; edits: prose.BlockEdit[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'edits must be an array' };
  if (raw.length === 0) return { ok: false, error: 'edits must not be empty' };
  if (raw.length > MAX_BLOCK_EDITS) {
    return { ok: false, error: `edits must hold at most ${MAX_BLOCK_EDITS} entries` };
  }
  const edits: prose.BlockEdit[] = [];
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i] as Record<string, unknown> | null;
    if (typeof e !== 'object' || e === null || Array.isArray(e)) {
      return { ok: false, error: `edits[${i}] must be an object` };
    }
    const op = e.op;
    const md = (): string | { ok: false; error: string } => {
      const m = str(e.markdown);
      if (m === null)
        return { ok: false, error: `edits[${i}].markdown must be a non-empty string` };
      if (m.length > MAX_EDIT_MARKDOWN) {
        return {
          ok: false,
          error: `edits[${i}].markdown must be at most ${MAX_EDIT_MARKDOWN} characters`,
        };
      }
      return m;
    };
    if (op === 'insert_at_end' || op === 'insert_under_heading') {
      const m = md();
      if (typeof m !== 'string') return m;
      if (op === 'insert_at_end') {
        edits.push({ op, markdown: m });
        continue;
      }
      const headingId = str(e.headingId);
      if (headingId === null) {
        return { ok: false, error: `edits[${i}].headingId must be a non-empty string` };
      }
      edits.push({ op, headingId, markdown: m });
      continue;
    }
    if (op === 'replace_block' || op === 'delete_block') {
      const blockId = str(e.blockId);
      if (blockId === null) {
        return { ok: false, error: `edits[${i}].blockId must be a non-empty string` };
      }
      if (op === 'delete_block') {
        edits.push({ op, blockId });
        continue;
      }
      const m = md();
      if (typeof m !== 'string') return m;
      edits.push({ op, blockId, markdown: m });
      continue;
    }
    return {
      ok: false,
      error: `edits[${i}].op must be one of insert_under_heading, insert_at_end, replace_block, delete_block`,
    };
  }
  return { ok: true, edits };
}

/**
 * The content-edit routes: `content` POST, `reparse_from_disk`,
 * `agent_anchors` (+ `agent_anchors/:id/...`), `find_and_replace`,
 * `suggestions` (+ `suggestions/resolve_all` and `suggestions/:id/...`),
 * `delete_block_at_anchor`, `delete_blocks_in_range`, `delete_section`.
 * `undefined` means none of them matched.
 */
export async function handleDocEditRoutes(
  ctx: DocRoutesContext,
  rq: DocResourceRouteRequest,
): Promise<Response | undefined> {
  const { docStore, taskStore, j, safeJson, rewriteTaskBody } = ctx;
  const { req, docId, rest, visitor, authorFor } = rq;
  if (rest === 'content' && req.method === 'POST' && rq.leadBoard) {
    const refused = leadRewriteRefusal(ctx, rq, rq.leadBoard);
    if (refused) return j(403, { error: 'out_of_lead_scope', message: refused });
  }
  // Whole-doc rewrite through the live doc — the safe replacement for
  // Write-the-bound-file + reparse_from_disk, which raced the
  // write-back and clobbered (see docs/research/2026-08-03 review).
  if (rest === 'content' && req.method === 'POST') {
    const body = sent<SetContentBody>(await safeJson(req));
    const markdown = String(body?.markdown ?? '');
    if (markdown.length === 0) return j(400, { error: 'markdown is required' });
    // Stale-write guard (2026-08-26 incident): a whole-doc rewrite
    // built from a copy that predates a human's live edits destroys
    // those edits with a 200. The DEFAULT path is the protected one —
    // an old bundle that omits every new field still gets refused
    // when a human edited recently; only the explicit confirm field
    // opens the gate, and even then the backup below has already run.
    if (body?.confirmOverwriteHumanEdits !== true) {
      const reader = authorFor(body?.author)?.id;
      const stale = docStore.staleWriteCheck(docId, reader);
      if (stale) {
        return j(409, {
          error: 'stale-write',
          humanEditedAt: stale.humanEditedAt,
          ...(stale.lastReadAt !== undefined ? { lastReadAt: stale.lastReadAt } : {}),
          message:
            `REFUSED: a human edited this doc at ${new Date(stale.humanEditedAt).toISOString()}` +
            (stale.lastReadAt !== undefined
              ? `, AFTER your last read at ${new Date(stale.lastReadAt).toISOString()}`
              : ', within the last 10 minutes') +
            ' — a full rewrite from your in-context copy would destroy their work.' +
            ' Re-read the doc with get_doc, re-apply your change onto the CURRENT' +
            ' content (prefer a scoped tool: find_and_replace, rewrite_thread_region,' +
            ' edit_at_anchor), and only if a whole-doc rewrite is truly needed retry' +
            ' set_doc_content with confirmOverwriteHumanEdits: true.',
        });
      }
    }
    // A `task:<id>` doc is a task's DESCRIPTION, not a free-standing
    // document, and rewriting one is an act the board has a name for.
    // Reachable here by anyone who knows the docId convention, so this
    // route runs the same ceremony `/api/tasks/:id/body` does rather
    // than writing the doc and walking away. It is not refused: that
    // would take away the only body-rewrite a bundle older than
    // `update_task_body` (0.1.24) has, to buy a guarantee this branch
    // can simply provide.
    const bodyTaskId = taskIdOfBodyDoc(docId);
    const bodyTask = bodyTaskId ? taskStore.getTask(bodyTaskId) : undefined;
    if (bodyTask) {
      const author = authorFor(body?.author);
      const res = rewriteTaskBody(bodyTask, markdown, {
        ...(author ? { actor: author } : {}),
      });
      return res.ok ? j(200, { ok: true }) : j(409, res);
    }
    const res = docStore.docEdits.setDocContent(docId, markdown);
    return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(409, res);
  }
  if (rest === 'reparse_from_disk' && req.method === 'POST') {
    const res = docStore.bindings.reparseFromDisk(docId);
    return res.ok ? j(200, res) : j(409, res);
  }
  if (rest === 'agent_anchors' && req.method === 'POST') {
    const body = sent<CreateAnchorBody>(await safeJson(req));
    const find = String(body?.find ?? '');
    if (find.length === 0) return j(400, { error: 'find is required' });
    const res = docStore.docEdits.createAgentAnchor(docId, {
      find,
      contextBefore: body?.contextBefore ? String(body.contextBefore) : undefined,
      contextAfter: body?.contextAfter ? String(body.contextAfter) : undefined,
      occurrence: typeof body?.occurrence === 'number' ? body.occurrence : undefined,
      label: body?.label ? String(body.label) : undefined,
    });
    return res.ok ? j(200, answerAs<CreateAnchorAnswer>(res)) : j(409, res);
  }
  const anchorMatch = rest.match(/^agent_anchors\/([^/]+)(\/.*)?$/);
  if (anchorMatch) {
    const anchorId = decodeURIComponent(anchorMatch[1] ?? '');
    const anchorRest = anchorMatch[2] ?? '';
    if (anchorRest === '/edit' && req.method === 'POST') {
      const body = sent<EditAtAnchorBody>(await safeJson(req));
      const kind = body?.kind as 'replace' | 'insert_after' | undefined;
      const text = String(body?.text ?? '');
      if (kind !== 'replace' && kind !== 'insert_after') {
        return j(400, { error: 'kind must be replace or insert_after' });
      }
      const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
        docStore.docEdits.editAtAgentAnchor(docId, anchorId, { kind, text }),
      );
      return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(409, res);
    }
    if (anchorRest === '/insert_blocks' && req.method === 'POST') {
      const body = sent<InsertBlocksAtAnchorBody>(await safeJson(req));
      const markdown = String(body?.markdown ?? '');
      if (markdown.length === 0) return j(400, { error: 'markdown is required' });
      const placement = parsePlacement(body?.placement);
      if (placement === PLACEMENT_INVALID) {
        return j(400, { error: "placement must be 'after-block' or 'top-level'" });
      }
      const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
        docStore.docEdits.insertBlocksAtAnchor(docId, anchorId, markdown, { placement }),
      );
      return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(409, res);
    }
    if (anchorRest === '' && req.method === 'DELETE') {
      const removed = docStore.docEdits.deleteAgentAnchor(docId, anchorId);
      return removed ? j(200, { ok: true }) : j(404, { error: 'anchor not found' });
    }
  }
  if (rest === 'find_and_replace' && req.method === 'POST') {
    const body = sent<FindAndReplaceBody>(await safeJson(req));
    const find = String(body?.find ?? '');
    const replace = String(body?.replace ?? '');
    if (find.length === 0) return j(400, { error: 'find is required' });
    const contextBefore = body?.contextBefore ? String(body.contextBefore) : undefined;
    const contextAfter = body?.contextAfter ? String(body.contextAfter) : undefined;
    const occurrence = typeof body?.occurrence === 'number' ? Number(body.occurrence) : undefined;
    const replaceAll = body?.replaceAll === true;
    if (body?.suggest === true) {
      if (replaceAll) {
        // Bulk suggestions are out of scope: the suggestion model is
        // one proposal per span, each individually acceptable.
        return j(400, {
          error: 'replaceAll cannot be combined with suggest — propose spans one at a time',
        });
      }
      const author = parseSuggestionAuthor(visitor ? { author: authorFor(body?.author) } : body);
      if (!author) return j(400, { error: 'author required when suggest is true' });
      const res = docStore.createSuggestion(docId, {
        find,
        replace,
        contextBefore,
        contextAfter,
        occurrence,
        // Omitted means "core decides" — a proposal's offered text parses by
        // default. Only an explicit false asks for literal characters.
        parseInlineMarks:
          typeof body?.parseInlineMarks === 'boolean' ? body.parseInlineMarks : undefined,
        author,
      });
      return res.ok ? j(200, res) : j(409, res);
    }
    const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
      docStore.docEdits.findAndReplace(docId, {
        find,
        replace,
        contextBefore,
        contextAfter,
        occurrence,
        replaceAll,
        parseInlineMarks: body?.parseInlineMarks === true,
      }),
    );
    // Piggy-back any pending sync trouble on the response: agents act
    // on edit results, not on get_doc, so this is where a conflict
    // actually gets seen.
    return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(409, res);
  }
  // A batch of BLOCK-ADDRESSED edits, applied in one transaction. The rest of
  // this family addresses the doc by text; this one takes the opaque ids
  // `outline` handed out, so a heading renamed between the read and the write
  // changes nothing about where the edit lands — and a reader watching the doc
  // never sees half a batch. Authorship decides direct-vs-proposal inside
  // core: an edit to a block a person has touched comes back `suggested`.
  // A block still marked as the Meeting Assistant's counts as the caller's:
  // a person typing in it clears the mark, so it holds no person's words, and
  // an agent tidying the notes should not leave a suggestion per bullet.
  // Not for a share visitor, whose reach this does not widen.
  if (rest === 'block_edits' && req.method === 'POST') {
    const body = sent<BlockEditsBody>(await safeJson(req));
    const parsed = parseBlockEdits(body?.edits);
    if (!parsed.ok) return j(400, parsed);
    const author = parseSuggestionAuthor(visitor ? { author: authorFor(body?.author) } : body);
    if (!author)
      return j(400, { error: 'author {id,name} is required — block edits are attributed' });
    const res = docStore.applyBlockEdits(docId, parsed.edits, {
      author: author.id,
      authorName: author.name,
      authorColor: author.color,
      ...(visitor ? {} : { directAuthors: [NOTES_AUTHOR_ID] }),
    });
    if (!res.ok) return j(res.error === 'not-found' ? 404 : 409, res);
    return j(200, withSyncError(docStore, docId, res, rq));
  }
  // Suggested edits (redline-suggestions phase 2, commit 3): list/
  // accept/reject/resolve-all over the doc's pending proposals. See
  // `suggest: true` on find_and_replace / rewrite_region above for
  // creation.
  if (rest === 'suggestions' && req.method === 'GET') {
    return j(200, { suggestions: docStore.docSuggests.listSuggestions(docId) });
  }
  if (rest === 'suggestions/resolve_all' && req.method === 'POST') {
    const body = sent<ResolveAllSuggestionsBody>(await safeJson(req));
    const action = body?.action as 'accept' | 'reject' | undefined;
    if (action !== 'accept' && action !== 'reject') {
      return j(400, { error: 'action must be accept or reject' });
    }
    const authorId = body?.authorId ? String(body.authorId) : undefined;
    // `authorId` picks whose proposals; `actor` is who decides them.
    const actor = verdictActor(authorFor(body?.author));
    const res = await docStore.resolveAllSuggestions(docId, { action, authorId, actor });
    return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(404, res);
  }
  const suggestionMatch = rest.match(/^suggestions\/([^/]+)\/(accept|reject)$/);
  if (suggestionMatch && req.method === 'POST') {
    const sid = decodeURIComponent(suggestionMatch[1] ?? '');
    const action = suggestionMatch[2];
    // Who decided, from the same rungs a resolve reads: a signed-in person's
    // session, a share visitor's proven identity, an agent's token or body.
    const actor = verdictActor(authorFor(sent<SuggestionVerdictBody>(await safeJson(req))?.author));
    const res =
      action === 'accept'
        ? docStore.docSuggests.acceptSuggestion(docId, sid, actor)
        : docStore.docSuggests.rejectSuggestion(docId, sid, actor);
    return res.ok ? j(200, withSyncError(docStore, docId, res, rq)) : j(404, res);
  }
  if (rest === 'delete_block_at_anchor' && req.method === 'POST') {
    const body = sent<DeleteBlockAtAnchorBody>(await safeJson(req));
    const threadId = body?.threadId ? String(body.threadId) : undefined;
    const anchorId = body?.anchorId ? String(body.anchorId) : undefined;
    const imageSrc = body?.imageSrc ? String(body.imageSrc) : undefined;
    if ([threadId, anchorId, imageSrc].filter(Boolean).length !== 1) {
      return j(400, { error: 'exactly one of threadId, anchorId or imageSrc required' });
    }
    const sentOccurrence: unknown = body?.occurrence;
    if (
      sentOccurrence !== undefined &&
      !(
        typeof sentOccurrence === 'number' &&
        Number.isInteger(sentOccurrence) &&
        sentOccurrence >= 1
      )
    ) {
      return j(400, { error: 'occurrence is a whole number from 1' });
    }
    if (sentOccurrence !== undefined && !imageSrc) {
      return j(400, { error: 'occurrence picks among images, so it needs imageSrc' });
    }
    const occurrence = sentOccurrence as number | undefined;
    const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
      imageSrc
        ? docStore.docEdits.deleteImageBlock(docId, imageSrc, occurrence)
        : threadId
          ? docStore.docEdits.deleteBlockAtThread(docId, threadId)
          : docStore.docEdits.deleteBlockAtAgentAnchor(docId, anchorId!),
    );
    return res.ok ? j(200, res) : j(409, res);
  }
  if (rest === 'delete_blocks_in_range' && req.method === 'POST') {
    const body = sent<DeleteBlocksInRangeBody>(await safeJson(req));
    const startFind = String(body?.startFind ?? '');
    const endFind = String(body?.endFind ?? '');
    if (startFind.length === 0 || endFind.length === 0) {
      return j(400, { error: 'startFind and endFind are required' });
    }
    const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
      docStore.docEdits.deleteBlocksInRange(docId, {
        startFind,
        endFind,
        contextBefore: body?.contextBefore ? String(body.contextBefore) : undefined,
        contextAfter: body?.contextAfter ? String(body.contextAfter) : undefined,
        startOccurrence:
          typeof body?.startOccurrence === 'number' ? Number(body.startOccurrence) : undefined,
        endOccurrence:
          typeof body?.endOccurrence === 'number' ? Number(body.endOccurrence) : undefined,
      }),
    );
    return res.ok ? j(200, res) : j(409, res);
  }
  if (rest === 'delete_section' && req.method === 'POST') {
    const body = sent<DeleteSectionBody>(await safeJson(req));
    const heading = String(body?.heading ?? '');
    if (heading.length === 0) return j(400, { error: 'heading is required' });
    const res = docStore.docEdits.guardScopedEdit(docId, scopedEditGuard(body, authorFor), () =>
      docStore.docEdits.deleteSection(docId, {
        heading,
        level: typeof body?.level === 'number' ? Number(body.level) : undefined,
        occurrence: typeof body?.occurrence === 'number' ? Number(body.occurrence) : undefined,
      }),
    );
    return res.ok ? j(200, res) : j(409, res);
  }
  return undefined;
}

/**
 * Why a board's lead may not rewrite this doc, or null. The lead scope
 * (`middleware/lead-scope.ts`) already holds the doc to the lead's board,
 * but a doc there may be bound to a file of the owner's outside every root
 * the lead can write, which the write-back would then write as the owner. So
 * a task's description and a doc bound to no file are open; a bound doc
 * only when its file is under one of that board's roots and the contained
 * calls are there to write it (`tree-fs.ts`).
 */
function leadRewriteRefusal(
  ctx: DocRoutesContext,
  rq: DocResourceRouteRequest,
  board: string,
): string | null {
  if (taskIdOfBodyDoc(rq.docId)) return null;
  const path = ctx.docStore.boundPathOf(rq.docId) ?? rq.doc.meta.sourceUrl;
  if (path === undefined) return null;
  if (treeFsMode() !== 'contained')
    return 'A lead may rewrite a file-backed doc only where the contained file calls are.';
  if (!ctx.leadWritable(board, path))
    return 'A lead may rewrite a file-backed doc only when its file is under one of its board’s folders.';
  return null;
}
