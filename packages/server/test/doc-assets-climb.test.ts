import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PathGuard } from '../src/bound-path-guard.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { tinyPng } from './tiny-png.ts';
import { seedBoard } from './workspace-seed.ts';

/**
 * `![](../images/x.png)` in a doc kept in `sub/` renders the image one folder
 * above the `.md`, as GitHub does, as far as the outermost folder the board
 * already exposes: the attached folder the doc is a member of, or a mounted
 * project folder. A doc bound alone climbs to the git checkout holding it;
 * a doc in none of these keeps the old rule, its own folder only.
 *
 * The page sends the climb as `?up=<n>`: a browser folds a `..` segment of an
 * address before the request leaves it, `%2E%2E` included.
 */
function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
}

const DOC = [
  '# Harborlight',
  '![](../images/image-f7ba9c8c.png)',
  '![](../../past-root.png)',
  '![](../images/leak.png)',
  '![](../guarded/a.png)',
  '',
].join('\n\n');

let WS = '';

describe('GET …/docs/<id>/assets/<path>?up=<n>', () => {
  let handle: ServerHandle;
  let root: string;
  let base: string;
  /** A member of an attached folder (`harborlight/`). */
  let attached = '';
  const sibling = tinyPng(40);
  const unnamed = tinyPng(60);
  const pastRoot = tinyPng(200);
  const guardedBytes = tinyPng(80);
  let dropGuard: () => void = () => {};

  const at = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
    });

  const bindFile = async (docId: string, sourceUrl: string) => {
    const res = await at(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({ docId, type: 'markdown', sourceUrl }),
    });
    expect(res.ok, await res.clone().text()).toBe(true);
  };

  /** A doc in a folder the board did not attach and nothing mounts. */
  const layout = (folder: string, md: string) => {
    mkdirSync(join(folder, 'sub'), { recursive: true });
    mkdirSync(join(folder, 'images'), { recursive: true });
    writeFileSync(join(folder, 'images', 'image-f7ba9c8c.png'), sibling);
    writeFileSync(join(folder, 'sub', 'doc.md'), md);
  };

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'doc-assets-climb-')));
    writeFileSync(join(root, 'past-root.png'), pastRoot);

    // An attached folder: images in a sibling of the doc's folder, one image
    // the doc never names, a link that lands outside, and a guarded subtree.
    const folder = join(root, 'harborlight');
    layout(folder, DOC);
    writeFileSync(join(folder, 'images', 'unnamed.png'), unnamed);
    symlinkSync(join(root, 'past-root.png'), join(folder, 'images', 'leak.png'));
    mkdirSync(join(folder, 'guarded'));
    writeFileSync(join(folder, 'guarded', 'a.png'), guardedBytes);

    // A doc in a git checkout, bound on its own: it climbs to the checkout.
    const checkout = join(root, 'riverbend');
    layout(checkout, DOC);
    mkdirSync(join(checkout, '.git'));
    // The same doc in no checkout and no exposed folder: it climbs nowhere.
    const loose = join(root, 'loose');
    layout(loose, DOC);

    // A mounted folder of a real repository, holding the doc's folder.
    const repo = join(root, 'saltmarsh');
    layout(
      join(repo, 'docs'),
      '# Saltmarsh\n\n![](../images/image-f7ba9c8c.png)\n\n![](../../top.png)\n',
    );
    writeFileSync(join(repo, 'top.png'), pastRoot);
    git(repo, 'init', '-q');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');

    handle = createServer({ port: 0, dataDir: join(root, 'data'), requireSignInToWrite: false });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);

    const bind = await at('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ folderPath: folder, hubWorkspaceId: WS }),
    });
    expect(bind.status, await bind.clone().text()).toBe(200);
    const setId = ((await bind.json()) as { workspaceId: string }).workspaceId;
    const opened = await at(
      `/workspaces/${WS}/attachments/${encodeURIComponent(setId)}/context-file`,
      {
        method: 'POST',
        body: JSON.stringify({ relPath: 'sub/doc.md' }),
      },
    );
    expect(opened.status, await opened.clone().text()).toBe(200);
    attached = ((await opened.json()) as { docId: string }).docId;

    await bindFile('riverbend', join(checkout, 'sub', 'doc.md'));
    await bindFile('loose', join(loose, 'sub', 'doc.md'));
    await bindFile('saltmarsh', join(repo, 'docs', 'sub', 'doc.md'));
    const mounted = await at('/api/mounts', {
      method: 'POST',
      body: JSON.stringify({ path: join(repo, 'docs') }),
    });
    expect(mounted.status, await mounted.clone().text()).toBe(200);

    // A guard with no contained calls: how a walled lead's root is judged off
    // macOS (`treeFsMode() === 'legacy'`), and so on every CI runner.
    const guarded = join(folder, 'guarded');
    const inside = (p: string) => p === guarded || p.startsWith(`${guarded}/`);
    const guard: PathGuard = {
      covers: inside,
      admits: () => true,
      landsInside: (_p, real) => inside(real),
    };
    dropGuard = boundFiles.guards.add(guard);
  });

  afterAll(async () => {
    dropGuard();
    await handle.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const get = (docId: string, path: string) =>
    fetch(`${base}/workspaces/${WS}/docs/${encodeURIComponent(docId)}/assets/${path}`);

  it('serves the image one folder above the .md inside an attached folder', async () => {
    const res = await get(attached, 'images/image-f7ba9c8c.png?up=1&v=12');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(sibling);
  });

  it('refuses a climb past the attached folder', async () => {
    const res = await get(attached, 'past-root.png?up=2');
    expect(res.status).toBe(404);
    expect(new Uint8Array(await res.arrayBuffer())).not.toEqual(pastRoot);
  });

  it('refuses a link inside the folder that lands outside it', async () => {
    const res = await get(attached, 'images/leak.png?up=1');
    expect(res.status).toBe(404);
    expect(new Uint8Array(await res.arrayBuffer())).not.toEqual(pastRoot);
  });

  it('refuses an image above the .md that the doc does not name', async () => {
    expect((await get(attached, 'images/unnamed.png?up=1')).status).toBe(404);
  });

  it('refuses a climb into a guarded tree when no contained calls judge it', async () => {
    const res = await get(attached, 'guarded/a.png?up=1');
    expect(res.status).toBe(404);
    expect(new Uint8Array(await res.arrayBuffer())).not.toEqual(guardedBytes);
  });

  it('climbs to the git checkout of a doc bound alone, and not past it', async () => {
    const ok = await get('riverbend', 'images/image-f7ba9c8c.png?up=1');
    expect(ok.status).toBe(200);
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(sibling);
    const out = await get('riverbend', 'past-root.png?up=2');
    expect(out.status).toBe(404);
    expect(new Uint8Array(await out.arrayBuffer())).not.toEqual(pastRoot);
  });

  it('keeps the old rule for a doc bound alone in no checkout', async () => {
    expect((await get('loose', 'images/image-f7ba9c8c.png?up=1')).status).toBe(404);
  });

  it('climbs inside a mounted folder, and not past it', async () => {
    const ok = await get('saltmarsh', 'images/image-f7ba9c8c.png?up=1');
    expect(ok.status).toBe(200);
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(sibling);
    expect((await get('saltmarsh', 'top.png?up=2')).status).toBe(404);
  });

  it('refuses an up that is not a small whole number', async () => {
    for (const up of ['-1', 'one', '1.5', '99', '']) {
      const res = await get(attached, `images/image-f7ba9c8c.png?up=${up}`);
      expect(res.status, up).toBe(400);
    }
  });
});
