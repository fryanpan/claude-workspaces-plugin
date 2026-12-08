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
import { createServer } from '../src/server.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const SLICE = 4;
const MOUNTED = 120;
const DOCS = 40;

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
  // In a `finally`: a `work` that throws must still stop the tick, or it
  // re-arms forever and the test process never exits.
  try {
    const value = await work();
    return { turns, value };
  } finally {
    done = true;
  }
}

/**
 * One case's own server, data dir, project and mount store. Every helper
 * closes over THIS case's state, never a variable the next case reassigns: a
 * case that ran past its timeout once kept binding docs into the next case's
 * server and failed that case's setup with a 404. Closing waits out the case's
 * request in flight and makes `bind` throw, so a straggler stops instead of writing
 * anywhere or hanging.
 */
async function openCase() {
  const dataDir = mkdtempSync(join(tmpdir(), 'library-items-data-'));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'library-items-root-')));
  execFileSync('git', ['-C', root, 'init', '-q']);
  const handle = createServer({ port: 0, dataDir });
  let clock = 0;
  let closed = false;
  // The bind in flight, which closing waits for before it stops the server.
  // Stopping it under a request still being handled left the test process
  // unable to exit: a case forced past its timeout held it 150s+ until
  // killed, and the same file held a CI chunk to its 600s deadline.
  let inflight: Promise<unknown> = Promise.resolve();
  // A store of its own, as after a restart: nothing walked yet.
  const mounts = new MountStore(dataDir, new RepoRegistry(dataDir), { now: () => clock });
  const drop = async () => {
    closed = true;
    await inflight;
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  };
  // A setup that fails cleans up after itself: no case owns it yet.
  const WS = await seedBoard(`http://127.0.0.1:${handle.port}`).catch(async (err) => {
    await drop();
    throw err;
  });

  const bind = async (docId: string, rel: string) => {
    if (closed) throw new Error('case closed');
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, `# Riverbend ${docId}\n`);
    const req = fetch(`http://127.0.0.1:${handle.port}/workspaces/${WS}/docs`, {
      method: 'POST',
      headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ docId, type: 'markdown', sourceUrl: abs, title: docId }),
    });
    inflight = req.catch(() => undefined);
    const res = await req;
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

  const board = () => {
    const b = handle.tasks.getWorkspace(WS);
    if (!b) throw new Error('no board');
    return b;
  };

  const load = async (c: LibraryRoutesContext): Promise<LibraryPayload> => {
    const res = await handleLibraryRoutes(c, {
      scope: { workspaceId: WS, rest: 'library/items', board: board() },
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

  return {
    WS,
    root,
    mounts,
    bind,
    ctx,
    board,
    load,
    plantMount,
    close: drop,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const mountedRows = (lib: LibraryPayload) =>
  lib.files.filter((f) => f.href?.startsWith('/mounts/') && f.folder?.startsWith('runs/')).length;

describe('a Library items read on a large board', () => {
  let opened: Awaited<ReturnType<typeof openCase>> | undefined;
  const slice = WALK_SLICE.entries;

  beforeEach(async () => {
    WALK_SLICE.entries = SLICE;
    opened = await openCase();
  });

  afterEach(async () => {
    WALK_SLICE.entries = slice;
    const done = opened;
    opened = undefined;
    await done?.close();
  });

  const caseNow = () => {
    if (!opened) throw new Error('no case open');
    return opened;
  };

  it('lets the loop run while a cold read walks the mounted folders', async () => {
    const { bind, ctx, load, plantMount } = caseNow();
    await bind('harborlight-readme', 'README.md');
    plantMount();
    const { turns, value } = await turnsDuring(() => load(ctx()));
    // Positive control: every mounted file is listed, so the turns were taken
    // while a walk ran, not by a walk that never happened.
    expect(mountedRows(value)).toBe(MOUNTED);
    expect(turns).toBeGreaterThanOrEqual(MOUNTED / SLICE);
  });

  it('answers a stale mount listing at once and walks again behind it', async () => {
    const { bind, ctx, load, plantMount, root, advance } = caseNow();
    await bind('harborlight-readme', 'README.md');
    plantMount();
    const c = ctx();
    await load(c);
    writeFileSync(join(root, 'runs', 'tide-0', 'late.txt'), 'late\n');
    advance(60_000);
    const has = (lib: LibraryPayload) =>
      lib.files.some((f) => f.name === 'late.txt' && f.folder === 'runs/tide-0');
    const stale = await turnsDuring(() => load(c));
    expect(mountedRows(stale.value)).toBe(MOUNTED);
    expect(has(stale.value)).toBe(false);
    // Control: the walk it started lands, and a later read shows the file.
    await waitFor(async () => has(await load(c)), { describe: 'the rewalked mount' });
  });

  it("lets the loop run while it reads every doc's file and meetings", async () => {
    const { bind, ctx, load } = caseNow();
    for (let i = 0; i < DOCS; i++) await bind(`saltmarsh-${i}`, `notes/log-${i}.md`);
    const { turns, value } = await turnsDuring(() => load(ctx()));
    // Positive control: every doc is a row with its file's time read.
    const rows = value.files.filter((f) => f.docId && f.name.startsWith('saltmarsh-'));
    expect(rows.length).toBe(DOCS);
    expect(rows.every((f) => typeof f.at === 'number')).toBe(true);
    // A turn between each slice of four: nine for 40 docs.
    expect(turns).toBeGreaterThanOrEqual(DOCS / SLICE - 1);
  });

  it('lists none of a folder once it is unmounted, even inside the walk TTL', async () => {
    const { bind, ctx, load, plantMount, mounts } = caseNow();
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
    const { bind, ctx, load, plantMount, root, board, WS } = caseNow();
    await bind('harborlight-readme', 'README.md');
    plantMount();
    writeFileSync(join(root, 'runs', 'tide-0', 'brief.md'), '# Brief\n');
    const c = ctx();
    await load(c);
    const open = () =>
      handleLibraryRoutes(c, {
        scope: { workspaceId: WS, rest: 'library/open', board: board() },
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
