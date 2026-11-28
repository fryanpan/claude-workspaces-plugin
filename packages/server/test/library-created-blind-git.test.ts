/**
 * Recently Created for a file git cannot read for the server: one in a walled
 * lead's repository, and one outside any repository. Through the real routes.
 *
 * The first bind decides once and records what decided it. In a lead's tree
 * the sandboxed git answers: a file an agent wrote and bound is listed, and a
 * tracked one stays off however fresh. Outside any repository the file's
 * birth time against the record decides, read at the bind, so a later save
 * (which renames a new file in place) does not undo it. A doc recorded
 * before the fix, in a tree git could not read then, is listed by its birth
 * time and settled at its next bind.
 *
 * The negative controls: a tracked file in a lead's tree and a file born
 * months before its record stay off; `library-created-routes.test.ts` keeps
 * a tracked, freshly born file in an ordinary repository off.
 *
 * All fixtures synthetic.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardSocketRoots, boardSocketRootsPath } from '../src/board-socket-roots.ts';
import type { LibraryPayload } from '../src/library.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const DARWIN = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
const top = realpathSync(mkdtempSync(join(tmpdir(), 'library-blind-git-')));
/** Whether this filesystem reports a birth time at all. */
const BIRTH = (() => {
  const probe = join(top, 'probe');
  writeFileSync(probe, '');
  return statSync(probe).birthtimeMs > 0;
})();
const roots = new BoardSocketRoots(boardSocketRootsPath(join(top, 'roots')), undefined, undefined, {
  home: join(top, 'home'),
  uid: 4242,
  realpath: (p) => realpathSync.native(p),
});
const removeRoots = boundFiles.guards.add(roots);
afterAll(() => {
  removeRoots();
  rmSync(top, { recursive: true, force: true });
});

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Alice',
      GIT_AUTHOR_EMAIL: 'alice@example.invalid',
      GIT_COMMITTER_NAME: 'Alice',
      GIT_COMMITTER_EMAIL: 'alice@example.invalid',
    },
  });

let n = 0;

