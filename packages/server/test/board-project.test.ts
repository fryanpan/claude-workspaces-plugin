import { afterEach, describe, expect, it } from 'bun:test';
import { createBoardProject } from '../src/board-project.ts';
import { MountStore } from '../src/mount-store.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('createBoardProject', () => {
  it('finds no project for a board with no docs, and none for a board that does not exist', () => {
    s = wiringStores('board-project');
    const project = createBoardProject({
      taskStore: s.taskStore,
      docStore: s.docStore,
      mountStore: new MountStore(s.dataDir, s.docStore.repos),
      requestAddress: () => '127.0.0.1',
    });
    const board = s.taskStore.createWorkspace('Harborlight');
    expect(project.meetingHomeFor(board.id)).toBeNull();
    expect(project.meetingHomeFor('w-gone')).toBeNull();
    const brief = project.mountsBriefFor(board.id, new Request('http://127.0.0.1/'));
    expect(brief).toEqual(project.mountsBriefFor('w-gone', new Request('http://x/')));
  });
});
