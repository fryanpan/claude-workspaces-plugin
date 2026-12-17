/**
 * Every sentence the microphone hears reaches the agent, through the REAL
 * server, even with a voice model configured that would call it room talk.
 *
 * PR 1927 had the voice model judge whether a heard turn was said to the
 * agent, and dropped the ones it judged not, showing them as "Not for the
 * agent". It turned down real requests, so the check was removed (16 Dec).
 * The model here answers NOT to every question it is asked, which is what
 * that check would have read as room talk; the sentence still reaches the
 * lead and the board, and the lead chat shows it as an ordinary sent row.
 * Fake listener and voice; nothing reaches a vendor.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeadChatMessage } from '@claude-workspaces/core/lead-chat';
import { type ServerHandle, createServer } from '../src/server.ts';
import type { TranscriptionOpenOpts } from '../src/transcribe.ts';
import { agentStream } from './agent-voice-stream.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known' };
const ROOM_TALK = 'Can I go?';
const ALSO_ROOM_TALK = 'Did you just snort?';
const CHINESE_SENTENCE = '我们晚上吃什么？';

interface Frame {
  type: string;
  [k: string]: unknown;
}

describe('a heard sentence the old address check would have dropped', () => {
  let handle: ServerHandle;
  let dataDir = '';
  let base = '';
  let boardId = '';
  let lead: Awaited<ReturnType<typeof agentStream>>;
  const opened: TranscriptionOpenOpts[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-room-talk-'));
    handle = createServer({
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
      // A model that turns everything down, as the address check would have.
      voiceComplete: async () => 'NOT',
    });
    base = `http://127.0.0.1:${handle.port}`;
    const r = await fetch(`${base}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Harborlight' }),
    });
    boardId = ((await r.json()) as { workspace: { id: string } }).workspace.id;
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

  async function page() {
    const sock = new WebSocket(
      `ws://127.0.0.1:${handle.port}/workspaces/${boardId}/voice/converse`,
    );
    const frames: Frame[] = [];
    sock.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') frames.push(JSON.parse(ev.data) as Frame);
    });
    await waitFor(() => frames.some((f) => f.type === 'ready'), { describe: 'ready' });
    const hear = async (text: string, agent?: string, language = 'en') => {
      const before = opened.length;
      sock.send(
        JSON.stringify({
          type: 'start',
          setup: 1,
          mode: 'tap',
          author: ALICE,
          ...(agent ? { agent } : {}),
        }),
      );
      await waitFor(() => opened.length === before + 1, { describe: 'listener opened' });
      opened[before]?.onTurn({ turn: 0, text, final: true, language });
    };
    return { sock, frames, hear };
  }

  it('said to the lead: the lead gets it, and the chat row is sent, not "not for the agent"', async () => {
    const p = await page();
    await p.hear(ROOM_TALK, 'house-lead');
    await waitFor(() => lead.voice.some((v) => v.transcript === ROOM_TALK), {
      describe: `the lead got "${ROOM_TALK}"`,
    });
    const rows = (
      (await (await fetch(`${base}/workspaces/${boardId}/lead-chat`)).json()) as {
        messages: LeadChatMessage[];
      }
    ).messages.filter((m) => m.role === 'person');
    expect(rows.map((m) => [m.text, m.state])).toEqual([[ROOM_TALK, 'sent']]);
    expect(p.frames.some((f) => f.route === 'not-addressed')).toBe(false);
    expect(p.frames.some((f) => f.type === 'working')).toBe(true);
    p.sock.close();
  });

  // A sentence in a script with no spaces is several words, not one, so it is
  // not dropped as a short foreign sound (`foreignNoise`).
  it('a Chinese sentence said to the lead reaches the lead', async () => {
    const p = await page();
    await p.hear(CHINESE_SENTENCE, 'house-lead', 'zh');
    await waitFor(() => lead.voice.some((v) => v.transcript === CHINESE_SENTENCE), {
      describe: 'the lead got the Chinese sentence',
    });
    p.sock.close();
  });

  it('said to the board: the board answers it rather than a quiet drop', async () => {
    const p = await page();
    await p.hear(ALSO_ROOM_TALK);
    await waitFor(() => p.frames.some((f) => f.type === 'reply'), { describe: 'a reply' });
    const reply = p.frames.find((f) => f.type === 'reply');
    expect(reply?.route).not.toBe('not-addressed');
    expect(p.frames.some((f) => f.type === 'working')).toBe(true);
    p.sock.close();
  });
});
