/**
 * A spoken request a live agent took gets the server's "On it." within a
 * second, and the agent's own answer still plays after it. An answer that
 * beats the acknowledgement is said alone. Fake engines and, in the first
 * half, a fake clock; nothing reaches a vendor. House fixture names only.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpokenServerMessage } from '@claude-workspaces/core/spoken-reply';
import { type ServerHandle, createServer } from '../src/server.ts';
import { SpokenAnswerer, type SpokenBoard, shapedAnswer } from '../src/spoken-reply/answer.ts';
import { FILLER_CUE_AFTER_MS } from '../src/spoken-reply/filler-cue.ts';
import { HOLD_ACK_AFTER_MS, HOLD_ACK_ROUTE } from '../src/spoken-reply/holding-ack.ts';
import { LEAD_ANSWER_ROUTE } from '../src/spoken-reply/lead-answer.ts';
import type { GateTimers } from '../src/spoken-reply/pause-gate.ts';
import { SpokenSession } from '../src/spoken-reply/session.ts';
import { SpokenTimings } from '../src/spoken-reply/timings.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionEngine, TranscriptionOpenOpts } from '../src/transcribe.ts';
import { AGENT_ACK, ANSWER_VOICE_SINCE } from '../src/voice-quick.ts';
import { type AgentStream, openWorkspaceStream } from './agent-stream.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

/** The voice's first audio has to land inside a second of the request going
 *  out; the timer leaves the rest of that second for the voice to start. */
const ONE_SECOND = 1000;

/** Timers run by hand: each `set` is kept with its delay until fired. */
function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  const timers: GateTimers = {
    set(fn, ms) {
      pending.set(++next, { fn, ms });
      return next;
    },
    clear(h) {
      pending.delete(h as number);
    },
  };
  /** Fire every pending timer set for exactly `ms`. */
  const fire = (ms: number): number => {
    let n = 0;
    for (const [id, t] of [...pending]) {
      if (t.ms !== ms) continue;
      pending.delete(id);
      t.fn();
      n++;
    }
    return n;
  };
  const delays = () => [...pending.values()].map((t) => t.ms);
  return { timers, fire, delays };
}

function rig(route: 'agent' | 'agent-queued' = 'agent') {
  const board: SpokenBoard = {
    async handle() {
      return {
        ok: true,
        route,
        ack: route === 'agent' ? 'On it.' : 'Saved for later.',
        queueId: 'vq-1',
      };
    },
    goalStatus: () => undefined,
    goals: () => [],
  };
  const opened: TranscriptionOpenOpts[] = [];
  const listener: TranscriptionEngine = {
    name: 'fake',
    async open(o) {
      opened.push(o);
      return { send: () => {}, close: async () => {} };
    },
  };
  const said: string[] = [];
  const voice: SpokenVoice = {
    name: 'fake',
    async speak(text, onAudio) {
      said.push(text);
      onAudio(new Uint8Array([1, 0]));
    },
  };
  const clock = fakeTimers();
  const json: SpokenServerMessage[] = [];
  const session = new SpokenSession({
    engines: { listener, voices: { 1: voice, 2: null }, gemini: null },
    answerer: new SpokenAnswerer(board, 'w1'),
    timings: new SpokenTimings(undefined, () => {}),
    provenActor: { id: 'known-alice', name: 'Alice' },
    readOnly: false,
    parseContext: () => undefined,
    timers: clock.timers,
    sendJson: (m) => json.push(m),
    sendAudio: () => {},
  });
  const ask = async (text: string): Promise<void> => {
    const before = opened.length;
    session.onText(JSON.stringify({ type: 'start', setup: 1, mode: 'hold' }));
    await waitFor(() => opened.length > before, { describe: 'listening' });
    opened.at(-1)?.onTurn({ turn: 0, text, final: true });
    session.onText(JSON.stringify({ type: 'end' }));
    await waitFor(() => json.some((m) => m.type === 'reply'), { describe: 'the reply' });
    // The turn has finished answering once the slow-answer cue's timer is
    // cleared: anything armed after the reply is armed by then.
    await waitFor(() => !clock.delays().includes(FILLER_CUE_AFTER_MS), {
      describe: 'the turn answered',
    });
  };
  const lead = (words: string): void =>
    session.sayLead('vq-1', shapedAnswer(words, LEAD_ANSWER_ROUTE));
  return { session, said, json, clock, ask, lead };
}

