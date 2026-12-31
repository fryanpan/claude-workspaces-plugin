/**
 * The HTML a device may keep: which answers the server marks as the same for
 * every reader, and that a board's copy says nothing about the board.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD_ID_SLOT, SHELL_HEADER, keptPageAt } from '@claude-workspaces/core/kept-shell';
import { type ServerHandle, createServer } from '../src/server.ts';
import { BOARD_PAGE_PATH } from '../src/workspace-path.ts';

let handle: ServerHandle;
let dataDir: string;
let dist: string;
let harborlight: string;
let riverbend: string;

const get = (path: string) =>
  fetch(`http://127.0.0.1:${handle.port}${path}`, {
    redirect: 'manual',
    headers: { host: `localhost:${handle.port}`, accept: 'text/html' },
  });
const post = async (path: string, body: object): Promise<Record<string, unknown>> => {
  const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST',
    headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
};
const board = async (name: string): Promise<string> =>
  ((await post('/workspaces', { name })) as { workspace: { id: string } }).workspace.id;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'kept-shell-data-'));
  dist = mkdtempSync(join(tmpdir(), 'kept-shell-dist-'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head></head></html>');
  handle = createServer({ port: 0, dataDir, markdownAppDistDir: dist });
  harborlight = await board('Harborlight');
  riverbend = await board('Riverbend');
});
afterAll(async () => {
  await handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dist, { recursive: true, force: true });
});

describe("a board's page to keep", () => {
  it('is the same bytes for two boards, and names neither', async () => {
    const one = await get(`/workspaces/${harborlight}/tasks?shell=copy`);
    const two = await get(`/workspaces/${riverbend}?shell=copy`);
    expect(one.headers.get(SHELL_HEADER)).toBe('board');
    const html = await one.text();
    expect(await two.text()).toBe(html);
    expect(html).not.toContain(harborlight);
    expect(html).not.toContain('Harborlight');
    // What it is worth keeping for: the page, with a place for the id.
    expect(html).toContain(`data-workspace-id="${BOARD_ID_SLOT}"`);
    expect(html).toContain('<title>Workspaces</title>');
  });

  it('with the id put in, asks for that board and is that board', async () => {
    const copy = await (await get(`/workspaces/${harborlight}?shell=copy`)).text();
    const own = await (await get(`/workspaces/${harborlight}`)).text();
    const strip = (html: string) =>
      html.replace(/<title>[^<]*<\/title>/, '').replace(/ view="[^"]*"/, '');
    expect(strip(copy.replaceAll(BOARD_ID_SLOT, harborlight))).toBe(strip(own));
  });

  it('is not marked on the ordinary page, and a missing board has none', async () => {
    const own = await get(`/workspaces/${harborlight}`);
    expect(own.headers.get(SHELL_HEADER)).toBeNull();
    expect(await own.text()).toContain('Harborlight');
    const missing = await get('/workspaces/w-saltmarsh?shell=copy');
    expect(missing.status).toBe(404);
    expect(missing.headers.get(SHELL_HEADER)).toBeNull();
  });
});

describe("a doc's page", () => {
  it('is marked, and a missing doc is not', async () => {
    const file = join(dataDir, 'field-notes.md');
    writeFileSync(file, '# Saltmarsh field notes\n');
    const made = await post(`/workspaces/${harborlight}/docs`, {
      docId: 'field-notes',
      type: 'markdown',
      sourceUrl: file,
    });
    const page = await get(`/workspaces/${harborlight}/docs/${String(made.docId)}`);
    expect(page.status).toBe(200);
    expect(page.headers.get(SHELL_HEADER)).toBe('doc');
    const missing = await get(`/workspaces/${harborlight}/docs/no-such-notes`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get(SHELL_HEADER)).toBeNull();
  });
});

describe('which addresses are a board page', () => {
  it('agrees with the server on every tab, and on what is not one', () => {
    const paths = [
      '',
      '/home',
      '/tasks',
      '/activity',
      '/library',
      '/settings',
      '/docs/a',
      '/',
      '/y',
    ];
    for (const tail of paths) {
      const path = `/workspaces/w-1${tail}`;
      const kept = keptPageAt(new URL(path, 'http://localhost'));
      expect([path, kept?.kind === 'board']).toEqual([path, BOARD_PAGE_PATH.test(path)]);
    }
  });

  it('takes no id that would need escaping where it is put', () => {
    expect(keptPageAt(new URL('http://localhost/workspaces/%22%3E%3Cscript%3E'))).toBeNull();
    expect(keptPageAt(new URL("http://localhost/workspaces/a'b"))).toBeNull();
  });
});
