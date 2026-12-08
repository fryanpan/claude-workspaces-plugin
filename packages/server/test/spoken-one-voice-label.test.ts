/**
 * One sentence heard by two of the speaker's pages, where one page's judge
 * passes it and the other's turns it down (`addressed.ts`): the lead chat
 * shows it once, as sent and then answered, never as "Not for the agent".
 *
 * The page that does not send has no conversation to show its judge, because
 * every turn it heard was the other page's (`one-voice.ts`), so a short reply
 * reads to it as room talk. The stub judge does exactly that: NOT for a turn
 * with no earlier conversation and no request in it, ADDRESSED otherwise.
 * Two pages, two sockets, a fake clock, and the real lead chat.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeadChat } from '../src/lead-chat/lead-chat.ts';
import { LeadChatLog } from '../src/lead-chat/log.ts';
import type { AddressJudge } from '../src/spoken-reply/addressed.ts';
import type { AgentLine, AgentVoiceFrame } from '../src/spoken-reply/agent-conversation.ts';
import { SpokenReplyRelay, type SpokenWs } from '../src/spoken-reply/relay.ts';
import { AGENT_TURN_PAUSE } from '../src/spoken-reply/session.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { fakeClock } from './meeting-session-harness.ts';
import { waitFor } from './wait-for.ts';

const WS = 'w-1';
const LEAD = 'harborlight-lead';
const MUTE: SpokenVoice = { name: 'mute', async speak() {} };
const ALICE = { id: 'known-alice', name: 'Alice' };
const REQUEST = 'Merge the Saltmarsh PR.';
const REPLY = 'Yes, go ahead.';
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** `hold` delays the verdict named until the promise it returns settles. */
function board(hold: { verdict: 'NOT' | 'ADDRESSED'; until: () => Promise<unknown> } | null) {
  const clock = fakeClock();
  const frames: AgentVoiceFrame[] = [];
  const line: AgentLine = {
    attached: (_ws, id) => (id === LEAD ? { name: 'Harborlight lead' } : undefined),
    deliver: (f) => {
      frames.push(f);
      return 1;
    },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'cw-voice-label-'));
  dirs.push(dataDir);
  let ids = 0;
  const chat = new LeadChat({
    log: new LeadChatLog(dataDir),
    line,
    leadOf: () => ({ agentId: LEAD, name: 'Harborlight lead' }),
    broadcast: () => {},
    newId: () => `lc-${++ids}`,
  });
  const verdicts: string[] = [];
  const judge: AddressJudge = async (_system, user) => {
    const heard = user.split('Speech just heard:\n')[1]?.split('\n')[0] ?? '';
    const verdict = heard === REPLY && !user.includes('Earlier conversation') ? 'NOT' : 'ADDRESSED';
    if (heard === REPLY && hold?.verdict === verdict) await hold.until();
    verdicts.push(verdict);
    return verdict;
  };
  const opened: TranscriptionOpenOpts[] = [];
  let n = 0;
  const relay = new SpokenReplyRelay({
    engines: {
      listener: {
        name: 'fake',
        async open(o) {
          opened.push(o);
          return { send: () => {}, close: async () => {} };
        },
      },
      voices: { 1: MUTE, 2: null },
      gemini: null,
    },
    board: {
      handle: async () => ({ ok: true, route: 'fast-path', ack: 'The board answered.' }),
      goalStatus: () => undefined,
      goals: () => [],
    },
    timings: new SpokenTimings(undefined, () => {}),
    parseContext: () => undefined,
    agentLine: line,
    conversationLog: {
      turn: (...a) => chat.voiceTurn(...a),
      replied: (...a) => chat.voiceReply(...a),
    },
    addressJudge: judge,
    newId: () => `vt-${++n}`,
    every: () => () => {},
    log: () => {},
    now: clock.now,
    timers: clock.timers,
  });

  async function page() {
    const sent: Array<Record<string, unknown>> = [];
    const ws: SpokenWs = {
      data: { workspaceId: WS, ownerProven: true, author: ALICE },
      send: (p) => {
        if (typeof p === 'string') sent.push(JSON.parse(p) as Record<string, unknown>);
      },
    };
    relay.onOpen(ws);
    const listen = async () => {
      const before = opened.length;
      relay.onText(ws, JSON.stringify({ type: 'start', setup: 1, mode: 'tap', agent: LEAD }));
      await waitFor(() => opened.length === before + 1, { describe: 'listener opened' });
      const ears = opened[before];
      if (!ears) throw new Error('no listener');
      return (text: string) => ears.onTurn({ turn: 0, text, final: true });
    };
    const replies = () => sent.filter((m) => m.type === 'reply');
    const passedOn = () => sent.filter((m) => m.type === 'passed-on').length;
    return { listen, replies, passedOn };
  }

  /** Both pages hear the request, the doc page sends it, then both hear the
   *  short reply to it. */
  async function talk() {
    const doc = await page();
    const app = await page();
    const docHears = await doc.listen();
    const appHears = await app.listen();
    docHears(REQUEST);
    appHears(REQUEST);
    clock.advanceTo(AGENT_TURN_PAUSE.finishedMs + 1);
    await waitFor(() => doc.replies().length === 1 && app.replies().length === 1, {
      describe: 'both pages settled the request',
    });
    clock.advanceTo(6_000);
    const docNext = await doc.listen();
    const appNext = await app.listen();
    docNext(REPLY);
    appNext(REPLY);
    clock.advanceTo(6_000 + AGENT_TURN_PAUSE.finishedMs + 1);
    await waitFor(() => doc.replies().length === 2 && app.replies().length === 2, {
      describe: 'both pages settled the reply',
    });
    return { doc, app };
  }

  const rows = () =>
    chat
      .snapshot(WS)
      .messages.filter((m) => m.role === 'person')
      .map((m) => [m.text, m.state]);
  return { frames, relay, talk, rows, verdicts, chat };
}

