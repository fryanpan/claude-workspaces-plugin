/**
 * Whether the answer to a held push's review item approves it.
 *
 * `answeredBy` is written by the store only for a person proved by their own
 * sign-in (`review-items/approver.ts`), and an agent id in it never counts.
 */
import { classifyActor } from '../actor-identity.ts';
import type { AccessRole } from '../share/board-access.ts';
import type { TaskStore } from '../tasks.ts';
import { PUSH_APPROVE } from './approval-item.ts';
import { ruleFor } from './policy.ts';
import type { PushRecord } from './records.ts';

export interface ApprovalCheckDeps {
  dataDir: string;
  taskStore: Pick<TaskStore, 'requireOwnerFor'>;
  personAccessOn: (boardId: string, person: { id: string; email?: string }) => AccessRole | null;
}

/** `answeredBy` is written only for a proven person; an agent id never counts. */
export function byPerson(who: { id: string } | undefined): who is { id: string; email?: string } {
  return !!who && classifyActor({ id: who.id, kind: 'person' }) === 'person';
}

/**
 * Why this answer does not approve the push, or null when it does. It must
 * choose Push, carry `answeredBy`, name no agent id, and come from a human
 * member of the push's board who may edit it — its owner when the board
 * reserves the `push` step, or when the push changes `.github/` and the
 * repo's rule does not let editors approve workflow changes. A comment or
 * view member can answer the item, and their Push still sends nothing:
 * publishing code is an edit.
 */
export function approvalRefusal(
  deps: ApprovalCheckDeps,
  record: PushRecord,
  answer: { answeredWith?: string; answeredBy?: { id: string; email?: string } },
): string | null {
  if (answer.answeredWith !== PUSH_APPROVE) return 'the answer did not choose Push';
  const who = answer.answeredBy;
  if (!byPerson(who)) return 'the item was answered by an agent, not a person';
  const access = deps.personAccessOn(record.boardId, who);
  if (access === null) return 'the person who answered is not a member of this board';
  if (access === 'comment' || access === 'view') {
    return `the person who answered has ${access} access, which cannot approve a push`;
  }
  if (access !== 'owner' && deps.taskStore.requireOwnerFor(record.boardId).includes('push')) {
    return "this board reserves pushes for its owner's approval";
  }
  if (access !== 'owner' && workflowNeedsOwner(deps.dataDir, record)) {
    return "this push changes .github/, and only the board's owner may approve a workflow change to this repo";
  }
  return null;
}

/**
 * A held push changes `.github/` and its repo's rule does not say
 * `"workflowApprovers": "editors"`. The rule is read now from this machine's
 * list, or is the one the Mac sent with its verdict. A record held before
 * `github` was recorded counts as changing it, and a repo gone from the list
 * counts as the owner's.
 */
function workflowNeedsOwner(dataDir: string, record: PushRecord): boolean {
  if (record.github && record.github.length === 0) return false;
  if (record.viaProxy) return record.workflowApprovers !== 'editors';
  return ruleFor(dataDir, record.boardId, record.repo)?.workflowApprovers !== 'editors';
}
