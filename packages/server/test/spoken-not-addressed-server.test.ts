/**
 * The address check wired through the REAL server: `voiceComplete` (Haiku in
 * production, a stub here) becomes every voice socket's judge, so room talk
 * the microphone hears files nothing and a request still reaches the board.
 * The listener and the voice are fakes; nothing reaches a vendor.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { ADDRESSED_SYSTEM } from '../src/spoken-reply/addressed.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

const ROOM_TALK = 'Riverbend, put your shoes on.';
const REQUEST = 'What is waiting on me in Harborlight?';
const PERSON = { id: 'known-alice', name: 'Alice', kind: 'known' };

interface Frame {
  type: string;
  [k: string]: unknown;
}

describe('the server hands its voice model to every voice socket as the address judge', () => {
  let server: ServerHandle;
  let dataDir = '';
  let boardId = '';
  const opened: TranscriptionOpenOpts[] = [];
  const judged: string[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-not-addressed-'));
    server = createServer({
      port: 0,
      dataDir,
      spokenReply: {
        listener: {
          name: 'fake',
          async open(o) {
            opened.push(o);
            return { send: () => {}, close: async () => {} };
          },
        },
        voices: { 1: { name: 'fake', speak: async () => {} }, 2: null },
        gemini: null,
      },
      voiceComplete: async ({ system, user }) => {
        if (system !== ADDRESSED_SYSTEM) return '';
        judged.push(user);
        return user.includes(ROOM_TALK) ? 'NOT' : 'ADDRESSED';
      },
    });
    const r = await fetch(`http://127.0.0.1:${server.port}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Harborlight' }),
    });
    boardId = ((await r.json()) as { workspace: { id: string } }).workspace.id;
  });

  afterAll(async () => {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('room talk gets the quiet reply; a request is answered', async () => {
    const page = new WebSocket(
      `ws://127.0.0.1:${server.port}/workspaces/${boardId}/voice/converse`,
    );
    const frames: Frame[] = [];
    page.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') frames.push(JSON.parse(ev.data) as Frame);
    });
    await waitFor(() => frames.some((f) => f.type === 'ready'), { describe: 'ready' });
    const replies = () => frames.filter((f) => f.type === 'reply');
    const utter = async (text: string) => {
      const before = opened.length;
      const answered = replies().length;
      page.send(JSON.stringify({ type: 'start', setup: 1, mode: 'tap', author: PERSON }));
      await waitFor(() => opened.length === before + 1, { describe: 'listener opened' });
      opened[before]?.onTurn({ turn: 0, text, final: true, language: 'en' });
      await waitFor(() => replies().length === answered + 1, { describe: `a reply to "${text}"` });
      return replies().at(-1);
    };

    expect(await utter(ROOM_TALK)).toMatchObject({ route: 'not-addressed', spoken: '' });
    expect(judged.filter((u) => u.includes(ROOM_TALK))).toHaveLength(1);
    expect(frames.some((f) => f.type === 'working')).toBe(false);

    const answer = await utter(REQUEST);
    expect(answer?.route).not.toBe('not-addressed');
    expect(judged.filter((u) => u.includes(REQUEST))).toHaveLength(1);
    page.close();
  });
});
