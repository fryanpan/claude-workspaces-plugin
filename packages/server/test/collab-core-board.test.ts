/**
 * Board and doc pages on the collab core, end to end (D1 step 5).
 *
 * Real servers on port 0 over temp data folders, real board and doc sockets:
 * two pages of one board and of one doc hear each other's edits, recorded
 * traffic replayed through two pages gives the doc it was recorded from, and
 * an edit followed at once by a restart survives.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { type ServerHandle, createServer } from '../src/server.ts';
import { MSG_ACCESS } from '../src/yjs-protocol.ts';
import {
  type Page,
  appendParagraph,
  openPage,
  proseText,
  recordTwoPages,
} from './collab-core-page.ts';
import { waitFor, waitForFile } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const dirs: string[] = [];
const handles: ServerHandle[] = [];
const pages: Page[] = [];

afterEach(async () => {
  for (const p of pages.splice(0)) p.close();
  for (const h of handles.splice(0)) await h.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boot(dataDir: string): { handle: ServerHandle; base: string } {
  // Pages here prove nobody, so writes need the sign-in gate off.
  const handle = createServer({ port: 0, dataDir, requireSignInToWrite: false });
  handles.push(handle);
  return { handle, base: `http://127.0.0.1:${handle.port}` };
}

/** Stop a server this file booted, and forget it. */
async function stop(handle: ServerHandle): Promise<void> {
  handles.splice(handles.indexOf(handle), 1);
  await handle.stop();
}

const freshDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'collab-core-board-'));
  dirs.push(d);
  return d;
};

async function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function addDoc(base: string, dataDir: string, ws: string, docId: string): Promise<string> {
  const path = join(dataDir, `${docId}.md`);
  writeFileSync(path, `# ${docId}\n\nIntro paragraph.\n`);
  const r = await post(base, `/workspaces/${ws}/docs`, {
    docId,
    type: 'markdown',
    sourceUrl: path,
  });
  expect(r.status).toBe(200);
  return ((await r.json()) as { docId: string }).docId;
}

function page(base: string, path: string): Page {
  const p = openPage(`${base.replace('http', 'ws')}${path}`, base);
  pages.push(p);
  return p;
}

const boardPath = (ws: string) => `/workspaces/${ws}/y`;
const docPath = (ws: string, docId: string) => `/workspaces/${ws}/docs/${docId}/y`;
const taskTitles = (ydoc: Y.Doc): string[] =>
  [...ydoc.getMap('tasks').values()].map((t) => String((t as { title?: unknown }).title));

