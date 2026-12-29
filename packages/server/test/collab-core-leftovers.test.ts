/**
 * The switch that chose between two sync engines is gone, and a server that
 * used it may still have its variables in the environment and its two files
 * in the data folder. They change nothing and are left as they are: every
 * board syncs on the collab core and its docs keep a history.
 *
 * The variables are set only while the server is built, which is when the
 * switch read them.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type Page, appendParagraph, openPage } from './collab-core-page.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const dirs: string[] = [];
const handles: ServerHandle[] = [];
const pages: Page[] = [];

afterEach(async () => {
  for (const p of pages.splice(0)) p.close();
  for (const h of handles.splice(0)) await h.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function bootWithEnv(dataDir: string, env: Record<string, string>): ServerHandle {
  const before = Object.keys(env).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  try {
    const handle = createServer({ port: 0, dataDir, requireSignInToWrite: false });
    handles.push(handle);
    return handle;
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** The name, both variables' value, the server file, and the boards file. */
const LEFT: Array<[string, string, string, (ws: string) => unknown]> = [
  ['turned off everywhere', 'off', '{"on":false}\n', (ws) => ({ boards: [], off: [ws] })],
  ['turned on by name', 'on', '{"on":true}\n', (ws) => ({ boards: [ws] })],
  ['damaged', 'perhaps', 'not json', () => 7],
];

describe('what the removed switch left behind', () => {
  it.each(LEFT)('is ignored and kept: %s', async (_name, word, server, boardsFor) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'collab-core-leftovers-'));
    dirs.push(dataDir);
    const first = createServer({ port: 0, dataDir, requireSignInToWrite: false });
    handles.push(first);
    const ws = await seedBoard(`http://127.0.0.1:${first.port}`, { name: 'Harborlight' });
    handles.splice(handles.indexOf(first), 1);
    await first.stop();

    const serverFile = join(dataDir, 'collab-core-server.json');
    const boardsFile = join(dataDir, 'collab-core-boards.json');
    const boards = JSON.stringify(boardsFor(ws));
    writeFileSync(serverFile, server);
    writeFileSync(boardsFile, boards);

    const handle = bootWithEnv(dataDir, { CW_COLLAB_CORE: word, CW_COLLAB_CORE_DEFAULT: word });
    const base = `http://127.0.0.1:${handle.port}`;
    const path = join(dataDir, 'riverbend-notes.md');
    writeFileSync(path, '# Riverbend notes\n\nIntro paragraph.\n');
    const made = await fetch(`${base}/workspaces/${ws}/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docId: 'riverbend-notes', type: 'markdown', sourceUrl: path }),
    });
    expect(made.status).toBe(200);
    const { docId } = (await made.json()) as { docId: string };
    const page = openPage(`${base.replace('http', 'ws')}/workspaces/${ws}/docs/${docId}/y`, base);
    pages.push(page);
    await page.ready;
    expect(handle.collabCore.openRooms()).toEqual([docId]);
    appendParagraph(page.ydoc, 'Saltmarsh survey');
    await waitFor(() => handle.docHistory.versions(docId).some((v) => v.author.kind === 'person'), {
      describe: 'the edit in the doc’s history',
    });

    // A page opened before the switch was removed reads this field again
    // after a stream gap, and must go on drawing the strip it has.
    const record = await fetch(`${base}/workspaces/${ws}?format=json`);
    expect(((await record.json()) as { collabCore?: unknown }).collabCore).toEqual({
      active: true,
      on: true,
      serverWide: true,
      fixed: null,
    });
    expect(readFileSync(serverFile, 'utf8')).toBe(server);
    expect(readFileSync(boardsFile, 'utf8')).toBe(boards);
  });
});
