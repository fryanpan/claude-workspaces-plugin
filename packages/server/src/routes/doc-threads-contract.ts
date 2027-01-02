/**
 * The contract for a doc's thread routes the MCP calls (`route-contract.ts`
 * says what a contract is). The routes are served by `doc-threads-routes.ts`,
 * `doc-thread-linked-item.ts` (linked-items) and `docs.ts` (promote), and
 * each branch reads its body as the type declared here.
 *
 * A field typed `unknown` is one the server parses and refuses itself
 * (an author, a review payload), so the contract names it without
 * constraining its shape.
 */
import type { Thread } from '@claude-workspaces/core';
import type { Task } from '@claude-workspaces/core/task-wire';
import { Hono } from 'hono';
import type { HeldFields } from '../review-gate-types.ts';
import { answers, contractOnly, json, query } from './route-contract.ts';

/** The two fields every scoped edit's guard reads (`scopedEditGuard`). */
export interface ScopedEditFields {
  author?: unknown;
  confirmOverwriteHumanEdits?: boolean;
}

export interface ThreadCommentBody {
  author?: unknown;
  text: string;
  /** The same on every send of one reply, so a repeat is stored once. */
  requestId?: string;
  review?: unknown;
  to?: unknown;
}
export interface ThreadAnswerBody {
  author?: unknown;
  commentId: string;
  text?: string;
  optionId?: string;
}
export interface ThreadEditCommentBody {
  author?: unknown;
  commentId: string;
  text: string;
  reason?: string;
  voice?: unknown;
}
export interface ThreadReviseBody {
  author?: unknown;
  commentId: string;
  headline?: string;
  detail?: string;
  options?: unknown;
  excerpt?: unknown;
  lessSpecific?: unknown;
  revisedRange?: unknown;
}
export interface ThreadWithdrawBody {
  author?: unknown;
  commentId: string;
  reason?: string;
}
export interface ThreadAuthorBody {
  author?: unknown;
}
export interface ThreadProgressBody {
  author?: unknown;
  state: 'working' | 'done' | 'open';
  /** With `working`: how long the agent expects the work to take. The
   *  thread is judged against this instead of two minutes
   *  (`slow-comments.ts`). Whole minutes, 1 to 1440. */
  estimateMinutes?: number;
}
export interface ThreadSummaryBody {
  force?: boolean;
}
export interface ThreadRewriteRegionBody extends ScopedEditFields {
  replacement: string;
  parseInlineMarks?: boolean;
  suggest?: boolean;
}
export interface ThreadInsertAfterBody extends ScopedEditFields {
  text: string;
}
export interface ThreadInsertBlocksAfterBody extends ScopedEditFields {
  markdown: string;
  placement?: 'after-block' | 'top-level';
}
export interface ThreadLinkedItemBody {
  author?: unknown;
  item: unknown;
  text?: string;
}
export interface ThreadPromoteBody {
  author?: unknown;
  workspaceId?: string;
  quote?: string;
  title?: string;
  body?: string;
  order?: unknown;
  assignee?: string;
  assigneeKind?: 'person' | 'agent';
  needs?: 'action' | 'decision';
  goal?: string;
  dueAt?: number;
  links?: unknown;
  options?: unknown;
}

/** A new thread on the doc's subject (the MCP sends `anchor: subject`). */
export interface ThreadCreateBody {
  author?: unknown;
  text: string;
  anchor: unknown;
  pageEdits?: unknown;
  requestId?: string;
  voice?: unknown;
  review?: unknown;
  to?: unknown;
}
/** A new thread on the text `find` names. */
export interface ThreadByFindBody {
  author?: unknown;
  text: string;
  find: string;
  contextBefore?: string;
  contextAfter?: string;
  occurrence?: number;
  path?: string;
  suggest?: unknown;
  review?: unknown;
  to?: unknown;
}

/** The answers an MCP tool reads fields of. The others stay untyped. */
export type ThreadReviseAnswer = {
  thread: unknown;
  review: unknown;
  url?: string;
} & HeldFields;
export interface ThreadPromoteAnswer {
  task: Task;
  url?: string;
  visibility?: unknown;
  placement: { placed: boolean; goals?: unknown[] };
  ignoredLinks?: unknown[];
  shapeGaps?: unknown;
  /** The new owner will not hear of it, and what to do (`task-assignee-reach.ts`). */
  warning?: string;
}

/** A created thread. Its `thread.id` is what the agent's next call names. */
export type ThreadCreateAnswer = {
  thread: Thread;
  reviewAdvice?: unknown;
  threadUrl?: string;
  url?: string;
  reviewItemId?: string;
} & HeldFields;

const DOC = '/workspaces/:ws/docs/:docId';
const THREAD = `${DOC}/threads/:threadId`;

export const docThreadsContract = new Hono()
  .get(`${DOC}/threads`, query<{ status?: string }>(), contractOnly)
  .post(`${DOC}/threads`, json<ThreadCreateBody>(), answers<ThreadCreateAnswer>())
  .post(`${DOC}/threads/by_find`, json<ThreadByFindBody>(), answers<ThreadCreateAnswer>())
  .get(THREAD, contractOnly)
  .post(`${THREAD}/comments`, json<ThreadCommentBody>(), contractOnly)
  .post(`${THREAD}/answer`, json<ThreadAnswerBody>(), contractOnly)
  .post(`${THREAD}/edit-comment`, json<ThreadEditCommentBody>(), contractOnly)
  .post(`${THREAD}/revise`, json<ThreadReviseBody>(), answers<ThreadReviseAnswer>())
  .post(`${THREAD}/withdraw`, json<ThreadWithdrawBody>(), contractOnly)
  .post(`${THREAD}/withdraw/undo`, json<ThreadWithdrawBody>(), contractOnly)
  .post(`${THREAD}/summary`, json<ThreadSummaryBody>(), contractOnly)
  // The MCP sends these two with no body; a browser's author is read by the
  // handler as `ThreadAuthorBody`.
  .post(`${THREAD}/resolve`, contractOnly)
  .post(`${THREAD}/progress`, json<ThreadProgressBody>(), contractOnly)
  .post(`${THREAD}/reopen`, contractOnly)
  .post(`${THREAD}/rewrite_region`, json<ThreadRewriteRegionBody>(), contractOnly)
  .post(`${THREAD}/insert_after`, json<ThreadInsertAfterBody>(), contractOnly)
  .post(`${THREAD}/insert_blocks_after`, json<ThreadInsertBlocksAfterBody>(), contractOnly)
  .post(`${THREAD}/linked-items`, json<ThreadLinkedItemBody>(), contractOnly)
  .post(`${THREAD}/promote`, json<ThreadPromoteBody>(), answers<ThreadPromoteAnswer>());

export type DocThreadsContract = typeof docThreadsContract;