describe('a sentence one page sends and another page’s judge turns down', () => {
  it('sent first: one row, sent then answered, and the other page shows nothing', async () => {
    let b: ReturnType<typeof board> | null = null;
    b = board({
      verdict: 'NOT',
      until: () => waitFor(() => b?.frames.length === 2, { describe: 'the reply was sent' }),
    });
    const { app } = await b.talk();
    expect(b.verdicts).toContain('NOT');
    expect(b.frames.map((f) => f.transcript)).toEqual([REQUEST, REPLY]);
    expect(b.rows()).toEqual([
      [REQUEST, 'sent'],
      [REPLY, 'sent'],
    ]);
    // The page whose judge turned it down is told it was an echo, not
    // "not for the agent".
    expect(app.replies().at(-1)?.route).toBe('echo');
    expect(app.passedOn()).toBe(0);
    const queueId = b.frames[1]?.queueId ?? '';
    expect(b.relay.answerRequest(WS, queueId, 'Merging now.', undefined, LEAD)).toBe(true);
    await waitFor(() => b?.rows().at(-1)?.[1] === 'answered', { describe: 'answered' });
    expect(b.rows()).toEqual([
      [REQUEST, 'sent'],
      [REPLY, 'answered'],
    ]);
  });

  it('turned down first: the row becomes the sent one, and is answered', async () => {
    let b: ReturnType<typeof board> | null = null;
    b = board({
      verdict: 'ADDRESSED',
      until: () =>
        waitFor(() => b?.chat.snapshot(WS).messages.some((m) => m.state === 'not-for-agent'), {
          describe: 'the turned-down row was written',
        }),
    });
    const { doc, app } = await b.talk();
    // The page that turned it down said "not for the agent" first, and is
    // then told the other page sent it, so it takes that back.
    expect(app.replies().at(-1)?.route).toBe('not-addressed');
    expect(app.passedOn()).toBe(1);
    expect(doc.passedOn()).toBe(0);
    expect(b.frames.map((f) => f.transcript)).toEqual([REQUEST, REPLY]);
    expect(b.rows()).toEqual([
      [REQUEST, 'sent'],
      [REPLY, 'sent'],
    ]);
    const queueId = b.frames[1]?.queueId ?? '';
    expect(b.relay.answerRequest(WS, queueId, 'Merging now.', undefined, LEAD)).toBe(true);
    await waitFor(() => b?.rows().at(-1)?.[1] === 'answered', { describe: 'answered' });
    // The next message the lead is handed carries the sentence once.
    const typed = b.chat.post(WS, ALICE, 'And the Riverbend one?');
    expect(typed.ok).toBe(true);
    expect(b.frames.at(-1)?.conversation.filter((t) => t.text === REPLY)).toHaveLength(1);
  });
});
