import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { tinyPng } from './tiny-png.ts';
import { seedBoard } from './workspace-seed.ts';

/**
 * `![](../images/x.png)` in a doc kept in `sub/` of a docs site renders the
 * image one folder above the `.md`, as GitHub does, as far as the root of the
 * repository holding the doc and no further.
 *
 * The page sends the climb as `?up=<n>`: a browser folds a `..` segment of an
 * address before the request leaves it, `%2E%2E` included.
 */
let WS = '';

describe('GET …/docs/<id>/assets/<path>?up=<n>', () => {
  let handle: ServerHandle;
  let root: string;
  let base: string;
  const sibling = tinyPng(40);
  const unnamed = tinyPng(60);
  const pastRoot = tinyPng(200);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'doc-assets-climb-'));
    // A repository: a docs folder in `sub/`, its images in a sibling folder.
    const repo = join(root, 'harborlight');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'sub'));
    mkdirSync(join(repo, 'images'));
    writeFileSync(join(repo, 'images', 'image-f7ba9c8c.png'), sibling);
    writeFileSync(join(repo, 'images', 'unnamed.png'), unnamed);
    writeFileSync(join(root, 'past-root.png'), pastRoot);
    symlinkSync(join(root, 'past-root.png'), join(repo, 'images', 'leak.png'));
    writeFileSync(
      join(repo, 'sub', 'doc.mdx'),
      [
        '# Harborlight',
        '![](../images/image-f7ba9c8c.png)',
        '![](../../past-root.png)',
        '![](../images/leak.png)',
        '',
      ].join('\n\n'),
    );
    // The same layout in no repository at all.
    const plain = join(root, 'riverbend');
    mkdirSync(join(plain, 'sub'), { recursive: true });
    mkdirSync(join(plain, 'images'));
    writeFileSync(join(plain, 'images', 'image-f7ba9c8c.png'), sibling);
    writeFileSync(
      join(plain, 'sub', 'doc.md'),
      '# Riverbend\n\n![](../images/image-f7ba9c8c.png)\n',
    );

    handle = createServer({ port: 0, dataDir: join(root, 'data') });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
    for (const [docId, sourceUrl] of [
      ['harborlight', join(repo, 'sub', 'doc.mdx')],
      ['riverbend', join(plain, 'sub', 'doc.md')],
    ]) {
      const created = await fetch(`${base}/workspaces/${WS}/docs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ docId, type: 'markdown', sourceUrl }),
      });
      expect(created.ok).toBe(true);
    }
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const get = (docId: string, path: string) =>
    fetch(`${base}/workspaces/${WS}/docs/${docId}/assets/${path}`);

  it('serves the image one folder above the .md, byte for byte', async () => {
    const res = await get('harborlight', 'images/image-f7ba9c8c.png?up=1');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(sibling);
  });

  it('keeps serving it beside a version query', async () => {
    const res = await get('harborlight', 'images/image-f7ba9c8c.png?up=1&v=12');
    expect(res.status).toBe(200);
  });

  it('refuses a climb past the root of the repository the doc is in', async () => {
    const res = await get('harborlight', 'past-root.png?up=2');
    expect(res.status).toBe(404);
    expect(new Uint8Array(await res.arrayBuffer())).not.toEqual(pastRoot);
  });

  it('refuses a link inside the repository that lands outside it', async () => {
    const res = await get('harborlight', 'images/leak.png?up=1');
    expect(res.status).toBe(404);
    expect(new Uint8Array(await res.arrayBuffer())).not.toEqual(pastRoot);
  });

  it('refuses an image above the .md that the doc does not name', async () => {
    expect((await get('harborlight', 'images/unnamed.png?up=1')).status).toBe(404);
  });

  it('refuses a climb from a doc in no repository', async () => {
    expect((await get('riverbend', 'images/image-f7ba9c8c.png?up=1')).status).toBe(404);
  });

  it('refuses an up that is not a small whole number', async () => {
    for (const up of ['-1', 'one', '1.5', '99', '']) {
      const res = await get('harborlight', `images/image-f7ba9c8c.png?up=${up}`);
      expect(res.status, up).toBe(400);
    }
  });
});
