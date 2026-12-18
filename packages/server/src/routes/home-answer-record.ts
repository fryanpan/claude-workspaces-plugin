/**
 * Record an answer that reached `routes/home-answer.ts` signed, through the
 * handlers a press on the board itself reaches: the ticket item's answer
 * route and the thread's. So every side effect is theirs and there is no
 * second way to write an answer: the stamp, the reply, the events that wake
 * the asking agent, and the check for questions left open.
 *
 * Those handlers read a request and what admission proved about it. This file
 * builds that request. It is never sent anywhere: the signature is the proof
 * that the owner pressed, so what is stated here is that the owner is
 * signed in and is on this server's own page.
 */
import type { HomeAnswerClaims } from '../auth/home-answer-signature.ts';
import type { CrossReviewItem } from '../cross-review-queue.ts';
import type { Recorded } from '../home-remote-answers.ts';
import { type IdentityRecord, userForIdentity } from '../identities.ts';
import type { AnswerProofInputs } from '../review-items/answer-proof.ts';
import type { BoardWorkspace } from '../tasks.ts';
import type { DocRoutesContext } from './docs-routes-context.ts';
import { handleDocResourceRoutes } from './docs.ts';
import type { TaskRoutesContext } from './task-routes-context.ts';
import { handleTaskRoutes } from './tasks.ts';

export interface RecordAnswerDeps {
  docs: DocRoutesContext;
  tasks: TaskRoutesContext;
  /** The board's owner, or null when the roster does not hold them. */
  owner: () => IdentityRecord | null;
  board: (workspaceId: string) => BoardWorkspace | undefined;
  /** Load the doc a thread item is on before the handler asks for it. */
  prewarm: (docId: string) => Promise<void>;
  origin: string;
}

/** The address of the item's own answer route, under its board, and the body
 *  that route reads. */
export function answerCall(
  item: CrossReviewItem,
  claims: Pick<HomeAnswerClaims, 'text' | 'optionId'>,
): { rest: string; body: Record<string, unknown>; docId?: string } {
  const { text, optionId } = claims;
  if (item.kind === 'task-review') {
    const rest = `tasks/${encodeURIComponent(item.taskId)}/review-items/${encodeURIComponent(item.reviewItemId)}/answer`;
    return { rest, body: { text, ...(optionId !== undefined ? { answeredWith: optionId } : {}) } };
  }
  const thread = `docs/${encodeURIComponent(item.docId)}/threads/${encodeURIComponent(item.threadId)}`;
  // With no declared item on the thread, the answer is a reply to the comment
  // that asked, as it is from the board.
  if (!item.review) return { rest: `${thread}/comments`, body: { text }, docId: item.docId };
  return {
    rest: `${thread}/answer`,
    body: { text, commentId: item.commentId, ...(optionId !== undefined ? { optionId } : {}) },
    docId: item.docId,
  };
}

/** The answer recorded, or null when the item's own route refused it. */
export async function recordHomeAnswer(
  deps: RecordAnswerDeps,
  item: CrossReviewItem,
  claims: Pick<HomeAnswerClaims, 'text' | 'optionId'>,
): Promise<Recorded | null> {
  const owner = deps.owner();
  const board = deps.board(item.workspaceId);
  if (!owner || !board) return null;
  const author = userForIdentity(owner);
  const { rest, body, docId } = answerCall(item, claims);
  if (docId) await deps.prewarm(docId);
  const pathname = `/workspaces/${encodeURIComponent(item.workspaceId)}/${rest}`;
  const url = new URL(pathname, deps.origin);
  const req = new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: deps.origin,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ ...body, author }),
  });
  const provenIdentityFor = () => owner;
  const requestOriginFor = () => deps.origin;
  const answerProof: AnswerProofInputs = {
    req,
    provenIdentityFor,
    widgetIdentity: null,
    requestOrigin: requestOriginFor,
  };
  const common = {
    scope: { workspaceId: item.workspaceId, rest, board },
    req,
    url,
    pathname,
    visitor: null,
    authorFor: () => author,
    refuseCategoryAuthor: () => Response.json({ error: 'category-author' }, { status: 400 }),
    requireOwner: () => null,
    roleFor: () => 'owner' as const,
    provenIdentityFor,
    requestOriginFor,
    answerProof,
  };
  const res =
    item.kind === 'task-review'
      ? await handleTaskRoutes(deps.tasks, common)
      : await handleDocResourceRoutes(deps.docs, {
          ...common,
          refuseBelow: () => null,
          metaFor: (meta) => Object.fromEntries(Object.entries(meta)),
          withTaskChips: (_docId, thread) => thread,
        });
  if (!res || res.status !== 200) {
    console.error(`[home-answer] ${item.key}: not recorded (status ${res?.status ?? 'none'}).`);
    return null;
  }
  const said = (await res.json()) as { asked?: unknown; openParts?: unknown };
  if (said.asked === true) return 'asked';
  return Array.isArray(said.openParts) && said.openParts.length > 0 ? 'partial' : 'answered';
}
