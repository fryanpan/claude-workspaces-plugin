/**
 * Which boards hold a member of a collection — the lookup
 * `middleware/workspace-scope.ts` runs for every canonical
 * `/workspaces/<id>/<collection>/<memberId>` request.
 *
 * Lifted verbatim out of `createServer`, which composes it.
 */
import { parseThreadReviewItemId } from '@claude-workspaces/core';
import { BOARD_FEEDBACK_DOC_ID } from './doc-ids.ts';
import type { DocStore } from './doc-store.ts';
import { readArchiveManifest, readDocArchiveManifest } from './review-archive.ts';
import { taskIdOfBodyDoc } from './task-row.ts';
import type { TaskStore } from './tasks.ts';

export interface WorkspacesOfMemberContext {
  taskStore: TaskStore;
  docStore: DocStore;
  dataDir: string;
  /** The share guard's own resolver: the boards an attachment is linked to. */
  shareWorkspacesOf: (docId: string) => string[];
  /** The board a doc is addressed under, or null. */
  resolveWorkspaceForDoc: (docId: string) => string | null;
}

export function createWorkspacesOfMember(
  ctx: WorkspacesOfMemberContext,
): (collection: string, memberId: string) => readonly string[] {
  const { taskStore, docStore, dataDir, shareWorkspacesOf, resolveWorkspaceForDoc } = ctx;
  /**
   * Which boards hold this member, addressed through this collection — the
   * one lookup `middleware/workspace-scope.ts` runs for every canonical
   * `/workspaces/<id>/<collection>/<memberId>` request, and therefore the one
   * place the mapping from a collection to the store that answers for it is
   * written down.
   *
   * FOUR id spaces behind seven collections, and they are genuinely not one
   * space, which is why the middleware asks with the collection rather than
   * guessing from the shape of an id:
   *
   *   goals, tasks, dispatches   a ROW, in the store's own `workspaceId`
   *                              field. A dispatch is keyed BY its task id,
   *                              so it is the same question asked of the same
   *                              row — closing a dispatch on a task another
   *                              board holds is refused by the row, and there
   *                              is no separate dispatch-to-board record for
   *                              the two to disagree about.
   *   docs, mockups, reviews     an ATTACHMENT, which is LINKED to boards and
   *                              genuinely belongs to more than one: its
   *                              review, and the board that review is filed
   *                              on. `shareWorkspacesOf` is the resolver the
   *                              share guard already reads for exactly this
   *                              question, and reading the same one here is
   *                              the point — two membership rules agree the
   *                              day they are written and the one that drifts
   *                              open is a breach.
   *   review-items               a filed ask, which has no board of its own:
   *                              it is carried by a ticket, or derived from a
   *                              doc thread. Both halves answer through the
   *                              row or the doc that carries it.
   *
   * An empty array is the answer for every id nothing holds, and the
   * middleware turns that into the same 404 an unknown board gets — a
   * separate "no such member" would tell a caller which ids are real.
   */
  const workspacesOfMember = (collection: string, memberId: string): readonly string[] => {
    switch (collection) {
      case 'goals':
      case 'tasks': {
        const row =
          taskStore.getGoalRow(memberId)?.workspaceId ?? taskStore.getTask(memberId)?.workspaceId;
        return row === undefined ? [] : [row];
      }
      case 'dispatches': {
        // A dispatch is addressed by the TASK it is on, so its board is that
        // task's board — and a dispatch whose task this store has no record of
        // (soft-deleted, or a stray id) belongs to none. `dispatchesInWorkspace`
        // already drops those from every board view for the same reason, and
        // the registry prunes a record whose worktree has gone, so nothing is
        // stranded by refusing to reach one through a board it is not on.
        const row = taskStore.getTask(memberId)?.workspaceId;
        return row === undefined ? [] : [row];
      }
      case 'docs':
      case 'mockups':
      case 'whiteboards':
      case 'apps':
      case 'attachments': {
        // The board-feedback doc belongs to EVERY board, and that is what it
        // is for: one place feedback about the product lands, reachable from
        // whichever board the person is looking at. It is filed on none of
        // them — it is minted at startup, before any board exists — so the
        // ordinary membership answer is "nowhere", which under the canonical
        // shape would make it unaddressable from the very pages that embed
        // its widget. Named here rather than by filing it on the default
        // board, because filing it there would give it exactly one address
        // and every other board's widget would 404.
        if (memberId === BOARD_FEEDBACK_DOC_ID) {
          return taskStore.listWorkspaces().map((w) => w.id);
        }
        // The two BOARD-OWNED families carry their board in the id itself
        // (`ws:<workspaceId>`, `task:<taskId>`). They are never filed as
        // attachments — the server mints them, the projection writes them —
        // so the attachment resolver below answers "nowhere" for every one
        // of them, which would 404 the board's own ydoc socket and every
        // task body. Reading the id is not trusting it: the workspace still
        // has to be the one in the path, and a `task:` id whose task this
        // store has no record of belongs to no board at all.
        if (memberId.startsWith('ws:')) {
          const owning = memberId.slice('ws:'.length);
          return taskStore.getWorkspace(owning) === undefined ? [] : [owning];
        }
        const bodyOf = taskIdOfBodyDoc(memberId);
        if (bodyOf !== null) {
          // BOTH stores, for the reason the `goals`/`tasks` case above reads
          // them both: a goal band's body doc is spelled `task:<goalId>` too —
          // one id space, two kinds of row — and asking only `getTask` here
          // 404'd every goal description (goal-parity.test.ts caught it).
          const row =
            taskStore.getTask(bodyOf)?.workspaceId ?? taskStore.getGoalRow(bodyOf)?.workspaceId;
          return row === undefined ? [] : [row];
        }
        // Through the doc store's alias table first. A caller NAMES a doc
        // (`create_review_doc('my-plan', …)`) and the server mints the id it
        // actually stores it under, so the name in the URL is very often the
        // alias rather than the canonical id — and every board link is
        // recorded against the canonical one. Asking the membership question
        // about the alias answers "nowhere", which would have made the
        // readable name the product hands out a 404 on its own board.
        //
        // `resolveDocId`, not `get`: this runs on EVERY scoped doc request,
        // before the route does, and `get` activates the binding — hydrating
        // the doc, and putting the membership check at the top of the
        // fast-lane activation table (metrics-route.test.ts caught it there).
        // The question here is only which name this one is; `resolveDocId`
        // answers it off the alias table without making anything resident.
        const canonical = docStore.resolveDocId(memberId);
        const live = shareWorkspacesOf(canonical);
        if (live.length > 0) return live;
        // ARCHIVED, and this fallback is what makes `unarchive` addressable
        // at all. Archiving unlinks the attachment from every board it was
        // on — that is the point of it, a board row pointing at something
        // that no longer loads is a dead end — so the live resolver above
        // answers nothing for exactly the ids the restore verb takes, and
        // without this every `POST …/docs/<id>/unarchive` would be refused
        // by the guard that is meant to protect it.
        //
        // The manifest is the record of where it was, written so that
        // unarchive can put it back; reading it here means "which board may
        // restore this" and "which boards does restoring it return it to"
        // are one answer rather than two that can disagree.
        const manifest =
          readDocArchiveManifest(dataDir, canonical) ?? readArchiveManifest(dataDir, canonical);
        // An ORPHAN — filed on no board and archived from none — has NO
        // address, and that is the answer rather than a gap. Its old one was
        // `/review/<id>`, which named no board and is deleted with the rest of
        // the pre-cutover paths; answering "every board" here would be
        // reinstating that compatibility under another name, and would make
        // this middleware unable to refuse for a whole class of member. The
        // 404 is the prompt to file it, which the caller has to do anyway
        // before handing the link to a person. (`BOARD_FEEDBACK_DOC_ID` above
        // is not this case: it belongs to every board by design.)
        return manifest?.linkedWorkspaces ?? [];
      }
      case 'review-items': {
        // A derived `rt-…` id encodes the doc thread it came from; a minted
        // `r-…` id is found on whichever ticket holds it. A decodable id is a
        // CLAIM — the doc it names is asked for, not assumed — which is the
        // same posture the resolve route takes on the same two families.
        const thread = parseThreadReviewItemId(memberId);
        if (thread) {
          const board = resolveWorkspaceForDoc(thread.docId);
          return board === null ? [] : [board];
        }
        const found = taskStore.findReviewItem(memberId);
        return found === undefined ? [] : [found.workspaceId];
      }
      default:
        return [];
    }
  };
  return workspacesOfMember;
}
