/**
 * A lead acknowledges a spoken request without speaking, through the REAL
 * server: `answer_voice` with `silent: true` and no text.
 *
 * The owner speaks in fragments while still thinking; each fragment reaches
 * the lead as a request, and an answer that must be said would talk over the
 * rest of the sentence (Bryan, 30 Nov). A silent answer settles the request:
 * the page that asked is told the lead answered, plays nothing, and the chat
 * gains no empty line. Fake engines; nothing reaches a vendor.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeadChatMessage } from '@claude-workspaces/core/lead-chat';
import { type ServerHandle, createServer } from '../src/server.ts';
import { LEAD_ANSWER_ROUTE } from '../src/spoken-reply/lead-answer.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionEngine } from '../src/transcribe.ts';
import { agentStream } from './agent-voice-stream.ts';
import { waitFor } from './wait-for.ts';

/** Longer than any test here runs. */
const HOLD_ACK_OUT_OF_THE_WAY = 10 * 60_000;

setDefaultTimeout(30_000);

interface Frame {
  type: string;
  [k: string]: unknown;
}

describe('a silent answer to a spoken request', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let boardId = '';
  let lead: Awaited<ReturnType<typeof agentStream>>;
  const said: string[] = [];
  const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known' };

  const listener: TranscriptionEngine = {
    name: 'fake',
    async open() {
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

  const chat = async (): Promise<LeadChatMessage[]> =>
    (
      (await (await fetch(`${base}/workspaces/${boardId}/lead-chat`)).json()) as {
        messages: LeadChatMessage[];
      }
    ).messages;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-silent-answer-'));
    handle = createServer({
      port: 0,
      dataDir,
      spokenReply: { listener, voices: { 1: voice, 2: null }, gemini: null },
      // Its "On it." is pushed out of this suite's way; spoken-holding-ack.test.ts
      // is where it is tested.
      spokenHoldAckMs: HOLD_ACK_OUT_OF_THE_WAY,
    });
    base = `http://127.0.0.1:${handle.port}`;
    const ws = await post('/workspaces', { name: 'Harborlight' });
    boardId = ((await ws.json()) as { workspace: { id: string } }).workspace.id;
    handle.tasks.attachAgent(boardId, {
      agentId: 'house-lead',
      agentName: 'Harborlight Lead',
      runtime: 'claude-code-local',
    });
    handle.tasks.setLeadAgent(boardId, 'house-lead', { actor: ALICE });
    lead = await agentStream(base, boardId, 'house-lead');
  });

  afterAll(async () => {
    lead.close();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('settles the request: the page is told, plays nothing, and the chat gains no line', async () => {
    const sock = new WebSocket(
      `ws://127.0.0.1:${handle.port}/workspaces/${boardId}/voice/converse`,
    );
    const frames: Frame[] = [];
    sock.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') frames.push(JSON.parse(ev.data) as Frame);
    });
    await new Promise<void>((resolve, reject) => {
      sock.addEventListener('open', () => resolve());
      sock.addEventListener('error', () => reject(new Error('converse socket refused')));
    });
    await waitFor(() => frames.some((f) => f.type === 'ready'), { describe: 'ready' });
    const ask = async (text: string) => {
      sock.send(
        JSON.stringify({
          type: 'start',
          setup: 1,
          mode: 'hold',
          agent: 'house-lead',
          author: ALICE,
        }),
      );
      sock.send(JSON.stringify({ type: 'say', text }));
      await waitFor(() => lead.voice.some((v) => v.transcript === text), {
        describe: `the lead got "${text}"`,
      });
      return lead.voice.find((v) => v.transcript === text)?.queueId ?? '';
    };

    const fragment = await ask('in each section they basically have');
    const res = await post(`/workspaces/${boardId}/voice-queue/${fragment}/answer`, {
      agentId: 'house-lead',
      text: '',
      silent: true,
    });
    expect(await res.json()).toEqual({ ok: true, delivered: true });
    await waitFor(() => frames.some((f) => f.route === LEAD_ANSWER_ROUTE), {
      describe: 'the silent answer reached the page',
    });
    const quiet = frames.find((f) => f.route === LEAD_ANSWER_ROUTE);
    expect(quiet?.spoken).toBe('');
    expect(quiet?.points).toEqual([]);

    // Positive control: a spoken answer after it on the same socket is said,
    // so a voice that stayed silent above was not just slow.
    const whole = await ask('a summary at the top of each section, can you add one');
    await post(`/workspaces/${boardId}/voice-queue/${whole}/answer`, {
      agentId: 'house-lead',
      text: 'Added.',
    });
    await waitFor(() => said.includes('Added.'), { describe: 'the spoken answer was said' });
    expect(said).toEqual(['Added.']);
    // The voice is asked before its first frame reaches the socket.
    await waitFor(() => frames.some((f) => f.type === 'audio-start'), {
      describe: 'the spoken answer started playing',
    });
    expect(frames.filter((f) => f.type === 'audio-start')).toHaveLength(1);

    await waitFor(async () => (await chat()).some((m) => m.role === 'agent'), {
      describe: 'the chat holds the spoken answer',
    });
    expect((await chat()).map((m) => [m.role, m.text])).toEqual([
      ['person', 'in each section they basically have'],
      ['person', 'a summary at the top of each section, can you add one'],
      ['agent', 'Added.'],
    ]);
    // A silent answer settles its request once; a second answer finds no wait.
    const again = await post(`/workspaces/${boardId}/voice-queue/${fragment}/answer`, {
      agentId: 'house-lead',
      text: 'Late.',
    });
    expect(await again.json()).toEqual({ ok: true, delivered: false });
    sock.close();
  });

  it('refuses a silent answer that also carries words, and a silent flag that is not true or false', async () => {
    const path = `/workspaces/${boardId}/voice-queue/vq-x/answer`;
    const lead = { agentId: 'house-lead' };
    expect((await post(path, { ...lead, text: 'Hello.', silent: true })).status).toBe(400);
    expect((await post(path, { ...lead, text: '', silent: 'yes' })).status).toBe(400);
    expect((await post(path, { ...lead, text: '', silent: true, minute: 'Kept.' })).status).toBe(
      400,
    );
    // Without the flag, empty text is still refused.
    expect((await post(path, { ...lead, text: '' })).status).toBe(400);
    expect(await (await post(path, { ...lead, text: '', silent: true })).json()).toEqual({
      ok: true,
      delivered: false,
    });
  });
});
