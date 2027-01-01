/**
 * A doc's bytes over HTTP (`GET /workspaces/<ws>/docs/<id>/y?snapshot=1`), for
 * its page to paint from before its socket opens.
 *
 * Read from a real server by the owner, by a share visitor of each of two
 * boards and by a page on another origin. What an agent gets is in
 * `board-sockets.test.ts` and `board-agent-token-routes.test.ts`, beside the
 * board's own.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  ACCESS_BASE_HOSTNAME,
  type AccessHarness,
  accessHarness,
  mintAccessShare,
} from './access-share.ts';

const TEXT = '# Harborlight tide table\n\nHigh water reaches the wall at noon.\n';

describe("a doc's bytes over HTTP", () => {
  let handle: ServerHandle;
  let access: AccessHarness;
  let dir: string;
  let base: string;
  let harborlight: string;
  let riverbend: string;
  let visitor: Record<string, string>;

  const start = () => {
    const made = createServer({ port: 0, dataDir: join(dir, 'data'), ...access.serverOptions });
    base = `http://127.0.0.1:${made.port}`;
    return made;
  };
  const own = () => ({ host: `localhost:${handle.port}` });
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { ...own(), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(r.status, await r.clone().text()).toBe(200);
    return (await r.json()) as Record<string, unknown>;
  };
  const board = async (name: string) =>
    ((await post('/workspaces', { name })) as { workspace: { id: string } }).workspace.id;
  const file = (docId: string) => join(dir, `${docId}.md`);
  const doc = async (ws: string, docId: string, text: string) => {
    writeFileSync(file(docId), text);
    await post(`/workspaces/${ws}/docs`, { docId, type: 'markdown', sourceUrl: file(docId) });
  };
  const bytes = (
    ws: string,
    docId: string,
    headers: Record<string, string>,
    query = '?snapshot=1',
  ) => fetch(`${base}/workspaces/${ws}/docs/${docId}/y${query}`, { headers, redirect: 'manual' });
  const words = async (res: Response): Promise<string> => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, new Uint8Array(await res.arrayBuffer()));
    return prose.serializeFragmentToMarkdown(prose.getProseFragment(ydoc));
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'doc-first-reads-'));
    mkdirSync(join(dir, 'data'));
    access = await accessHarness();
    handle = start();
    harborlight = await board('harborlight');
    riverbend = await board('riverbend');
    await doc(harborlight, 'tide-table', TEXT);
    await doc(riverbend, 'ferry-times', 'The ferry leaves on the hour.\n');
    visitor = {
      host: ACCESS_BASE_HOSTNAME,
      ...(
        await mintAccessShare(base, { ...access, shareLinks: handle.shareLinks }, harborlight, {
          label: 'harborlight share',
        })
      ).headers,
    };
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("answers the doc's words to the owner and to a visitor of its board, for no cache to keep", async () => {
    for (const headers of [own(), visitor]) {
      const res = await bytes(harborlight, 'tide-table', headers);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(await words(res)).toContain('High water reaches the wall at noon.');
    }
  });

  it('answers a member who may only comment or only read, whose page shows the same words', async () => {
    const email = 'reviewer@partner.example';
    expect(handle.shareLinks.roleOf(harborlight, email)).toBe('member');
    for (const access of ['comment', 'view'] as const) {
      expect(handle.shareLinks.setMemberRole(harborlight, email, 'member', access)).toBe(true);
      const res = await bytes(harborlight, 'tide-table', visitor);
      expect(res.status).toBe(200);
      expect(await words(res)).toContain('High water reaches the wall at noon.');
    }
    handle.shareLinks.setMemberRole(harborlight, email, 'member');
  });

  it('answers a doc only under its own board, and only to who may open it there', async () => {
    const other = await bytes(riverbend, 'ferry-times', visitor);
    expect(other.status).toBeGreaterThanOrEqual(400);
    expect(await other.text()).not.toContain('ferry leaves');
    expect((await bytes(harborlight, 'ferry-times', own())).status).toBe(404);
    const crossed = await bytes(harborlight, 'ferry-times', visitor);
    expect(crossed.status).toBeGreaterThanOrEqual(400);
    expect(await crossed.text()).not.toContain('ferry leaves');
    // The control: its own board's address answers its owner.
    expect(await words(await bytes(riverbend, 'ferry-times', own()))).toContain('ferry leaves');
  });

  it('answers no page on another origin, and makes no doc for an id nobody made', async () => {
    const elsewhere = { ...own(), origin: 'https://evil.example.com' };
    expect((await bytes(harborlight, 'tide-table', elsewhere)).status).toBe(403);
    const query = '?snapshot=1&type=mockup&sourceUrl=http%3A%2F%2Flocalhost%3A5173%2F';
    expect((await bytes(harborlight, 'nobody-made', own(), query)).status).toBe(404);
    expect(handle.docStore.peek('nobody-made')).toBeUndefined();
  });

  it('has nothing for a doc that is not markdown', async () => {
    handle.docStore.getOrCreate('pier-mock', { type: 'mockup' });
    await post(`/workspaces/${harborlight}/docs:attach`, { docId: 'pier-mock' });
    const res = await bytes(harborlight, 'pier-mock', own());
    expect(res.status).toBe(204);
  });

  it('reads a doc at rest without binding its file, which the next open still does', async () => {
    await handle.stop();
    handle = start();
    const before = handle.docStore.stats().bindings;
    expect(await words(await bytes(harborlight, 'tide-table', own()))).toContain('High water');
    expect(handle.docStore.stats().bindings).toBe(before);
    expect(readFileSync(file('tide-table'), 'utf8')).toBe(TEXT);
    expect(handle.docStore.get('tide-table')).toBeDefined();
    expect(handle.docStore.stats().bindings).toBe(before + 1);
  });
});