describe('two pages of one board', () => {
  it('syncs the board between two pages, and a task filed on the server reaches both', async () => {
    const dataDir = freshDir();
    const { handle, base } = boot(dataDir);
    const ws = await seedBoard(base, { name: 'Harborlight' });
    const a = page(base, boardPath(ws));
    const b = page(base, boardPath(ws));
    await Promise.all([a.ready, b.ready]);
    expect(handle.collabCore.openRooms()).toEqual([`ws:${ws}`]);

    const r = await post(base, `/workspaces/${ws}/tasks`, {
      title: 'Harborlight first task',
      author: { id: 'known-person', name: 'Alice', kind: 'known', color: '#2e7dd7' },
    });
    expect(r.status).toBe(200);
    await waitFor(() => taskTitles(a.ydoc).includes('Harborlight first task'), {
      describe: 'task on page a',
    });
    await waitFor(() => taskTitles(b.ydoc).includes('Harborlight first task'), {
      describe: 'task on page b',
    });

    // A page's own edit reaches the other page through the core's room.
    a.ydoc.getMap('harborlight-scratch').set('note', 'from page a');
    await waitFor(() => b.ydoc.getMap('harborlight-scratch').get('note') === 'from page a', {
      describe: 'page a’s edit on page b',
    });
  });

  it('syncs a doc page between two pages, writes it to its file and names who typed it', async () => {
    const dataDir = freshDir();
    const { handle, base } = boot(dataDir);
    const ws = await seedBoard(base, { name: 'Harborlight' });
    const docId = await addDoc(base, dataDir, ws, 'harborlight-notes');
    const a = page(base, docPath(ws, docId));
    const b = page(base, docPath(ws, docId));
    await Promise.all([a.ready, b.ready]);
    expect(proseText(a.ydoc)).toContain('Intro paragraph.');
    expect(handle.collabCore.openRooms()).toEqual([docId]);
    // Still in the doc's connections, which the share sweeps and the
    // eviction hold read: a revoke reaches a core socket the same way.
    expect(handle.docStore.peek(docId)?.conns.size).toBe(2);

    appendParagraph(a.ydoc, 'Riverbend tide tables');
    await waitFor(() => proseText(b.ydoc).includes('Riverbend tide tables'), {
      describe: 'edit on page b',
    });
    await waitForFile(join(dataDir, 'harborlight-notes.md'), (t) =>
      t.includes('Riverbend tide tables'),
    );
    // The socket is the edit's origin, so the edit is attributed to it.
    await waitFor(() => handle.docStore.editSessions.openCount() > 0, {
      describe: 'an edit session',
    });
  });

  it('shows a comment and who is here to the other page, and to one that reconnects', async () => {
    const dataDir = freshDir();
    const { base } = boot(dataDir);
    const ws = await seedBoard(base, { name: 'Harborlight' });
    const docId = await addDoc(base, dataDir, ws, 'harborlight-notes');
    const a = page(base, docPath(ws, docId));
    const b = page(base, docPath(ws, docId));
    await Promise.all([a.ready, b.ready]);

    const r = await post(base, `/workspaces/${ws}/docs/${docId}/threads`, {
      author: { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' },
      text: 'Which year is this?',
      anchor: { kind: 'subject' },
    });
    expect(r.status).toBe(200);
    const threadId = ((await r.json()) as { thread: { id: string } }).thread.id;
    // The server stamps `user` with the socket's own person, so a page says
    // which seat it is in a field of its own.
    a.awareness.setLocalStateField('seat', 'Alice');
    const sees = async (p: Page) => {
      await waitFor(() => p.ydoc.getMap('threads').has(threadId), { describe: 'the comment' });
      await waitFor(() => [...p.awareness.getStates().values()].some((s) => s.seat === 'Alice'), {
        describe: 'Alice present',
      });
    };
    await sees(b);
    b.close();
    const again = page(base, docPath(ws, docId));
    await again.ready;
    await sees(again);
  });

  it('sends a page sync step 1, then its role, then the doc it asked for', async () => {
    const dataDir = freshDir();
    const { base } = boot(dataDir);
    const ws = await seedBoard(base, { name: 'Harborlight' });
    const docId = await addDoc(base, dataDir, ws, 'harborlight-notes');
    for (const path of [docPath(ws, docId), boardPath(ws)]) {
      const p = page(base, path);
      await p.ready;
      expect(p.kinds.slice(0, 2)).toEqual(['sync:0', String(MSG_ACCESS)]);
      expect(p.kinds).toContain('sync:1');
    }
  });

  it('makes the doc that recorded traffic was recorded from', async () => {
    const dataDir = freshDir();
    const { handle, base } = boot(dataDir);
    const ws = await seedBoard(base, { name: 'Harborlight' });
    const docId = await addDoc(base, dataDir, ws, 'harborlight-replay');
    const recorded = recordTwoPages();
    const open = () => {
      const url = `${base.replace('http', 'ws')}${docPath(ws, docId)}`;
      const p = openPage(url, base, { quiet: true });
      pages.push(p);
      return p;
    };
    const pageA = open();
    const pageB = open();
    await Promise.all([pageA.ready, pageB.ready]);
    const live = handle.docStore.peek(docId)?.ydoc;
    if (!live) throw new Error(`no live doc ${docId}`);
    // In the recorded order, each frame applied before the next is sent.
    for (const [i, { from, frame }] of recorded.entries()) {
      const before = Y.encodeStateAsUpdate(live);
      (from === 'a' ? pageA : pageB).sendRaw(frame);
      await waitFor(() => !equalBytes(Y.encodeStateAsUpdate(live), before), {
        describe: `recorded frame ${i} applied`,
      });
    }

    const expected = new Y.Doc();
    for (const { update } of recorded) Y.applyUpdate(expected, update);
    expect(live.getText('replay').toString()).toBe(expected.getText('replay').toString());
    expect(live.getText('replay').toDelta()).toEqual(expected.getText('replay').toDelta());
    expect(live.getMap('replay-meta').toJSON()).toEqual({ author: 'Bob' });
    const clocks = (doc: Y.Doc) => {
      const sv = Y.decodeStateVector(Y.encodeStateVector(doc));
      return [sv.get(101), sv.get(202)];
    };
    expect(clocks(live)).toEqual(clocks(expected));
  });
});

describe('an edit followed at once by a restart', () => {
  it('keeps the edit when the server stops the moment it has it', async () => {
    const dataDir = freshDir();
    const first = boot(dataDir);
    const ws = await seedBoard(first.base, { name: 'Harborlight' });
    const docId = await addDoc(first.base, dataDir, ws, 'harborlight-notes');
    const editor = page(first.base, docPath(ws, docId));
    await editor.ready;
    expect(first.handle.collabCore.openRooms()).toEqual([docId]);
    appendParagraph(editor.ydoc, 'Typed just before the restart');
    const live = first.handle.docStore.peek(docId)?.ydoc ?? new Y.Doc();
    await waitFor(() => proseText(live).includes('Typed just before the restart'), {
      describe: 'the server holds the edit',
    });
    // No wait for the save debounce: the restart follows the edit at once.
    await stop(first.handle);

    const second = boot(dataDir);
    const after = page(second.base, docPath(ws, docId));
    await after.ready;
    expect(second.handle.collabCore.openRooms()).toEqual([docId]);
    expect(proseText(after.ydoc)).toContain('Typed just before the restart');
  });
});

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
