/**
 * A Library items read does its per-file work without holding the event loop.
 *
 * On 10 Nov a cold `library/items` read on prod's largest board took 24s, and
 * the loop was blocked for almost all of it. Two passes ran synchronously in
 * the request: the walk of every mounted folder (up to 20,000 stats per mount,
 * re-run whenever the last walk was over five seconds old, and always on the
 * first read after a restart), and one stat plus one meeting-index read per
 * doc on the board.
 *
 * The claim is about order, not time: other work on the loop runs WHILE the
 * read is doing that work. A tick re-armed with `setImmediate` counts the
 * loop's turns; a read that does it all synchronously answers with the count
 * at zero. The project's own git listing is given a lister with no async path
 * so it adds no turns of its own, and the slice is lowered (`WALK_SLICE`) so
 * a small fixture crosses many. `library-load-yields.test.ts` is the same
 * check for that git listing.
 *
 * All fixtures synthetic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WALK_SLICE } from '../src/fs-scan-contained.ts';
import { type LibraryPayload, createMarkdownLister } from '../src/library.ts';
import { MountStore } from '../src/mount-store.ts';
import { RepoRegistry } from '../src/repo-registry.ts';
import { type LibraryRoutesContext, handleLibraryRoutes } from '../src/routes/workspace-library.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const SLICE = 10;
const MOUNTED = 300;
const DOCS = 120;

/** How many turns the event loop took while `work` ran, and its value. */
async function turnsDuring<T>(work: () => Promise<T>): Promise<{ turns: number; value: T }> {
  let turns = 0;
  let done = false;
  const tick = () => {
    if (done) return;
    turns++;
    setImmediate(tick);
  };
  setImmediate(tick);
  const value = await work();
  done = true;
  return { turns, value };
}

