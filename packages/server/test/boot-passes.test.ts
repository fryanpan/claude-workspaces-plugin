import { afterEach, describe, expect, it } from 'bun:test';
import {
  backfillAttachmentsAtBoot,
  startParkMigration,
  syncOwnerItemsAtBoot,
} from '../src/boot-passes.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('boot passes', () => {
  it('file nothing, judge nothing and migrate nothing on an empty data dir', async () => {
    s = wiringStores('boot-passes');
    const filed: string[] = [];
    backfillAttachmentsAtBoot({
      docStore: s.docStore,
      taskStore: s.taskStore,
      fileUnderBoardWorkspace: (attachmentId) => {
        filed.push(attachmentId);
        return 'w-unused';
      },
    });
    expect(filed).toEqual([]);

    const judged: string[] = [];
    syncOwnerItemsAtBoot({
      taskStore: s.taskStore,
      judgeReviewItem: async (_task, item) => {
        judged.push(item.id);
        return { held: false, item };
      },
      announceTaskReview: () => {},
    });
    expect(judged).toEqual([]);

    expect(await startParkMigration(s)).toEqual({ migrated: [], skipped: [] });
  });

  it('lets the board come up when the owner-item sync throws', () => {
    s = wiringStores('boot-passes');
    const judged: string[] = [];
    s.taskStore.syncOwnerItemsEverywhere = () => {
      throw new Error('Riverbend sidecar unreadable');
    };
    expect(() =>
      syncOwnerItemsAtBoot({
        taskStore: s?.taskStore ?? (null as never),
        judgeReviewItem: async (_task, item) => {
          judged.push(item.id);
          return { held: false, item };
        },
        announceTaskReview: () => {},
      }),
    ).not.toThrow();
    expect(judged).toEqual([]);
  });
});
