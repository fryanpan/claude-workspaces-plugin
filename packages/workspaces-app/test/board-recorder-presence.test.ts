/**
 * The board page announces its tab's lead-chat recorder token in the
 * presence room (`RECORDER_FIELD`), the token its lead chat records under
 * (`recorder-token.ts`), so a meeting the lead starts (`start_meeting`) can
 * be recorded in the board tab the owner is attending to.
 */
import { RECORDER_FIELD } from '@claude-workspaces/core/workspace-presence';
import { beforeEach, describe, expect, it } from 'vitest';
import { RECORDER_KEY } from '../src/lead-chat/recorder-token.ts';
import { bootTestBoard, resetBoardServer } from './support/board-drive.ts';

beforeEach(() => {
  resetBoardServer();
  sessionStorage.clear();
});

describe('the board in the presence room', () => {
  it("announces this tab's recorder token, as its lead chat stores it", async () => {
    const board = await bootTestBoard();
    const announced = board.sockets.first().awareness.getLocalState()?.[RECORDER_FIELD];
    expect(typeof announced).toBe('string');
    expect(announced).toBe(sessionStorage.getItem(RECORDER_KEY));
  });
});
