/**
 * `POST /workspaces/:ws/docs/:docId/held/release` — an editor releases the
 * comments a commenter's level held on this doc (`held-threads.ts`), so the
 * doc's agents can read them.
 *
 * Releasing is a person's judgement that the words are fit for an agent to
 * act on, so the releaser must be a PERSON this request proved — the same
 * proof an answer needs (`answer-proof.ts`). An agent cannot read held words,
 * and must not be able to release what it has not read. Edit level is the
 * admission gate's (`route-role-rules.ts`) and `docWriteNeed`'s.
 */
import { answersAsPerson, unprovenPersonAnswer } from '../review-items/answer-proof.ts';
import type { ThreadAuthorBody } from './doc-threads-contract.ts';
import type { DocResourceRouteRequest, DocRoutesContext } from './docs-routes-context.ts';
import { sent } from './route-contract.ts';

export async function handleDocHeldRoute(
  ctx: DocRoutesContext,
  rq: DocResourceRouteRequest,
): Promise<Response | undefined> {
  if (rq.rest !== 'held/release' || rq.req.method !== 'POST') return undefined;
  const { docStore, j, safeJson } = ctx;
  const body = sent<ThreadAuthorBody>(await safeJson(rq.req));
  const user = rq.authorFor(body?.author);
  if (!user || !answersAsPerson(user) || unprovenPersonAnswer(user, rq.answerProof)) {
    return j(403, {
      error: 'person-proof-required',
      message: 'held comments are released by a person from their own signed-in page',
    });
  }
  const released = docStore.docThreads.release(rq.docId, user);
  if (!released) return j(404, { error: 'doc not found' });
  return j(200, { released: released.comments, threadIds: released.threadIds });
}
