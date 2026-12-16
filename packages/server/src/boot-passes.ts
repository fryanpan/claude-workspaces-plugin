/**
 * The passes a server runs once at start, each idempotent and each unable to
 * stop a board coming up: filing attachment sets that predate filing, filing
 * the owner's done-when review items, and moving rows off the removed
 * `parked` state.
 *
 * Lifted verbatim out of `createServer`, which calls each from the position
 * its block held.
 */
import type { User } from '@claude-workspaces/core';
import { backfillAttachmentFiling } from './attachment-backfill.ts';
import type { DocStore } from './doc-store.ts';
import {
  PARK_MIGRATION_ACTOR,
  type ParkMigrationResult,
  migrateParkedRows,
} from './park-migration.ts';
import { parkNoteText } from './park-note.ts';
import { gateOwnerItems } from './review-items/done-when-owner.ts';
import { type TaskProjection, taskBodyDocId } from './task-projection.ts';
import type { TaskStore } from './tasks.ts';

/** File every unfiled attachment set onto a workspace. Runs synchronously. */
export function backfillAttachmentsAtBoot(ctx: {
  docStore: DocStore;
  taskStore: TaskStore;
  fileUnderBoardWorkspace: Parameters<typeof backfillAttachmentFiling>[0]['file'];
}): void {
  const { docStore, taskStore, fileUnderBoardWorkspace } = ctx;
  /**
   * File every attachment set that predates `fileUnderBoardWorkspace` onto a
   * workspace, once per boot and never twice. See attachment-backfill.ts for
   * why this is needed and why it is safe to re-run; the short version is that
   * 20 of the 23 sets in the live data dir were created before filing existed,
   * and a set with no workspace has no address under `/workspaces/<id>/…`.
   */
  const runAttachmentBackfill = (): void => {
    const res = backfillAttachmentFiling({
      docs: () => docStore.list(),
      isFiled: (attachmentId) => taskStore.workspaceOfDoc(attachmentId) !== null,
      file: (attachmentId) => fileUnderBoardWorkspace(attachmentId),
    });
    if (res.filed.length > 0) {
      console.log(
        `[attachments] filed ${res.filed.length} previously unfiled attachment set(s) or doc(s) onto a workspace:`,
        res.filed.map((r) => `${r.attachmentId}→${r.workspaceId}`).join(', '),
      );
    }
    if (res.failed.length > 0) {
      console.error(
        `[attachments] could not file: ${res.failed.join(', ')} (will retry next boot)`,
      );
    }
  };
  runAttachmentBackfill();
}

type OwnerItemGate = Parameters<typeof gateOwnerItems>[3];

/** File the owner's done-when review items, then judge them unawaited. */
export function syncOwnerItemsAtBoot(ctx: {
  taskStore: TaskStore;
  judgeReviewItem: OwnerItemGate['judgeReviewItem'];
  announceTaskReview: OwnerItemGate['announceTaskReview'];
}): void {
  const { taskStore, judgeReviewItem, announceTaskReview } = ctx;
  // Done-when lines already marked for the owner before their review items
  // existed get one each. Idempotent by construction — a line with an open
  // item gets nothing — so every start runs it and a second start files none.
  // What it filed or revised goes through the quality gate like any filing,
  // fired without awaiting: a board must come up while a judge is slow.
  try {
    const owner = taskStore.syncOwnerItemsEverywhere();
    if (owner.filed + owner.withdrawn + owner.revised > 0) {
      console.log(
        `[tasks] owner done-when lines: filed ${owner.filed} review item(s), withdrew ${owner.withdrawn}, revised ${owner.revised}`,
      );
    }
    void (async () => {
      for (const { taskId, reviewItemIds } of owner.toJudge) {
        await gateOwnerItems(taskId, reviewItemIds, undefined, {
          getTask: (id) => taskStore.getTask(id),
          judgeReviewItem,
          announceTaskReview,
        });
      }
    })().catch((err) => console.error('[tasks] judging owner done-when items failed:', err));
  } catch (err) {
    console.error('[tasks] owner done-when review items failed:', err);
  }
}

/** Start the parked-to-triage pass; the promise is the handle's to await. */
export function startParkMigration(ctx: {
  taskStore: TaskStore;
  taskProjection: TaskProjection;
  docStore: DocStore;
}): Promise<ParkMigrationResult> {
  const { taskStore, taskProjection, docStore } = ctx;
  // Rows still carrying the removed `parked` state come onto the new spelling
  // for it here — triage, plus a comment holding the date and the reason. See
  // park-migration.ts for why the comment is written before the fields are
  // cleared, and why that makes the pass idempotent.
  //
  // Fired without awaiting and with its own catch: a board that cannot write
  // one comment must still come up. Nothing downstream reads its result, and
  // an unmigrated row simply stays parked until the next start.
  const parkMigration = migrateParkedRows({
    store: taskStore,
    note: (fields, from) =>
      parkNoteText({
        ...(fields.parkedUntil !== undefined ? { until: fields.parkedUntil } : {}),
        ...(fields.parkedReason !== undefined ? { reason: fields.parkedReason } : {}),
        ...(from !== 'triage' ? { from } : {}),
        migrated: true,
      }),
    comment: async (task, text) => {
      taskProjection.ensureTaskBody(task);
      const posted = await docStore.postComment(
        taskBodyDocId(task.id),
        null,
        { ...PARK_MIGRATION_ACTOR, kind: 'known' } as unknown as User,
        text,
        { kind: 'subject' },
        { generate: false },
      );
      return posted !== null;
    },
  })
    .then((res) => {
      if (res.migrated.length > 0) {
        console.log(`[tasks] parked → triage: migrated ${res.migrated.length} row(s)`);
      }
      for (const s of res.skipped) {
        console.error(`[tasks] parked → triage: left ${s.taskId} alone — ${s.reason}`);
      }
      return res;
    })
    .catch((err): ParkMigrationResult => {
      console.error('[tasks] parked → triage migration failed:', err);
      return { migrated: [], skipped: [] };
    });
  return parkMigration;
}
