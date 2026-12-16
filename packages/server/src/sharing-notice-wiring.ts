import { confirmGrantFolder } from './doc-components-agent.ts';
import type { DocStore } from './doc-store.ts';
import type { createReviewGate } from './review-gate.ts';
/**
 * The owner's notice when the master sharing switch goes off, and the access
 * proposals an agent's share call files for the owner to approve.
 *
 * Lifted verbatim out of `createServer`, which composes both. The step that
 * turns sharing back on from the notice's card stays there, because it runs
 * the share route's own flip.
 */
import { AccessProposals } from './share/access-proposals.ts';
import type { ShareLinks } from './share/share-links.ts';
import type { SharingGate } from './share/sharing-gate.ts';
import { SHARING_NOTICE_ACTOR, SharingNotice } from './sharing-notice.ts';
import { boundFiles } from './slow-fs.ts';
import type { TaskProjection } from './task-projection.ts';
import type { TaskStore } from './tasks.ts';

type ReviewGate = ReturnType<typeof createReviewGate>;
type AccessProposalsDeps = ConstructorParameters<typeof AccessProposals>[0];

export interface SharingNoticeContext {
  dataDir: string;
  defaultBoardWorkspaceId: () => string;
  isBoardLive: (workspaceId: string) => boolean;
  ownerNoticeFallbacks: () => string[];
  taskStore: TaskStore;
  taskProjection: TaskProjection;
  judgeReviewItem: ReviewGate['judgeReviewItem'];
  announceTaskReview: ReviewGate['announceTaskReview'];
  /** The colour an author with no colour of its own is drawn in. */
  anonymousColor: string;
}

export function wireSharingNotice(ctx: SharingNoticeContext): SharingNotice {
  const {
    dataDir,
    defaultBoardWorkspaceId,
    isBoardLive,
    ownerNoticeFallbacks,
    taskStore,
    taskProjection,
    judgeReviewItem,
    announceTaskReview,
    anonymousColor,
  } = ctx;
  // The owner's notice when the master sharing switch goes off: one decision
  // on the catch-all board, filed by the server and judged like any other
  // item (sharing-notice.ts). Its "Turn back on" answer flips the switch
  // through the route's own path, below.
  const sharingNoticeActor = {
    id: SHARING_NOTICE_ACTOR.id,
    name: SHARING_NOTICE_ACTOR.name,
    kind: SHARING_NOTICE_ACTOR.kind,
  };
  const sharingNotice = new SharingNotice({
    dataDir,
    boardId: defaultBoardWorkspaceId,
    isBoardLive,
    fallbackBoards: ownerNoticeFallbacks,
    getTask: (taskId) => taskStore.getTask(taskId),
    createTask: (workspaceId, taskOpts) => taskStore.createTask(workspaceId, taskOpts),
    addAccessReviewItem: (taskId, change, why, o) =>
      taskStore.addAccessReviewItem(taskId, change, why, o),
    withdrawReviewItem: (taskId, itemId, o) => taskStore.withdrawReviewItem(taskId, itemId, o),
    refresh: (taskId) => {
      const task = taskStore.getTask(taskId);
      if (task) taskProjection.refreshTask(task);
    },
    gate: async (taskId, itemId) => {
      const task = taskStore.getTask(taskId);
      const item = taskStore.listReviewItems(taskId).find((i) => i.id === itemId);
      if (!task || !item) return;
      const verdict = await judgeReviewItem(task, item, sharingNoticeActor);
      if (verdict.held) {
        console.error(
          `[sharing] owner notice held by the review gate item=${itemId}: ${verdict.reason}`,
        );
        // Filed whatever the gate says (the lead's decision, 23 September):
        // the gate exists to hold agent-written asks, this card is a fixed
        // template, and a security notice the owner never sees is worse than
        // one the gate dislikes. A held item is off the owner's queue, so the
        // hold is recorded as passed, with the gate's words kept beside it.
        const reason = verdict.reason ?? '';
        taskStore.recordReviewJudgement(
          taskId,
          itemId,
          {
            at: Date.now(),
            verdict: 'ok',
            reason: `Filed by the server whatever the gate says. The gate held it: ${reason}`,
            heldFor: [reason],
          },
          { actor: sharingNoticeActor },
        );
        taskProjection.refreshTask(taskStore.getTask(taskId) ?? task);
      }
      const stored = taskStore.listReviewItems(taskId).find((i) => i.id === itemId);
      announceTaskReview(taskStore.getTask(taskId) ?? task, stored ?? verdict.item, {
        id: sharingNoticeActor.id,
        name: sharingNoticeActor.name,
        kind: 'known',
        color: anonymousColor,
      });
    },
  });
  return sharingNotice;
}

export interface AccessProposalsContext {
  taskStore: TaskStore;
  shareLinks: ShareLinks;
  shareLinkBaseHost: AccessProposalsDeps['shareLinkBaseHost'];
  sharingGate: SharingGate;
  /** Turn the master switch on from the notice's card. */
  turnSharingOnFromCard: AccessProposalsDeps['setSharingOn'];
  taskProjection: TaskProjection;
  announceTaskReview: ReviewGate['announceTaskReview'];
  docStore: DocStore;
  pageNudges: { accessChanged: AccessProposalsDeps['onChanged'] };
}

export function createAccessProposals(ctx: AccessProposalsContext): AccessProposals {
  const {
    taskStore,
    shareLinks,
    shareLinkBaseHost,
    sharingGate,
    turnSharingOnFromCard,
    taskProjection,
    announceTaskReview,
    docStore,
    pageNudges,
  } = ctx;
  // An agent's share call that would let somebody new in files a proposal;
  // only the owner's Approve applies it (share/access-proposals.ts).
  const accessProposals = new AccessProposals({
    taskStore,
    shareLinks,
    shareLinkBaseHost,
    isBoardLocked: (workspaceId) => sharingGate.isBoardLocked(workspaceId),
    setBoardEnabled: (workspaceId) => sharingGate.setBoardEnabled(workspaceId, true),
    setBoardUnlocked: (workspaceId) => sharingGate.setBoardLocked(workspaceId, false),
    setSharingOn: turnSharingOnFromCard,
    announce: (task, item, author) => {
      taskProjection.refreshTask(task);
      announceTaskReview(task, item, author);
    },
    grantComponentFolder: (folder, by) => {
      const ok = confirmGrantFolder(folder, boundFiles.guards);
      if (!ok.ok) return ok;
      try {
        docStore.componentGrants.grant(folder, by);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    onChanged: pageNudges.accessChanged,
  });
  return accessProposals;
}
