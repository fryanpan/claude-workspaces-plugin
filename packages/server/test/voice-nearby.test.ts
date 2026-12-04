/**
 * A `voice.request` carries what the speaker could see: the doc's title, about
 * 400 characters of its text near them, and the open thread under the cursor
 * with its last comment — on the router's frame and on a turn to a named
 * agent. A commenter's held words never ride along, and a doc on another
 * board reads as no doc. Fake engines; every name is a house fixture.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Thread, holdComment, listHeldThreads } from '@claude-workspaces/core';
import { type ServerHandle, createServer } from '../src/server.ts';
import type { SpokenVoice } from '../src/spoken-reply/tts.ts';
import { eventsLogPath } from '../src/task-event-bus.ts';
import type { TranscriptionEngine } from '../src/transcribe.ts';
import {
  NEARBY_TEXT_MAX,
  type VoiceNearbyReader,
  textNear,
  voiceNearby,
} from '../src/voice-nearby.ts';
import { agentStream } from './agent-voice-stream.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' } as const;
const BOB = { id: 'known-bob', name: 'Bob', kind: 'known', color: '#d7722e' } as const;
const HELD_WORDS = 'Saltmarsh should never see this';
const LONG = 'The Riverbend crossing runs hourly in summer. '.repeat(30);
const BODY = `# Ferry plan\n\nIntro words.\n\n## Fares\n\nThe noon boat is twelve dollars.\n\n## Timetable\n\n${LONG}\n`;

function thread(over: Partial<Thread> = {}): Thread {
  return {
    id: 'th-1',
    status: 'open',
    anchor: { kind: 'subject' } as Thread['anchor'],
    commentCount: 2,
    lastActivity: 0,
    createdBy: { id: 'known-alice', name: 'Alice' },
    comments: [
      { id: 'c1', author: { id: 'known-alice', name: 'Alice' }, text: 'First.', ts: 1 },
      { id: 'c2', author: { id: 'known-bob', name: 'Bob' }, text: 'Is twelve right?', ts: 2 },
    ],
    ...over,
  } as Thread;
}

function reader(over: Partial<VoiceNearbyReader> = {}): VoiceNearbyReader {
  return {
    meta: () => ({ type: 'markdown', title: 'Ferry plan' }),
    body: () => BODY,
    thread: () => thread(),
    ...over,
  };
}

describe('voiceNearby', () => {
  it('names the title, the text from the heading on screen, and the thread’s last comment', () => {
    const n = voiceNearby(reader(), { docId: 'd', threadId: 'th-1', visibleHeading: 'Fares' });
    expect(n?.title).toBe('Ferry plan');
    expect(n?.text?.startsWith('…## Fares The noon boat is twelve dollars.')).toBe(true);
    expect(n?.thread).toEqual({
      id: 'th-1',
      comments: 2,
      last: { author: 'Bob', text: 'Is twelve right?' },
    });
  });

  it('keeps the text to about 400 characters, marked where it was cut', () => {
    const n = voiceNearby(reader(), { docId: 'd', visibleHeading: 'Timetable' });
    expect(n?.text?.length).toBeLessThanOrEqual(NEARBY_TEXT_MAX + 2);
    expect(n?.text?.startsWith('…## Timetable')).toBe(true);
    expect(n?.text?.endsWith('…')).toBe(true);
  });

  it('centres the text on the words a thread is anchored on', () => {
    const t = thread({
      anchor: { kind: 'element', snippet: { text: 'noon boat' } } as unknown as Thread['anchor'],
    });
    const n = voiceNearby(reader({ thread: () => t }), { docId: 'd', threadId: 'th-1' });
    expect(n?.thread?.quote).toBe('noon boat');
    expect(n?.text).toContain('noon boat is twelve dollars');
  });

  it('drops a comment marked held and a thread that is not open', () => {
    const held = thread({
      comments: [
        ...thread().comments,
        { id: 'c3', author: BOB, text: HELD_WORDS, ts: 3, held: true },
      ],
    });
    const n = voiceNearby(reader({ thread: () => held }), { docId: 'd', threadId: 'th-1' });
    expect(JSON.stringify(n)).not.toContain(HELD_WORDS);
    expect(n?.thread?.last?.text).toBe('Is twelve right?');
    const resolved = thread({ status: 'resolved' });
    expect(
      voiceNearby(reader({ thread: () => resolved }), { docId: 'd', threadId: 'th-1' })?.thread,
    ).toBeUndefined();
  });

  it('starts at the heading line, not at the same words earlier in the prose', () => {
    const body = `# Ferry plan\n\nSee Fares below for prices.\n\n${LONG}\n\n## Fares\n\nThe noon boat is twelve dollars.\n`;
    const n = voiceNearby(reader({ body: () => body }), { docId: 'd', visibleHeading: 'Fares' });
    expect(n?.text?.startsWith('…## Fares The noon boat is twelve dollars.')).toBe(true);
  });

  it('finds an anchor in bold, a link or code, and gives the words without the marks', () => {
    const body = `# Ferry plan\n\n${LONG}\n\nThe **noon boat** leaves [Riverbend pier](https://example.test/pier) at \`12:00\`, see fare_table.\n\n${LONG}\n`;
    for (const quote of ['noon boat', 'Riverbend pier', '12:00']) {
      const t = thread({
        anchor: { kind: 'element', snippet: { text: quote } } as unknown as Thread['anchor'],
      });
      const n = voiceNearby(reader({ body: () => body, thread: () => t }), {
        docId: 'd',
        threadId: 'th-1',
      });
      expect(n?.text).toContain('The noon boat leaves Riverbend pier at 12:00, see fare_table.');
    }
  });

  it('on a mock, names the element and its address and reads no text', () => {
    let read = 0;
    const n = voiceNearby(
      reader({
        meta: () => ({ type: 'mockup', title: 'Harborlight home' }),
        body: () => {
          read++;
          return '<html>';
        },
      }),
      { docId: 'm', visibleHeading: 'Pricing', link: '/workspaces/w/mockup/m' },
    );
    expect(n).toEqual({
      title: 'Harborlight home',
      element: 'Pricing',
      url: '/workspaces/w/mockup/m',
    });
    expect(read).toBe(0);
  });

  it('says nothing without a doc, and the start of the doc without a position', () => {
    expect(voiceNearby(reader(), { visibleHeading: 'Fares' })).toBeUndefined();
    expect(textNear(BODY, {}).startsWith('# Ferry plan Intro words.')).toBe(true);
  });
});

describe('a voice.request carries what the speaker could see', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let boardId = '';
  let otherBoardId = '';
  let docId = '';
  let otherDocId = '';
  let threadId = '';
  let lead: Awaited<ReturnType<typeof agentStream>>;

  const listener: TranscriptionEngine = {
    name: 'fake',
    async open() {
      return { send: () => {}, close: async () => {} };
    },
  };
  const voice: SpokenVoice = {
    name: 'fake',
    async speak(_text, onAudio) {
      onAudio(new Uint8Array(480));
    },
  };
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const newDoc = async (board: string, name: string, body: string): Promise<string> => {
    const file = join(dataDir, `${name}.md`);
    writeFileSync(file, body);
    const made = await post(`/workspaces/${board}/docs`, {
      docId: name,
      type: 'markdown',
      sourceUrl: file,
      title: name === 'ferry-plan' ? 'Ferry plan' : 'Saltmarsh ledger',
    });
    expect(made.status).toBe(200);
    const id = ((await made.json()) as { docId: string }).docId;
    expect((await post(`/workspaces/${board}/docs:attach`, { docId: id })).status).toBe(200);
    return id;
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-voice-nearby-'));
    handle = createServer({
      port: 0,
      dataDir,
      spokenReply: { listener, voices: { 1: voice, 2: null }, gemini: null },
    });
    base = `http://127.0.0.1:${handle.port}`;
    const ws = await post('/workspaces', { name: 'Harborlight' });
    boardId = ((await ws.json()) as { workspace: { id: string } }).workspace.id;
    const other = await post('/workspaces', { name: 'Saltmarsh' });
    otherBoardId = ((await other.json()) as { workspace: { id: string } }).workspace.id;
    docId = await newDoc(boardId, 'ferry-plan', BODY);
    otherDocId = await newDoc(
      otherBoardId,
      'saltmarsh-ledger',
      '# Ledger\n\nSaltmarsh owes ten.\n',
    );

    const made = await post(`/workspaces/${boardId}/docs/${docId}/threads`, {
      author: ALICE,
      text: 'Are fares final?',
      anchor: { kind: 'subject' },
    });
    expect(made.status).toBe(200);
    threadId = ((await made.json()) as { thread: { id: string } }).thread.id;
    const reply = await post(`/workspaces/${boardId}/docs/${docId}/threads/${threadId}/comments`, {
      author: { id: 'known-bob', name: 'Bob', kind: 'known' },
      text: 'Twelve is final for Riverbend.',
    });
    expect(reply.status).toBe(200);
    // A commenter's reply on the same thread, held for an editor.
    const live = handle.docStore.get(docId);
    if (!live) throw new Error('doc not live');
    holdComment(live.ydoc, {
      threadId,
      anchor: { kind: 'subject' } as Thread['anchor'],
      author: BOB,
      comment: { id: 'held-1', text: HELD_WORDS },
      replyTo: true,
    });
    // Positive control: the held words are really on the doc.
    expect(JSON.stringify(listHeldThreads(live.ydoc))).toContain(HELD_WORDS);

    handle.tasks.attachAgent(boardId, {
      agentId: 'harborlight-lead',
      agentName: 'Harborlight Lead',
      runtime: 'claude-code-local',
    });
    lead = await agentStream(base, boardId, 'harborlight-lead');
    await waitFor(() => handle.tasks.hasLiveAttachment(boardId), { describe: 'lead live' });
  });

  afterAll(async () => {
    lead.close();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const context = (doc: string) => ({
    surface: 'doc',
    docId: doc,
    threadId,
    visibleHeading: 'Fares',
  });

  function expectSeen(frame: unknown): void {
    const nearby = (frame as { context?: { nearby?: Record<string, unknown> } }).context?.nearby;
    expect(nearby?.title).toBe('Ferry plan');
    expect(String(nearby?.text)).toStartWith('…## Fares The noon boat is twelve dollars.');
    expect(nearby?.thread).toEqual({
      id: threadId,
      comments: 2,
      last: { author: 'Bob', text: 'Twelve is final for Riverbend.' },
    });
    expect(JSON.stringify(frame)).not.toContain(HELD_WORDS);
  }

  it('on the router’s hand-off to the live agent', async () => {
    const r = await post(`/workspaces/${boardId}/voice`, {
      transcript: 'is the Riverbend fare settled',
      context: context(docId),
      author: ALICE,
    });
    expect(((await r.json()) as { route: string }).route).toBe('agent');
    await waitFor(() => lead.voice.some((v) => v.transcript === 'is the Riverbend fare settled'), {
      describe: 'the lead got the request',
    });
    expectSeen(lead.voice.find((v) => v.transcript === 'is the Riverbend fare settled'));
    // The live frame carries it; the durable queue row and the audit log do not.
    const row = handle.tasks
      .listQueuedVoice(boardId)
      .find((q) => q.transcript === 'is the Riverbend fare settled');
    expect(row?.context).toMatchObject({ docId, visibleHeading: 'Fares' });
    expect(row?.context).not.toHaveProperty('nearby');
    const log = readFileSync(eventsLogPath(dataDir, boardId), 'utf8');
    expect(log).toContain('is the Riverbend fare settled');
    expect(log).not.toContain('noon boat is twelve');
    expect(log).not.toContain('Twelve is final for Riverbend');
  });

  it('on a turn said to the agent by name', async () => {
    const sock = new WebSocket(
      `ws://127.0.0.1:${handle.port}/workspaces/${boardId}/voice/converse`,
    );
    await new Promise<void>((resolve, reject) => {
      sock.addEventListener('open', () => resolve());
      sock.addEventListener('error', () => reject(new Error('converse socket refused')));
    });
    sock.send(
      JSON.stringify({
        type: 'start',
        setup: 1,
        mode: 'hold',
        agent: 'harborlight-lead',
        author: ALICE,
        context: context(docId),
      }),
    );
    sock.send(JSON.stringify({ type: 'say', text: 'what did Bob say here' }));
    await waitFor(() => lead.voice.some((v) => v.transcript === 'what did Bob say here'), {
      describe: 'the lead got the turn',
    });
    expectSeen(lead.voice.find((v) => v.transcript === 'what did Bob say here'));
    // The addressed row an absent agent would drain keeps the context only.
    const row = handle.tasks
      .listQueuedComments(boardId)
      .find((q) => q.text === 'what did Bob say here');
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).toContain(docId);
    expect(JSON.stringify(row)).not.toContain('noon boat is twelve');
    sock.close();
  });

  it('a turn to a named agent drops a doc on another board', async () => {
    const sock = new WebSocket(
      `ws://127.0.0.1:${handle.port}/workspaces/${boardId}/voice/converse`,
    );
    await new Promise<void>((resolve, reject) => {
      sock.addEventListener('open', () => resolve());
      sock.addEventListener('error', () => reject(new Error('converse socket refused')));
    });
    sock.send(
      JSON.stringify({
        type: 'start',
        setup: 1,
        mode: 'hold',
        agent: 'harborlight-lead',
        author: ALICE,
        context: context(otherDocId),
      }),
    );
    sock.send(JSON.stringify({ type: 'say', text: 'read me that ledger' }));
    await waitFor(() => lead.voice.some((v) => v.transcript === 'read me that ledger'), {
      describe: 'the lead got the turn',
    });
    const frame = lead.voice.find((v) => v.transcript === 'read me that ledger');
    expect(JSON.stringify(frame)).not.toContain(otherDocId);
    expect(JSON.stringify(frame)).not.toContain('owes ten');
    sock.close();
  });

  it('a doc on another board reads as no doc', async () => {
    await post(`/workspaces/${boardId}/voice`, {
      transcript: 'what does this ledger say',
      context: context(otherDocId),
      author: ALICE,
    });
    await waitFor(() => lead.voice.some((v) => v.transcript === 'what does this ledger say'), {
      describe: 'the lead got the request',
    });
    const frame = lead.voice.find((v) => v.transcript === 'what does this ledger say');
    expect(frame?.context).not.toHaveProperty('nearby');
    expect(JSON.stringify(frame)).not.toContain('owes ten');
  });
});
