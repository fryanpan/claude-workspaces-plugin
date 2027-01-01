/**
 * The Library's real routes, against a real git repo: what the listing shows,
 * what the open verb will and will not bind, and what a share visitor is
 * refused. Every refusal is paired with a positive control on the same server
 * — a listed file opens — so a 404 cannot be a listing that never built.
 *
 * The pure build over hand-made sources is `library.test.ts` beside this.
 *
 * All fixtures synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { burstLabel, fileEntries } from '../../workspaces-app/src/board/library-model.ts';
import { heldDrives } from '../src/held-drives.ts';
import { type LibraryPayload, createMarkdownLister } from '../src/library.ts';
import type { ShareTarget } from '../src/middleware/host-guard.ts';
import { MountStore } from '../src/mount-store.ts';
import { RepoRegistry } from '../src/repo-registry.ts';
import {
  type LibraryRoutesContext,
  handleLibraryRoutes,
  libraryRunOutputSource,
} from '../src/routes/workspace-library.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { seedBoard } from './workspace-seed.ts';

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

describe('library routes', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let repo: string;
  let WS = '';

  const at = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${handle.port}${path}`, {
      ...init,
      headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
    });
  const items = async (): Promise<LibraryPayload> => {
    const res = await at(`/workspaces/${WS}/library/items`);
    expect(res.status).toBe(200);
    return (await res.json()) as LibraryPayload;
  };
  const open = (path: string) =>
    at(`/workspaces/${WS}/library/open`, { method: 'POST', body: JSON.stringify({ path }) });

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'library-data-'));
    repo = mkdtempSync(join(tmpdir(), 'library-repo-'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, '.gitignore'), 'private/\n');
    writeFileSync(join(repo, 'handbook.md'), '# Volunteer handbook\n');
    mkdirSync(join(repo, 'docs'));
    writeFileSync(join(repo, 'docs', 'tide-gauge.md'), '# Tide gauge\n');
    mkdirSync(join(repo, 'private'));
    writeFileSync(join(repo, 'private', 'hidden.md'), 'FIXTURE_MARKER\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    handle = createServer({ port: 0, dataDir });
    WS = await seedBoard(`http://127.0.0.1:${handle.port}`);
    const bound = await at(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({
        docId: 'handbook',
        type: 'markdown',
        sourceUrl: join(repo, 'handbook.md'),
        title: 'Volunteer handbook',
      }),
    });
    expect(bound.status).toBe(200);
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(`${repo}-side`, { recursive: true, force: true });
  });

  it('lists the bound doc and the unbound project file, and nothing git ignores', async () => {
    const lib = await items();
    expect(lib.project?.name).toBeTruthy();
    const byName = new Map(lib.files.map((f) => [f.name, f]));
    expect(byName.get('handbook.md')?.href).toMatch(/^\/workspaces\/[^/]+\/docs\//);
    expect(byName.get('tide-gauge.md')?.open).toBe('docs/tide-gauge.md');
    expect(lib.files.some((f) => f.name.includes('hidden'))).toBe(false);
  });

  it('never answers a list with the project left out while its drive is held', async () => {
    const held = spyOn(heldDrives, 'held').mockImplementation((p) =>
      p.startsWith(realpathSync(repo)),
    );
    try {
      // Nothing was listed before the hold, so there is no list to give.
      let clock = 0;
      const lister = createMarkdownLister(() => clock);
      await expect(lister.ready?.(realpathSync(repo))).rejects.toThrow('not answering');
      expect(() => lister(realpathSync(repo))).toThrow('not answering');
      held.mockImplementation(() => false);
      const before = await lister.ready?.(realpathSync(repo));
      expect(before?.some((f) => f.relPath === 'docs/tide-gauge.md')).toBe(true);
      held.mockImplementation(() => true);
      clock += 60_000; // Past its time, it is still the list there is.
      expect(lister(realpathSync(repo))).toEqual(before ?? []);
    } finally {
      held.mockRestore();
    }
  });

  it('makes no doc for a file while another copy of it is on a held drive', async () => {
    const side = `${realpathSync(repo)}-side`;
    git(repo, 'worktree', 'add', '-q', side, '-b', 'side');
    const held = spyOn(heldDrives, 'held').mockImplementation((p) => p.startsWith(side));
    try {
      expect((await open('docs/tide-gauge.md')).status).toBe(503);
    } finally {
      held.mockRestore();
    }
    // Still offered as a file, and it opens with its words.
    const row = (await items()).files.find((f) => f.name === 'tide-gauge.md');
    expect(row?.open).toBe('docs/tide-gauge.md');
    const res = await open('docs/tide-gauge.md');
    expect(res.status).toBe(200);
    const { docId } = (await res.json()) as { docId: string };
    expect(handle.docStore.boundPathOf(docId)).toContain('docs/tide-gauge.md');
  });

  /**
   * A generated burst, end to end: real files written into the repo with the
   * timing a generator leaves — seven files four seconds apart across three
   * sibling folders, its summary four minutes later, ordinary edits around
   * them — read back through the real listing and grouped by the page's own
   * rule. Nothing about the burst is a hand-built record.
   */
  it('collapses a burst of generated files read off disk into one front-page entry', async () => {
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    const write = (rel: string, secondsFromT0: number) => {
      const path = join(repo, rel);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, `# ${rel}\n`);
      utimesSync(path, t0 + secondsFromT0, t0 + secondsFromT0);
    };
    write('handbook.md', 600);
    write('docs/tide-gauge.md', 300);
    write('docs/ferry-schedule.md', 0);
    write('docs/dock-inspection.md', -180);
    write('roundups/2026-09-12-roundup.md', -360);
    const clips = ['heron-post', 'marsh-ledger', 'gull-gazette'];
    for (let i = 0; i < 7; i++) {
      write(`clippings/${clips[i % 3]}/clip-${i + 1}.md`, -600 - i * 4);
    }

    const entries = fileEntries((await items()).files);
    expect(entries.map((e) => (e.kind === 'file' ? e.row.name : `[${burstLabel(e)}]`))).toEqual([
      'handbook.md',
      'tide-gauge.md',
      'ferry-schedule.md',
      'dock-inspection.md',
      '2026-09-12-roundup.md',
      '[7 files in clippings]',
    ]);
    const burst = entries.at(-1);
    expect(burst?.kind === 'burst' ? burst.rows.map((r) => r.open) : []).toEqual(
      Array.from({ length: 7 }, (_, i) => `clippings/${clips[i % 3]}/clip-${i + 1}.md`),
    );
  });

  /**
   * Finding 2, end to end. Opening a file must change nothing about how it is
   * named — not the row, and not the bytes' own address on disk.
   *
   * The second half is a control that was green before the fix too: no code
   * path here has ever renamed a source file, and asserting it is how a later
   * "tidy the filename on bind" stays impossible.
   */
  it('leaves a file named as it was — in the list and on disk — after a doc holds it', async () => {
    const before = (await items()).files.find((f) => f.open === 'docs/tide-gauge.md');
    expect(before?.name).toBe('tide-gauge.md');

    // Bound the way an agent's `attach_markdown` binds one, title and all:
    // the state every board of Bryan's is in, and the one the row read from.
    const bound = await at(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({
        docId: 'tide-gauge',
        type: 'markdown',
        sourceUrl: join(repo, 'docs', 'tide-gauge.md'),
        title: 'Tide gauge notes',
      }),
    });
    expect(bound.status).toBe(200);

    const after = (await items()).files.find((f) => f.name === 'tide-gauge.md');
    // Same label, now a doc of this board rather than a file to open.
    expect(after?.href).toMatch(/^\/workspaces\/[^/]+\/docs\//);
    expect(after?.open).toBeUndefined();
    expect(readdirSync(join(repo, 'docs'))).toEqual(['tide-gauge.md']);
  });

  /**
   * Finding 1, on the real path: the row's time is the FILE's, so backdating
   * the bytes moves it. Before, a bound doc's row read the doc's own activity
   * and this assertion could not have been written.
   */
  it('reads a bound doc row from its file on disk, not the doc activity', async () => {
    const bound = () => items().then((l) => l.files.find((f) => f.name === 'handbook.md'));
    const first = await bound();
    expect(typeof first?.at).toBe('number');

    const when = new Date(Date.now() - 9 * 86_400_000);
    utimesSync(join(repo, 'handbook.md'), when, when);
    const second = await bound();
    expect(second?.at).toBe(when.getTime());
  });

  /**
   * `throwIfNoEntry: false` suppresses only ENOENT. A bound path whose parent
   * has become a file throws ENOTDIR, as an unreadable one throws EACCES — and
   * the page owes the reader every OTHER row regardless, with this one's time
   * simply unknown. Verified against the pre-catch code: it answered 500.
   */
  it('keeps listing when a bound path cannot be stat-ed at all', async () => {
    const bound = await at(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({
        docId: 'tide',
        type: 'markdown',
        sourceUrl: join(repo, 'docs', 'tide-gauge.md'),
        title: 'Tide gauge notes',
      }),
    });
    expect(bound.status).toBe(200);
    // Its whole folder is now a file, so stat-ing through it throws.
    rmSync(join(repo, 'docs'), { recursive: true, force: true });
    writeFileSync(join(repo, 'docs'), 'not a folder any more\n');

    const lib = await items();
    const row = lib.files.find((f) => f.href?.includes('tide'));
    expect(row?.at).toBeUndefined();
    // The positive control: the OTHER bound row still carries its own time,
    // so the page is whole rather than uniformly timeless.
    expect(typeof lib.files.find((f) => f.name === 'handbook.md')?.at).toBe('number');
  });

  it('lists a discussion huddle under meetings', async () => {
    const huddle = await at(`/workspaces/${WS}/huddles`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'discussion' }),
    });
    expect(huddle.status).toBe(200);
    const lib = await items();
    expect(lib.meetings).toHaveLength(1);
  });

  it('opens a listed file into a doc on this board, once', async () => {
    const first = await open('docs/tide-gauge.md');
    expect(first.status).toBe(200);
    const { docId, href } = (await first.json()) as { docId: string; href: string };
    expect(href).toBe(`/workspaces/${WS}/docs/${docId}`);
    // The page it names answers, so the tap lands on a doc rather than a 404.
    const page = await at(`/workspaces/${WS}/docs/${encodeURIComponent(docId)}?format=json`);
    expect(page.status).toBe(200);
    // Now it is the board's doc: listed once, as a doc. A second open of the
    // same path — a link on a Home item tapped twice — lands on that doc
    // rather than minting a twin.
    const lib = await items();
    const rows = lib.files.filter((f) => f.href === href || f.open === 'docs/tide-gauge.md');
    expect(rows).toEqual([expect.objectContaining({ href })]);
    const again = await open('docs/tide-gauge.md');
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ docId, href });
    const after = (await items()).files.filter((f) => f.name === 'tide-gauge.md');
    expect(after).toHaveLength(1);
  });

  it('opens a mounted file from the checkout its mount recorded', async () => {
    // A second working copy of the same project, holding a file the main
    // checkout does not have. Only the mount lists it, so only the mount
    // knows which bytes the path means.
    const side = `${repo}-side`;
    git(repo, 'worktree', 'add', '-q', side, '-b', 'side');
    mkdirSync(join(side, 'notes'));
    writeFileSync(join(side, 'notes', 'survey.md'), '# Saltmarsh survey\n\nSide-checkout copy.\n');
    const mounted = await at('/api/mounts', {
      method: 'POST',
      body: JSON.stringify({ path: join(side, 'notes') }),
    });
    expect(mounted.status).toBe(200);

    const lib = await items();
    const listed = lib.files.find((f) => f.open === 'notes/survey.md');
    // Listed from the side checkout: the main one has no such file. A project
    // file the board did not make carries no created time.
    expect(listed?.at).toBeGreaterThan(0);
    expect(listed?.created).toBeUndefined();
    // Positive control on the same server: the main checkout's own file opens.
    expect((await open('docs/tide-gauge.md')).status).toBe(200);

    const res = await open('notes/survey.md');
    expect(res.status).toBe(200);
    const { docId } = (await res.json()) as { docId: string };
    const page = await at(`/workspaces/${WS}/docs/${encodeURIComponent(docId)}?format=json`);
    expect(page.status).toBe(200);
    const doc = (await page.json()) as { meta: { sourceUrl?: string } };
    // The bytes bound are the side checkout's. Joining the path to the MAIN
    // checkout instead would bind a file that is not there at all.
    expect(doc.meta.sourceUrl).toBe(realpathSync(join(side, 'notes', 'survey.md')));
    expect(readFileSync(join(side, 'notes', 'survey.md'), 'utf8')).toContain('Side-checkout copy.');
  });

  /**
   * The two callers a `fetch` to the test server cannot be: a share visitor,
   * and somebody arriving on a socket that is not this machine. Both are
   * driven through `handleLibraryRoutes` with the context stubbed — the same
   * shape `mount-routes.test.ts` uses — because a fetch here always arrives
   * on 127.0.0.1 as the board's owner, and a `cf-ray` header on a localhost
   * Host is refused by the host guard long before this handler.
   */
  describe('gates a real socket cannot reach', () => {
    const ctxFor = (address: string): LibraryRoutesContext => ({
      docStore: handle.docStore,
      taskStore: handle.tasks,
      taskProjection: handle.projection,
      mounts: new MountStore(dataDir, new RepoRegistry(dataDir)),
      dataDir,
      j: (status, body) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      safeJson: async (r) => (await r.json()) as Record<string, unknown>,
      unfileFromDefault: () => {},
      markdownFiles: createMarkdownLister(),
      requestAddress: () => address,
    });
    const scopeFor = (rest: string) => {
      const board = handle.tasks.getWorkspace(WS);
      if (!board) throw new Error('no board');
      return { workspaceId: WS, rest, board };
    };
    const ask = (ctx: LibraryRoutesContext, rest: string, visitor: ShareTarget | null) =>
      handleLibraryRoutes(ctx, {
        scope: scopeFor(rest),
        req: new Request(`http://board.example/workspaces/${WS}/${rest}`, {
          ...(rest === 'library/open'
            ? { method: 'POST', body: JSON.stringify({ path: 'docs/tide-gauge.md' }) }
            : {}),
        }),
        visitor,
      });

    it('refuses a share visitor the open verb', async () => {
      const ctx = ctxFor('127.0.0.1');
      const visitor = { workspaceId: WS } as ShareTarget;
      // Positive control on the same context: the owner is answered.
      expect((await ask(ctx, 'library/open', null))?.status).toBe(200);
      expect((await ask(ctx, 'library/open', visitor))?.status).toBe(403);
    });

    it("lists for a share visitor only what is filed, never the project's files", async () => {
      // Loopback on purpose: a visitor's list is narrowed because they are a
      // visitor, not because of where the socket came from.
      const ctx = ctxFor('127.0.0.1');
      type Lib = { project: unknown; files: Array<{ open?: string; href?: string }> };
      const owner = (await (await ask(ctx, 'library/items', null))?.json()) as Lib;
      // The control: the owner's list has a project and a file to bind.
      expect(owner.project).not.toBeNull();
      expect(owner.files.some((f) => f.open !== undefined)).toBe(true);
      const res = await ask(ctx, 'library/items', { workspaceId: WS } as ShareTarget);
      expect(res?.status).toBe(200);
      const text = (await res?.text()) ?? '';
      const lib = JSON.parse(text) as Lib;
      expect(lib.project).toBeNull();
      expect(lib.files.every((f) => f.open === undefined && f.href !== undefined)).toBe(true);
      expect(text).not.toContain(repo);
    });

    it('lists a local-only project on the box and not a file of it off the box', async () => {
      const priv = await at('/api/mounts/privacy', {
        method: 'PUT',
        body: JSON.stringify({ path: repo, privacy: 'local-only' }),
      });
      expect(priv.status).toBe(200);

      const onBox = (await (await ask(ctxFor('127.0.0.1'), 'library/items', null))?.json()) as
        | LibraryPayload
        | undefined;
      expect(onBox?.project?.name).toBeTruthy();
      expect(onBox?.files.some((f) => f.open === 'docs/tide-gauge.md')).toBe(true);

      // Off the box the project's file NAMES are the first thing that would
      // leave: the page falls back to the docs already filed on the board.
      const away = (await (await ask(ctxFor('100.64.0.7'), 'library/items', null))?.json()) as
        | LibraryPayload
        | undefined;
      expect(away?.project).toBeNull();
      expect(away?.files.some((f) => f.open !== undefined)).toBe(false);
      expect(away?.files.map((f) => f.name)).toEqual(['Volunteer handbook']);
      // And the verb refuses what the listing no longer offers.
      expect((await ask(ctxFor('100.64.0.7'), 'library/open', null))?.status).toBe(404);
    });

    /**
     * Names are the first thing a local-only folder would leak, and one
     * folder's are hidden without hiding the project's others.
     */
    it('hides a local-only mount\u2019s file names off the box and keeps the rest listed', async () => {
      mkdirSync(join(repo, 'riverbend'));
      writeFileSync(join(repo, 'riverbend', 'brief.md'), '# Riverbend brief\n');
      mkdirSync(join(repo, 'harborlight'));
      writeFileSync(join(repo, 'harborlight', 'notes.md'), '# Harborlight notes\n');
      const mountAt = async (rel: string): Promise<string> => {
        const r = await at('/api/mounts', {
          method: 'POST',
          body: JSON.stringify({ path: join(repo, rel) }),
        });
        expect(r.status).toBe(200);
        return ((await r.json()) as { mountId: string }).mountId;
      };
      await mountAt('riverbend');
      const shut = await mountAt('harborlight');

      const namesOffBox = async (): Promise<string[]> => {
        const lib = (await (await ask(ctxFor('100.64.0.7'), 'library/items', null))?.json()) as
          | LibraryPayload
          | undefined;
        return (lib?.files ?? []).map((f) => f.name);
      };
      // The control: with nothing marked, both mounts' files are listed.
      expect(await namesOffBox()).toContain('notes.md');
      expect(await namesOffBox()).toContain('brief.md');

      const priv = await at('/api/mounts/privacy', {
        method: 'PUT',
        body: JSON.stringify({ path: repo, mountId: shut, privacy: 'local-only' }),
      });
      expect(priv.status).toBe(200);

      const after = await namesOffBox();
      expect(after).not.toContain('notes.md');
      expect(after).toContain('brief.md');
      // On the box the marked folder is listed as it always was.
      const onBox = (await (await ask(ctxFor('127.0.0.1'), 'library/items', null))?.json()) as
        | LibraryPayload
        | undefined;
      expect((onBox?.files ?? []).map((f) => f.name)).toContain('notes.md');

      /**
       * The second reader of the same listing. A run's output item is read
       * with a FRESH lister rather than the page's cache, and it lands on a
       * queue a share visitor can read — so the hidden folder has to be
       * dropped there too, and it is the reader most likely to miss it.
       */
      const runFiles = libraryRunOutputSource(ctxFor('127.0.0.1'), (id) =>
        handle.tasks.getWorkspace(id),
      ).files(WS);
      const runPaths = (runFiles ?? []).map((f) => f.relPath);
      expect(runPaths).toContain('riverbend/brief.md');
      expect(runPaths).not.toContain('harborlight/notes.md');
    });
  });

  it('refuses a path the listing does not offer', async () => {
    // Positive control on the same server: a listed path opens.
    expect((await open('docs/tide-gauge.md')).status).toBe(200);
    expect((await open('private/hidden.md')).status).toBe(404);
    expect((await open('../outside.md')).status).toBe(404);
    expect((await open('')).status).toBe(400);
    // A path a doc of this board already holds is not offered, and opens
    // that doc.
    const row = (await items()).files.find((f) => f.name === 'handbook.md');
    const held = await open('handbook.md');
    expect(held.status).toBe(200);
    expect(((await held.json()) as { href: string }).href).toBe(row?.href ?? 'no row');
  });
});
