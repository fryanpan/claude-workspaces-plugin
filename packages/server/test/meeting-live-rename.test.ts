/**
 * Naming a voice from the notes page WHILE the meeting is still recording.
 *
 * The doc page no longer holds the meeting's audio socket: a meeting runs
 * from the lead chat, so the only rename channel the notes page has is the
 * HTTP route. That route used to refuse a live meeting with 409, which left
 * a person reading "@Remote Speaker A" in live notes with no way to name it.
 * Now the route hands the name to the live session — the record keeps it,
 * every note already written is rewritten, and a page already open on the
 * notes sees the rewrite without a reload.
 *
 * Mock engine, stub composer, manual tick clock, port 0, temp data dir.
 * Nothing here can open a billed session. Fixtures are synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MEETING_AUDIO_ENCODING,
  MEETING_SAMPLE_RATE,
  meetingSocketPath,
  prose,
} from '@claude-workspaces/core';
import {
  type NotesUpdate,
  type TickScheduler,
  createStubNotesComposer,
} from '../src/meeting-notes.ts';
import { listMeetings } from '../src/meetings.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type MockScriptTurn, createMockTranscriptionEngine } from '../src/transcribe.ts';
import { type DocEditorSocket, connectDocEditor } from './doc-editor-socket.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

/** Advanced by hand: `fire()` is the speaker going quiet. */
class ManualScheduler implements TickScheduler {
  private fns = new Map<number, () => void>();
  private n = 0;
  set(fn: () => void, _ms: number): unknown {
    this.n++;
    this.fns.set(this.n, fn);
    return this.n;
  }
  clear(handle: unknown): void {
    this.fns.delete(handle as number);
  }
  fire(): void {
    const pending = [...this.fns.values()];
    this.fns.clear();
    for (const fn of pending) fn();
  }
}

// Voice A speaks twice, so the rename has more than one note to reach.
const SCRIPT: readonly MockScriptTurn[] = [
  { words: ['move', 'the', 'gate'], settled: 'Move the gate to Harborlight.', speaker: 'A' },
  { words: ['not', 'before', 'friday'], settled: 'Not before Friday.', speaker: 'B' },
  { words: ['then', 'riverbend'], settled: 'Then Riverbend after that.', speaker: 'A' },
];

interface ServerFrame {
  type: string;
  [key: string]: unknown;
}