describe('a Library items read on a large board', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let root: string;
  let WS = '';
  let clock = 0;
  let mounts: MountStore;
  const slice = WALK_SLICE.entries;

  const bind = async (docId: string, rel: string) => {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, `# Riverbend ${docId}\n`);
    const res = await fetch(`http://127.0.0.1:${handle.port}/workspaces/${WS}/docs`, {
      method: 'POST',
      headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ docId, type: 'markdown', sourceUrl: abs, title: docId }),
    });
    expect(res.status).toBe(200);
  };

  const ctx = (): LibraryRoutesContext => {
    const sync = createMarkdownLister();
    return {
      docStore: handle.docStore,
      taskStore: handle.tasks,
      taskProjection: handle.projection,
      mounts,
      dataDir,
      j: (status, body) => new Response(JSON.stringify(body), { status }),
      safeJson: async (r) => (await r.json()) as Record<string, unknown>,
      unfileFromDefault: () => {},
      // No `ready`: the git listing runs inside the request and adds no turns.
      markdownFiles: (r) => sync(r),
      requestAddress: () => '127.0.0.1',
    };
  };

  const load = async (c: LibraryRoutesContext): Promise<LibraryPayload> => {
    const board = handle.tasks.getWorkspace(WS);
    if (!board) throw new Error('no board');
    const res = await handleLibraryRoutes(c, {
      scope: { workspaceId: WS, rest: 'library/items', board },
      req: new Request(`http://board.example/workspaces/${WS}/library/items`),
      visitor: null,
    });
    expect(res?.status).toBe(200);
    return (await res?.json()) as LibraryPayload;
  };

  const plantMount = () => {
    for (let i = 0; i < MOUNTED; i++) {
      const dir = join(root, 'runs', `tide-${i % 10}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `gauge-${i}.txt`), `${i}\n`);
    }
    const res = mounts.mount(join(root, 'runs'));
    if (!res.ok) throw new Error(res.error);
    return { repoKey: res.project.repoKey, mountId: res.mount.mountId };
  };
  const mountedRows = (lib: LibraryPayload) =>
    lib.files.filter((f) => f.href?.startsWith('/mounts/') && f.folder?.startsWith('runs/')).length;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'library-items-data-'));
    root = realpathSync(mkdtempSync(join(tmpdir(), 'library-items-root-')));
    execFileSync('git', ['-C', root, 'init', '-q']);
    WALK_SLICE.entries = SLICE;
    clock = 0;
    handle = createServer({ port: 0, dataDir });
    // A store of its own, as after a restart: nothing walked yet.
    mounts = new MountStore(dataDir, new RepoRegistry(dataDir), { now: () => clock });
    WS = await seedBoard(`http://127.0.0.1:${handle.port}`);
  });

  afterEach(async () => {
    WALK_SLICE.entries = slice;
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it('lets the loop run while a cold read walks the mounted folders', async () => {
    await bind('harborlight-readme', 'README.md');
    plantMount();
    const { turns, value } = await turnsDuring(() => load(ctx()));
    // Positive control: every mounted file is listed, so the turns were taken
    // while a walk ran, not by a walk that never happened.
    expect(mountedRows(value)).toBe(MOUNTED);
    expect(turns).toBeGreaterThanOrEqual(MOUNTED / SLICE);
  });

  it('answers a stale mount listing at once and walks again behind it', async () => {
    await bind('harborlight-readme', 'README.md');
    plantMount();
    const c = ctx();
    await load(c);
    writeFileSync(join(root, 'runs', 'tide-0', 'late.txt'), 'late\n');
    clock += 60_000;
    const has = (lib: LibraryPayload) =>
      lib.files.some((f) => f.name === 'late.txt' && f.folder === 'runs/tide-0');
    const stale = await turnsDuring(() => load(c));
    expect(mountedRows(stale.value)).toBe(MOUNTED);
    expect(has(stale.value)).toBe(false);
    // Control: the walk it started lands, and a later read shows the file.
    await waitFor(async () => has(await load(c)), { describe: 'the rewalked mount' });
  });

  it("lets the loop run while it reads every doc's file and meetings", async () => {
    for (let i = 0; i < DOCS; i++) await bind(`saltmarsh-${i}`, `notes/log-${i}.md`);
    const { turns, value } = await turnsDuring(() => load(ctx()));
    // Positive control: every doc is a row with its file's time read.
    const rows = value.files.filter((f) => f.docId && f.name.startsWith('saltmarsh-'));
    expect(rows.length).toBe(DOCS);
    expect(rows.every((f) => typeof f.at === 'number')).toBe(true);
    // A turn between each slice of ten: eleven for 120 docs.
    expect(turns).toBeGreaterThanOrEqual(DOCS / SLICE - 1);
  });

  it('lists none of a folder once it is unmounted, even inside the walk TTL', async () => {
    await bind('harborlight-readme', 'README.md');
    const planted = plantMount();
    const c = ctx();
    expect(mountedRows(await load(c))).toBe(MOUNTED);
    // Retired in the table without telling the store, so the cached walk
    // still holds the folder's files: the listing alone must drop them.
    expect(mounts.registry.unmount(planted.repoKey, planted.mountId)).toBe(true);
    expect(mountedRows(await load(c))).toBe(0);
  });

  it('refuses to open a listed file deleted since the last walk', async () => {
    await bind('harborlight-readme', 'README.md');
    plantMount();
    writeFileSync(join(root, 'runs', 'tide-0', 'brief.md'), '# Brief\n');
    const c = ctx();
    await load(c);
    const board = handle.tasks.getWorkspace(WS);
    if (!board) throw new Error('no board');
    const open = () =>
      handleLibraryRoutes(c, {
        scope: { workspaceId: WS, rest: 'library/open', board },
        req: new Request(`http://board.example/workspaces/${WS}/library/open`, {
          method: 'POST',
          body: JSON.stringify({ path: 'runs/tide-0/brief.md' }),
        }),
        visitor: null,
      });
    rmSync(join(root, 'runs', 'tide-0', 'brief.md'));
    // Refused, never bound: the root join and the mount both resolve the
    // path on disk before a bind.
    const refused = await open();
    expect(refused?.status).toBeGreaterThanOrEqual(400);
    expect(refused?.status).toBeLessThan(500);
    // Control: the same file, put back, opens.
    writeFileSync(join(root, 'runs', 'tide-0', 'brief.md'), '# Brief\n');
    expect((await open())?.status).toBe(200);
  });
});