describe('library created time where git cannot read for the server', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let WS = '';

  const at = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${handle.port}${path}`, {
      ...init,
      headers: { host: `localhost:${handle.port}`, 'content-type': 'application/json' },
    });
  /** The doc's row. A doc outside the board's project is named by its title. */
  const rowOf = async (docId: string) => {
    const res = await at(`/workspaces/${WS}/library/items`);
    expect(res.status).toBe(200);
    return ((await res.json()) as LibraryPayload).files.find((f) => f.docId === docId);
  };
  const bindDoc = async (docId: string, path: string, title: string): Promise<string> => {
    const res = await at(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({ docId, type: 'markdown', sourceUrl: path, title }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { docId: string }).docId;
  };
  /** A committed repository registered as a lead's root. */
  const recordOf = (docId: string) => {
    const path = join(dataDir, `${docId}.private.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  };
  /** Wait until the doc's record on disk has settled, then return it. */
  const settled = async (docId: string) =>
    waitFor(() => (recordOf(docId)?.seededFromFileBy ? recordOf(docId) : undefined), {
      describe: `${docId}'s settled record`,
    });
  /** Restart with the doc's record as the old server left it: true, and
   *  nothing saying what decided it. */
  const asLegacy = async (docId: string) => {
    await handle.stop();
    const record = recordOf(docId);
    record.seededFromFile = true;
    record.seededFromFileBy = undefined;
    writeFileSync(join(dataDir, `${docId}.private.json`), JSON.stringify(record));
    handle = createServer({ port: 0, dataDir });
  };
  const leadRepo = (): string => {
    n += 1;
    const root = join(top, `harborlight-${n}`);
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'handbook.md'), '# Handbook\n');
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    expect(roots.set(`w-lead-${n}`, [root]).ok).toBe(true);
    return root;
  };

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'library-blind-git-data-'));
    handle = createServer({ port: 0, dataDir });
    WS = await seedBoard(`http://127.0.0.1:${handle.port}`);
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.skipIf(!DARWIN)("dates a file an agent wrote in a lead's tree and then bound", async () => {
    const root = leadRepo();
    writeFileSync(join(root, 'docs', 'quay-plan.md'), '# Quay plan\n');
    const made = await bindDoc('quay-plan', join(root, 'docs', 'quay-plan.md'), 'Quay plan');
    expect(await settled(made)).toMatchObject({ seededFromFile: false, seededFromFileBy: 'git' });
    const row = await rowOf(made);
    expect(row?.name).toBe('Quay plan');
    expect(row?.created).toBeGreaterThan(0);
  });

  it.skipIf(!DARWIN)("gives none to a tracked file in a lead's tree, however fresh", async () => {
    // A pull leaves a tracked file born seconds ago: git, not the birth, decides.
    const root = leadRepo();
    writeFileSync(join(root, 'docs', 'tide-log.md'), '# Tide log\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'tide log');
    const docId = await bindDoc('tide-log', join(root, 'docs', 'tide-log.md'), 'Tide log');
    expect(await settled(docId)).toMatchObject({ seededFromFile: true, seededFromFileBy: 'git' });
    const row = await rowOf(docId);
    expect(row?.name).toBe('Tide log');
    expect(row?.created).toBeUndefined();
  });

  it.skipIf(!DARWIN || !BIRTH)(
    'backfills a lead-tree doc recorded before the fix, then settles it at its next bind',
    async () => {
      // The doc as the old server left it: an agent wrote the file, bound it
      // while git was barred, and committed it seconds later. Its record says
      // `seededFromFile: true` with nothing saying what decided it.
      const root = leadRepo();
      const path = join(root, 'docs', 'ferry-plan.md');
      writeFileSync(path, '# Ferry plan\n');
      const docId = await bindDoc('ferry-plan', path, 'Ferry plan');
      await settled(docId);
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'ferry plan');
      await asLegacy(docId);

      // Before anything opens it, the Library reads the birth time.
      expect(recordOf(docId)).toMatchObject({ seededFromFile: true });
      expect(recordOf(docId).seededFromFileBy).toBeUndefined();
      expect((await rowOf(docId))?.created).toBeGreaterThan(0);
      // Opening it binds it, and the bind writes the answer down.
      handle.docStore.get(docId);
      expect(await settled(docId)).toMatchObject({
        seededFromFile: false,
        seededFromFileBy: 'birth',
      });
    },
  );

  it.skipIf(!BIRTH)(
    'keeps a file outside any repository dated after a save renames it',
    async () => {
      const loose = join(top, `riverbend-${++n}`);
      mkdirSync(loose);
      const path = join(loose, 'ferry-notes.md');
      writeFileSync(path, '# Ferry notes\n\nThe ferry runs hourly.\n');
      const docId = await bindDoc('ferry-notes', path, 'Ferry notes');
      expect(await settled(docId)).toMatchObject({
        seededFromFile: false,
        seededFromFileBy: 'birth',
      });
      const createdAt = handle.docStore.get(docId)?.meta.createdAt ?? 0;
      expect(
        handle.docStore.docEdits.findAndReplace(docId, { find: 'hourly', replace: 'twice an hour' })
          .ok,
      ).toBe(true);
      await waitFor(() => readFileSync(path, 'utf8').includes('twice an hour'), {
        describe: 'the write-back',
      });
      // The premise: the save put a new file in place, born after the record,
      // so a birth time read now would no longer date it.
      expect(statSync(path).birthtimeMs).toBeGreaterThan(createdAt);
      const row = await rowOf(docId);
      expect(row?.name).toBe('Ferry notes');
      expect(row?.created).toBe(createdAt);
    },
  );

  it.skipIf(!DARWIN || !BIRTH)(
    'gives none to a file outside any repository born long before its record',
    async () => {
      const loose = join(top, `saltmarsh-${++n}`);
      mkdirSync(loose);
      const path = join(loose, 'pier-survey.md');
      writeFileSync(path, '# Pier survey\n');
      // An earlier mtime moves an APFS birth time back with it.
      const LONG_AGO = Date.UTC(2026, 0, 5) / 1000;
      utimesSync(path, LONG_AGO, LONG_AGO);
      expect(statSync(path).birthtimeMs).toBe(LONG_AGO * 1000);
      const docId = await bindDoc('pier-survey', path, 'Pier survey');
      expect(await settled(docId)).toMatchObject({
        seededFromFile: true,
        seededFromFileBy: 'birth',
      });
      const row = await rowOf(docId);
      expect(row?.name).toBe('Pier survey');
      expect(row?.created).toBeUndefined();
    },
  );

  it.skipIf(!DARWIN)(
    'settles a legacy lead-tree doc whose untracked file was saved since, by git',
    async () => {
      // A save moved the birth past the record, so only git can list it now.
      const root = leadRepo();
      const path = join(root, 'docs', 'jetty-notes.md');
      writeFileSync(path, '# Jetty notes\n\nThe jetty opens at dawn.\n');
      const docId = await bindDoc('jetty-notes', path, 'Jetty notes');
      await settled(docId);
      const createdAt = handle.docStore.get(docId)?.meta.createdAt ?? 0;
      expect(
        handle.docStore.docEdits.findAndReplace(docId, { find: 'dawn', replace: 'noon' }).ok,
      ).toBe(true);
      await waitFor(() => readFileSync(path, 'utf8').includes('noon'), {
        describe: 'the write-back',
      });
      if (BIRTH) expect(statSync(path).birthtimeMs).toBeGreaterThan(createdAt);
      await asLegacy(docId);
      handle.docStore.get(docId);
      expect(await settled(docId)).toMatchObject({
        seededFromFile: false,
        seededFromFileBy: 'git',
      });
      expect((await rowOf(docId))?.created).toBe(createdAt);
    },
  );

  it('leaves a fresh file in an ordinary repository undated, and undecided, when git fails', async () => {
    // Git can read this repository, so a failure there is not "git cannot
    // tell": the birth decides nothing, and the next bind asks again.
    n += 1;
    const broken = join(top, `breakwater-${n}`);
    mkdirSync(broken);
    git(broken, 'init', '-q');
    writeFileSync(join(broken, 'pier-log.md'), '# Pier log\n');
    git(broken, 'add', '-A');
    git(broken, 'commit', '-q', '-m', 'base');
    writeFileSync(join(broken, '.git', 'index'), 'not an index');
    const docId = await bindDoc('pier-log', join(broken, 'pier-log.md'), 'Pier log');
    // Witness, bound after it in a healthy repository: once its git answer
    // has landed, the broken one's has too.
    const healthy = join(top, `harbour-${n}`);
    mkdirSync(healthy);
    git(healthy, 'init', '-q');
    writeFileSync(join(healthy, 'quay-log.md'), '# Quay log\n');
    const witness = await bindDoc('quay-log', join(healthy, 'quay-log.md'), 'Quay log');
    expect(await settled(witness)).toMatchObject({
      seededFromFile: false,
      seededFromFileBy: 'git',
    });
    expect(recordOf(docId)).toMatchObject({ seededFromFile: true });
    expect(recordOf(docId).seededFromFileBy).toBeUndefined();
    expect((await rowOf(docId))?.created).toBeUndefined();
  });
});