describe('renaming a voice from the notes page during a live meeting', () => {
  let handle: ServerHandle;
  let dataDir = '';
  let base = '';
  let WS = '';
  const schedule = new ManualScheduler();
  const updates: NotesUpdate[] = [];
  const sockets: DocEditorSocket[] = [];
  /** The owner's calendar, as Google gives it. */
  const calendar: unknown[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-meeting-live-rename-'));
    handle = createServer({
      port: 0,
      dataDir,
      transcription: createMockTranscriptionEngine(SCRIPT),
      ownerCalendar: { connected: () => true, between: async () => calendar },
      meetingNotes: {
        composer: createStubNotesComposer(),
        quietMs: 1_000,
        schedule,
        onNotes: (u) => {
          updates.push(u);
        },
      },
    });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
  });

  afterAll(async () => {
    for (const s of sockets.splice(0)) s.close();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('names the voice, rewrites every note it carried, and reaches an open page', async () => {
    // Only a title, so the notes are written into this doc rather than a
    // notes doc of their own.
    const path = join(dataDir, 'standup.md');
    writeFileSync(path, '# Standup\n');
    const created = await fetch(`${base}/workspaces/${WS}/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docId: 'standup', sourceUrl: path, title: 'Standup' }),
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const docId = ((await created.json()) as { docId: string }).docId;
    const serverMarkdown = (): string => {
      const doc = handle.docStore.get(docId);
      if (!doc) throw new Error(`no doc for ${docId}`);
      return prose.serializeFragmentToMarkdown(prose.getProseFragment(doc.ydoc));
    };

    const aroundNow = (min: number): { dateTime: string } => ({
      dateTime: new Date(Date.now() + min * 60_000).toISOString(),
    });
    calendar.push({
      summary: 'Saltmarsh review',
      start: aroundNow(-5),
      end: aroundNow(25),
      attendees: [{ email: ['alice', 'harborlight.test'].join('@'), displayName: 'Alice' }],
    });

    // The recording, as the lead chat runs it: an audio socket on this doc.
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}${meetingSocketPath(WS, docId)}`);
    ws.binaryType = 'arraybuffer';
    const frames: ServerFrame[] = [];
    ws.addEventListener('message', (ev) => frames.push(JSON.parse(ev.data as string)));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('audio socket refused')));
    });
    ws.send(
      JSON.stringify({
        type: 'start',
        sampleRate: MEETING_SAMPLE_RATE,
        encoding: MEETING_AUDIO_ENCODING,
        mode: 'conversation',
      }),
    );
    await waitFor(() => frames.some((f) => f.type === 'ready'), { describe: 'ready' });
    const meetingId = String(frames.find((f) => f.type === 'ready')?.meetingId);
    const finals = (): number =>
      frames.filter((f) => f.type === 'transcript' && f.final === true).length;
    const speak = (chunks: number): void => {
      for (let i = 0; i < chunks; i++) ws.send(new Uint8Array(640));
    };
    // The mock settles a turn one chunk after its last word.
    speak(4);
    await waitFor(() => finals() === 1, { describe: 'the first settled turn' });
    speak(4);
    await waitFor(() => finals() === 2, { describe: 'the second settled turn' });
    speak(3);
    await waitFor(() => finals() === 3, { describe: 'the third settled turn' });
    // Who the calendar says was invited, for the menu to offer.
    const invited = async (id: string): Promise<Response> =>
      fetch(`${base}/workspaces/${WS}/docs/${docId}/meetings/${id}/attendees`);
    expect((await invited('m-none')).status).toBe(404);
    const agent = await fetch(
      `${base}/workspaces/${WS}/docs/${docId}/meetings/${meetingId}/attendees`,
      { headers: { 'x-cw-agent': 'agent-bob' } },
    );
    expect(agent.status).toBe(403);
    const offered = await invited(meetingId);
    expect(offered.status).toBe(200);
    // Only the hour ties the event, and this caller is not the owner's page.
    expect(await offered.json()).toEqual({ groups: [] });

    const before = updates.length;
    schedule.fire();
    await waitFor(() => updates.length > before, { describe: 'the notes for this meeting' });
    expect(serverMarkdown()).toContain('Speaker A: Move the gate to Harborlight.');
    expect(serverMarkdown()).toContain('Speaker A: Then Riverbend after that.');

    // A page already open on the notes.
    const page = connectDocEditor(
      `ws://127.0.0.1:${handle.port}/workspaces/${WS}/docs/${docId}/y`,
      base,
    );
    sockets.push(page);
    await page.ready;
    const pageMarkdown = (): string =>
      prose.serializeFragmentToMarkdown(prose.getProseFragment(page.ydoc));
    expect(pageMarkdown()).toContain('Speaker A: Move the gate to Harborlight.');

    // And a page listening for names, as an open speaker menu does.
    const gone = new AbortController();
    const stream = await fetch(`${base}/workspaces/${WS}/docs/${docId}/events:stream`, {
      signal: gone.signal,
    });
    let heard = '';
    void (async () => {
      const text = stream.body?.pipeThrough(new TextDecoderStream()) as
        | AsyncIterable<string>
        | undefined;
      for await (const chunk of text ?? []) heard += chunk;
    })().catch(() => {});

    // The rename, from the notes page, while the meeting is still live.
    const renamed = await fetch(
      `${base}/workspaces/${WS}/docs/${docId}/meetings/${meetingId}/speakers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // A person's "?" is dropped: what they say is settled.
        body: JSON.stringify({ speaker: 'A', name: 'Alice?' }),
      },
    );
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    expect(((await renamed.json()) as { speakers: unknown }).speakers).toEqual({ A: 'Alice' });

    // 1. The record keeps the name.
    expect(listMeetings(dataDir, docId).find((m) => m.meetingId === meetingId)?.speakers).toEqual({
      A: 'Alice',
    });
    await waitFor(() => heard.includes('event: meeting.speakers'), { describe: 'the page told' });
    gone.abort();
    // The page holding the microphone posts its lines under the new name.
    expect(frames.filter((f) => f.type === 'speakers')).toEqual([
      { type: 'speakers', speakers: { A: 'Alice' } },
    ]);
    // 2. Every note that voice carried is rewritten, on the page already
    //    open, inside the 1s the product promises for any change.
    await waitFor(
      () =>
        pageMarkdown().includes('Alice: Move the gate to Harborlight.') &&
        pageMarkdown().includes('Alice: Then Riverbend after that.'),
      { timeout: 1_000, describe: 'the rename to reach the open page' },
    );
    expect(pageMarkdown()).not.toContain('Speaker A');
    // Only that voice moved.
    expect(pageMarkdown()).toContain('Speaker B: Not before Friday.');

    // A placeholder is still refused, live or not.
    const placeholder = await fetch(
      `${base}/workspaces/${WS}/docs/${docId}/meetings/${meetingId}/speakers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ speaker: 'B', name: 'Remote Speaker B' }),
      },
    );
    expect(placeholder.status).toBe(400);

    ws.send(JSON.stringify({ type: 'stop' }));
    await waitFor(() => frames.some((f) => f.type === 'stopped'), { describe: 'stopped' });
    ws.close();
  });
});
