/**
 * Two answers to one spoken request: a first reply (`more: true`) that says
 * what the agent is about to do, then the result. Both are said on the page
 * that asked, in order, whether the page stays open or the person moves to
 * another one in between. The unit half runs `LeadAnswers` on a held clock;
 * the rest goes through the REAL server with fake engines.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeadChatSnapshot } from '@claude-workspaces/core/lead-chat';
import { type ServerHandle, createServer } from '../src/server.ts';
import type { SpokenAnswer } from '../src/spoken-reply/answer.ts';
import {
  LEAD_ANSWER_ROUTE,
  LEAD_ANSWER_WINDOW_MS,
  LeadAnswers,
} from '../src/spoken-reply/lead-answer.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import type { TranscriptionEngine } from '../src/transcribe.ts';
import type { VoiceLatencyRow } from '../src/voice-latency.ts';
import { agentStream } from './agent-voice-stream.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

const FIRST = 'I’ll check the Riverbend timetable and tell you.';
const RESULT = 'The last ferry is at nine.';

describe('a first reply keeps the wait', () => {
  const setup = () => {
    const clock = { at: 0 };
    const leads = new LeadAnswers(() => clock.at);
    const words: string[] = [];
    const more: Array<boolean | undefined> = [];
    const page = {};
    leads.wait(
      'w1',
      'q1',
      page,
      (a: SpokenAnswer) => {
        words.push(a.spoken);
        more.push(a.more);
      },
      'riverbend',
    );
    const first = (text: string, by = 'riverbend') =>
      leads.answer('w1', 'q1', text, undefined, by, undefined, false, true);
    const result = (text: string, by = 'riverbend') =>
      leads.answer('w1', 'q1', text, undefined, by);
    return { clock, leads, words, more, page, first, result };
  };

  it('says the first reply, marked, then the result, and nothing after it', () => {
    const { words, more, first, result } = setup();
    expect(first(FIRST)).toBe(true);
    expect(result(RESULT)).toBe(true);
    expect(words).toEqual([FIRST, RESULT]);
    expect(more).toEqual([true, undefined]);
    expect(result('Again.')).toBe(false);
  });

  it('runs the window from the first reply', () => {
    const { clock, words, first, result } = setup();
    clock.at = LEAD_ANSWER_WINDOW_MS - 1;
    expect(first(FIRST)).toBe(true);
    clock.at = 2 * LEAD_ANSWER_WINDOW_MS - 1;
    expect(result(RESULT)).toBe(true);
    expect(words).toEqual([FIRST, RESULT]);
  });

  it('holds both while no page is open, and says them in order on the next', () => {
    const { leads, words, page, first, result } = setup();
    leads.orphan(page, 'first-person');
    expect(first(FIRST)).toBe(true);
    expect(result(RESULT)).toBe(true);
    expect(result('Again.')).toBe(false);
    expect(words).toEqual([]);
    leads.adopt('w1', 'first-person', {}, () => {});
    expect(words).toEqual([FIRST, RESULT]);
    expect(result('Again.')).toBe(false);
  });

  it('a first reply held alone is said once, and the result still lands', () => {
    const { leads, words, page, first, result } = setup();
    leads.orphan(page, 'first-person');
    first(FIRST);
    const next = {};
    leads.adopt('w1', 'first-person', next, () => {});
    expect(words).toEqual([FIRST]);
    leads.orphan(next, 'first-person');
    leads.adopt('w1', 'first-person', {}, () => {});
    expect(words).toEqual([FIRST]);
    expect(result(RESULT)).toBe(true);
    expect(words).toEqual([FIRST, RESULT]);
  });

  it('refuses another agent’s first reply, and keeps the wait for the right one', () => {
    const { words, first, result } = setup();
    expect(first('Not mine.', 'harborlight')).toBe(false);
    expect(result(RESULT)).toBe(true);
    expect(words).toEqual([RESULT]);
  });
});

interface Frame {
  type: string;
  [k: string]: unknown;
}

describe('two answers to one request through the real server', () => {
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

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-first-reply-'));
    handle = createServer({
      port: 0,
      dataDir,
      spokenReply: { listener, voices: { 1: voice, 2: null }, gemini: null },
    });
    base = `http://127.0.0.1:${handle.port}`;
    const ws = await post('/workspaces', { name: 'Harborlight' });
    boardId = ((await ws.json()) as { workspace: { id: string } }).workspace.id;
    for (const [agentId, agentName] of [
      ['house-lead', 'Harborlight Lead'],
      ['saltmarsh-helper', 'Saltmarsh Helper'],
    ] as const) {
      handle.tasks.attachAgent(boardId, { agentId, agentName, runtime: 'claude-code-local' });
    }
    handle.tasks.setLeadAgent(boardId, 'house-lead', { actor: ALICE });
    lead = await agentStream(base, boardId, 'house-lead');
  });

  afterAll(async () => {
    lead.close();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const open = async () => {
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
    return { sock, frames };
  };
  type Page = Awaited<ReturnType<typeof open>>;
  const ask = async (page: Page, question: string) => {
    page.sock.send(
      JSON.stringify({
        type: 'start',
        setup: 1,
        mode: 'hold',
        agent: 'house-lead',
        author: ALICE,
        context: { surface: 'board' },
      }),
    );
    page.sock.send(JSON.stringify({ type: 'say', text: question }));
    return (await lead.heard(question)).queueId ?? '';
  };
  const answer = (queueId: string, body: Record<string, unknown>) =>
    post(`/workspaces/${boardId}/voice-queue/${queueId}/answer`, {
      agentId: 'house-lead',
      ...body,
    });
  const delivered = async (queueId: string, body: Record<string, unknown>) =>
    ((await (await answer(queueId, body)).json()) as { delivered?: boolean }).delivered;
  const answers = (page: Page) => page.frames.filter((f) => f.route === LEAD_ANSWER_ROUTE);
  const chat = async () =>
    ((await (await fetch(`${base}/workspaces/${boardId}/lead-chat`)).json()) as LeadChatSnapshot)
      .messages;

  it('says both on the page, in order, and shows both in the chat once', async () => {
    const page = await open();
    const question = 'when is the last ferry to Riverbend';
    const queueId = await ask(page, question);
    expect(await delivered(queueId, { text: FIRST, more: true })).toBe(true);
    await waitFor(() => answers(page).length === 1, { describe: 'the first reply' });
    expect(answers(page)[0]).toMatchObject({ spoken: FIRST, more: true });
    const asked = (await chat()).find((m) => m.text === question);
    expect(asked?.state).toBe('received');

    expect(await delivered(queueId, { text: RESULT })).toBe(true);
    await waitFor(() => said.includes(RESULT), { describe: 'the result said' });
    await waitFor(() => answers(page).length === 2, { describe: 'the result on the page' });
    expect(answers(page).map((f) => f.spoken)).toEqual([FIRST, RESULT]);
    expect(answers(page)[1]).not.toHaveProperty('more');
    expect(said.filter((s) => s === FIRST || s === RESULT)).toEqual([FIRST, RESULT]);
    const after = await chat();
    expect(after.filter((m) => m.role === 'agent').map((m) => m.text)).toEqual([FIRST, RESULT]);
    expect(after.find((m) => m.text === question)?.state).toBe('answered');
    expect(await delivered(queueId, { text: 'Again.' })).toBe(false);
    page.sock.close();
  });

  it('says both on the next page when neither had a page to land on', async () => {
    const first = await open();
    const queueId = await ask(first, 'is the Saltmarsh road open');
    await new Promise<void>((resolve) => {
      first.sock.addEventListener('close', () => resolve());
      first.sock.close();
    });
    expect(await delivered(queueId, { text: 'I’ll read the road notice.', more: true })).toBe(true);
    expect(await delivered(queueId, { text: 'It opens at dawn.' })).toBe(true);
    const next = await open();
    await waitFor(() => said.includes('It opens at dawn.'), { describe: 'both said' });
    await waitFor(() => answers(next).length === 2, { describe: 'both on the page' });
    expect(answers(next).map((f) => f.spoken)).toEqual([
      'I’ll read the road notice.',
      'It opens at dawn.',
    ]);
    next.sock.close();
  });

  it('refuses another agent’s first reply: not said, not in the chat, not counted', async () => {
    const page = await open();
    const queueId = await ask(page, 'who holds the Harborlight keys');
    const wrong = await delivered(queueId, {
      agentId: 'saltmarsh-helper',
      text: 'I’ll look for them.',
      more: true,
    });
    expect(wrong).toBe(false);
    expect(await delivered(queueId, { text: 'Alice does.' })).toBe(true);
    await waitFor(() => answers(page).length === 1, { describe: 'the lead’s answer' });
    expect(answers(page)[0]?.spoken).toBe('Alice does.');
    expect((await chat()).some((m) => m.text === 'I’ll look for them.')).toBe(false);
    const { rows } = (await (await fetch(`${base}/api/voice/latency`)).json()) as {
      rows: VoiceLatencyRow[];
    };
    expect(rows.some((r) => r.agentId === 'saltmarsh-helper')).toBe(false);
    page.sock.close();
  });

  it('a typed chat message takes a first reply and then its answer', async () => {
    const question = 'and the Saltmarsh ferry?';
    await post(`/workspaces/${boardId}/lead-chat`, { text: question, author: ALICE });
    const queueId = (await lead.heard(question)).queueId ?? '';
    expect(await delivered(queueId, { text: 'I’ll look it up.', more: true })).toBe(true);
    expect((await chat()).find((m) => m.text === question)?.state).toBe('received');
    expect(await delivered(queueId, { text: 'At six.' })).toBe(true);
    const after = await chat();
    expect(after.find((m) => m.text === question)?.state).toBe('answered');
    expect(after.slice(-2).map((m) => m.text)).toEqual(['I’ll look it up.', 'At six.']);
  });

  it('refuses a first reply that is silent, carries a minute, or is not a boolean', async () => {
    expect((await answer('vq-x', { text: 'Hm.', more: 'yes' })).status).toBe(400);
    expect((await answer('vq-x', { text: '', silent: true, more: true })).status).toBe(400);
    expect((await answer('vq-x', { text: 'Hm.', minute: 'Kept.', more: true })).status).toBe(400);
    expect((await answer('vq-x', { text: 'Hm.', more: false })).status).toBe(200);
  });
});
