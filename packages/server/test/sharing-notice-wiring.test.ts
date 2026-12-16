import { afterEach, describe, expect, it } from 'bun:test';
import { ShareLinks } from '../src/share/share-links.ts';
import { SharingGate } from '../src/share/sharing-gate.ts';
import { createAccessProposals, wireSharingNotice } from '../src/sharing-notice-wiring.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('sharing notice wiring', () => {
  it('builds a notice with no open card and a proposal list with no rows', () => {
    s = wiringStores('sharing-notice-wiring');
    const board = s.taskStore.createWorkspace('Harborlight');
    const notice = wireSharingNotice({
      dataDir: s.dataDir,
      defaultBoardWorkspaceId: () => board.id,
      isBoardLive: (id) => id === board.id,
      ownerNoticeFallbacks: () => [],
      taskStore: s.taskStore,
      taskProjection: s.taskProjection,
      judgeReviewItem: async (_task, item) => ({ held: false, item }),
      announceTaskReview: () => {},
      anonymousColor: '#8a8a8a',
    });
    expect(notice.openCard()).toBeUndefined();

    const turnedOn: string[] = [];
    const proposals = createAccessProposals({
      taskStore: s.taskStore,
      shareLinks: new ShareLinks({ dataDir: s.dataDir }),
      shareLinkBaseHost: '',
      sharingGate: new SharingGate({ dataDir: s.dataDir }),
      turnSharingOnFromCard: (by) => {
        turnedOn.push(by);
        return { ok: true };
      },
      taskProjection: s.taskProjection,
      announceTaskReview: () => {},
      docStore: s.docStore,
      pageNudges: { accessChanged: () => {} },
    });
    expect(proposals.rows([board.id])).toEqual([]);
    expect(turnedOn).toEqual([]);
  });
});
