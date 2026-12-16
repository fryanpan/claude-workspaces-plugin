import { afterEach, describe, expect, it } from 'bun:test';
import { createAgentSpots } from '../src/agent-spots.ts';
import { createPromptStore } from '../src/prompt-store.ts';
import { interviewDocs } from '../src/spoken-reply/interview-docs.ts';
import { PlanMinutes } from '../src/spoken-reply/plan-minutes.ts';
import { type VoiceWiringContext, wireVoice } from '../src/voice-wiring.ts';
import { type WiringStores, wiringStores } from './wiring-stores.ts';

let s: WiringStores | null = null;
afterEach(() => {
  s?.close();
  s = null;
});

describe('wireVoice', () => {
  it('reads a board’s goals and its lead through the stores it was handed', () => {
    s = wiringStores('voice-wiring');
    const store = s;
    const boardDocIds = (ws: string) => store.taskStore.getWorkspace(ws)?.docIds;
    const voice = wireVoice({
      opts: {},
      dataDir: s.dataDir,
      promptStore: createPromptStore({ dataDir: s.dataDir }),
      taskStore: s.taskStore,
      docStore: s.docStore,
      taskProjection: s.taskProjection,
      sse: s.sse,
      reviewItemsFor: () => [],
      displayNameFor: (agentId) => (agentId === 'riverbend-lead' ? 'Riverbend' : undefined),
      // Neither is reached by a goals read or a lead lookup.
      leadAnswers: {} as VoiceWiringContext['leadAnswers'],
      meetingEars: {} as VoiceWiringContext['meetingEars'],
      planMinutes: new PlanMinutes(interviewDocs(s.docStore, boardDocIds), () => false),
      boardDocIds,
      agentSpots: createAgentSpots({
        boardsForDoc: () => [],
        boardAwareness: () => null,
        listening: () => false,
      }),
    });
    const board = s.taskStore.createWorkspace('Saltmarsh');
    expect(voice.spokenBoard.goals(board.id)).toEqual(
      (s.taskStore.getWorkspace(board.id)?.goals ?? []).map((g) => ({ id: g.id, title: g.title })),
    );
    expect(voice.spokenBoard.reviewQueue?.(board.id)).toEqual([]);
    expect(voice.spokenBoard.reviewQueue?.('w-gone')).toEqual([]);
  });
});