describe('the holding acknowledgement on one socket', () => {
  it('says "On it." inside a second of the hand-off, and the agent’s answer after it', async () => {
    const r = rig();
    await r.ask('go research ferry fares to Riverbend');
    const reply = r.json.find((m) => m.type === 'reply') as { spoken: string; route: string };
    expect(reply.spoken).toBe('');
    expect(reply.route).toBe('agent');
    expect(HOLD_ACK_AFTER_MS).toBeLessThan(ONE_SECOND);
    expect(r.clock.delays()).toContain(HOLD_ACK_AFTER_MS);
    expect(r.said).toEqual([]);
    expect(r.clock.fire(HOLD_ACK_AFTER_MS)).toBe(1);
    await waitFor(() => r.said.length === 1, { describe: 'the acknowledgement said' });
    expect(r.said).toEqual([AGENT_ACK]);
    expect(r.json.some((m) => m.type === 'reply' && m.route === HOLD_ACK_ROUTE)).toBe(true);
    r.lead('Ferry fares to Riverbend start at twelve dollars.');
    await waitFor(() => r.said.length === 2, { describe: 'the answer said' });
    expect(r.said[1]).toBe('Ferry fares to Riverbend start at twelve dollars.');
  });

  it('an answer that beats the acknowledgement is said alone', async () => {
    const r = rig();
    await r.ask('go research ferry fares to Saltmarsh');
    r.lead('Eight dollars.');
    await waitFor(() => r.said.length === 1, { describe: 'the answer said' });
    // Its timer was cleared: there is nothing left to fire.
    expect(r.clock.fire(HOLD_ACK_AFTER_MS)).toBe(0);
    expect(r.said).toEqual(['Eight dollars.']);
  });

  it('a stop drops it', async () => {
    const r = rig();
    await r.ask('go research ferry fares to Harborlight');
    r.session.onText(JSON.stringify({ type: 'stop' }));
    expect(r.clock.fire(HOLD_ACK_AFTER_MS)).toBe(0);
    expect(r.said).toEqual([]);
  });

  it('is never said for a request saved for an absent agent', async () => {
    const r = rig('agent-queued');
    await r.ask('go research ferry fares to Riverbend');
    expect(r.clock.delays()).not.toContain(HOLD_ACK_AFTER_MS);
  });
});

describe('the holding acknowledgement through the real server', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let boardId = '';
  let leadStream: AgentStream | null = null;
  const opened: TranscriptionOpenOpts[] = [];
  const said: string[] = [];
  const listener: TranscriptionEngine = {
    name: 'fake',
    async open(o) {
      opened.push(o);
      return { send: () => {}, close: async () => {} };
    },
  };
  const voice: SpokenVoice = {
    name: 'fake',
    async speak(text, onAudio) {
      said.push(text);
      onAudio(new Uint8Array(480));
    },
  };
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-holding-ack-'));
    handle = createServer({
      port: 0,
      dataDir,
      spokenReply: { listener, voices: { 1: voice, 2: null }, gemini: null },
    });
    base = `http://127.0.0.1:${handle.port}`;
    const ws = await post('/workspaces', { name: 'Harborlight' });
    boardId = ((await ws.json()) as { workspace: { id: string } }).workspace.id;
    // A live lead that answers nothing until the test says so: busy.
    handle.tasks.attachAgent(boardId, {
      agentId: 'lead',
      runtime: 'claude-code-local',
      pluginVersion: ANSWER_VOICE_SINCE,
    });
    leadStream = await openWorkspaceStream(base, boardId, {}, 'lead');
  });

  afterAll(async () => {
    await leadStream?.close();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('a request to a busy lead hears "On it.", then the lead’s answer', async () => {
    const sock = new WebSocket(
      `ws://127.0.0.1:${handle.port}/workspaces/${boardId}/voice/converse`,
    );
    const frames: Array<{ type: string; route?: string; spoken?: string }> = [];
    sock.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') frames.push(JSON.parse(ev.data));
    });
    await new Promise<void>((resolve, reject) => {
      sock.addEventListener('open', () => resolve());
      sock.addEventListener('error', () => reject(new Error('converse socket refused')));
    });
    sock.send(
      JSON.stringify({
        type: 'start',
        setup: 1,
        mode: 'hold',
        author: { id: 'known-alice', name: 'Alice', kind: 'known' },
      }),
    );
    await waitFor(() => opened.length === 1, { describe: 'listening' });
    opened[0]?.onTurn({ turn: 0, text: 'go research ferry fares to Riverbend', final: true });
    sock.send(JSON.stringify({ type: 'end' }));
    await waitFor(() => said.includes(AGENT_ACK), { describe: 'the server said On it.' });
    const queueId = handle.tasks.listQueuedVoice(boardId).at(-1)?.id ?? '';
    expect(queueId).not.toBe('');
    const answer = 'Ferry fares to Riverbend start at twelve dollars.';
    const r = await post(`/workspaces/${boardId}/voice-queue/${queueId}/answer`, {
      agentId: 'lead',
      text: answer,
    });
    expect(await r.json()).toEqual({ ok: true, delivered: true });
    await waitFor(() => said.at(-1) === answer, { describe: 'the answer said after it' });
    expect(said).toEqual([AGENT_ACK, answer]);
    sock.close();
  });
});
