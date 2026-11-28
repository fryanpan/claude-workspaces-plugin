/**
 * Recently Created for a file git cannot read for the server: one in a walled
 * lead's repository, and one outside any repository. Through the real routes.
 *
 * In a lead's tree the first bind now asks the sandboxed git, so a file an
 * agent wrote and bound is listed. A doc bound there before that, whose file
 * the agent committed seconds later, says `seededFromFile: true` and is now
 * tracked; its file's birth, seconds before the record, is what lists it.
 * Outside any repository the birth is the only evidence there is.
 *
 * The negative controls: a file born months before its record, outside a
 * repository, stays off; and `library-created-routes.test.ts` keeps a
 * tracked, freshly born file in an ordinary repository off.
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
    // Positive control: the row is listed before the git answer arrives.
    expect((await rowOf(made))?.name).toBe('Quay plan');
    await waitFor(async () => ((await rowOf(made))?.created ?? 0) > 0, {
      describe: "the lead-tree doc's created time",
    });
    // And the answer is kept: the record on disk says the board made it.
    const record = join(dataDir, `${made}.private.json`);
    await waitFor(
      () => existsSync(record) && JSON.parse(readFileSync(record, 'utf8')).seededFromFile === false,
      { describe: 'the persisted flag' },
    );
  });

  it.skipIf(!DARWIN || !BIRTH)(
    'dates a lead-tree doc recorded as bound to an existing file, born seconds before it',
    async () => {
      // The doc made before this fix: the agent wrote the file, bound it, and
      // committed it three seconds later, and the record says
      // `seededFromFile: true`. Committed before the bind here, so the
      // sandboxed git answers tracked and the flag stays true, as it is on disk.
      const root = leadRepo();
      writeFileSync(join(root, 'docs', 'tide-log.md'), '# Tide log\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'tide log');
      const docId = await bindDoc('tide-log', join(root, 'docs', 'tide-log.md'), 'Tide log');
      await waitFor(() => existsSync(join(dataDir, `${docId}.private.json`)));
      const record = JSON.parse(readFileSync(join(dataDir, `${docId}.private.json`), 'utf8'));
      expect(record.seededFromFile).toBe(true);
      const row = await rowOf(docId);
      expect(row?.name).toBe('Tide log');
      expect(row?.created).toBeGreaterThan(0);
    },
  );

  it.skipIf(!BIRTH)(
    'dates a file outside any repository, born just before its record',
    async () => {
      const loose = join(top, `riverbend-${++n}`);
      mkdirSync(loose);
      writeFileSync(join(loose, 'ferry-notes.md'), '# Ferry notes\n');
      const docId = await bindDoc('ferry-notes', join(loose, 'ferry-notes.md'), 'Ferry notes');
      const row = await rowOf(docId);
      expect(row?.name).toBe('Ferry notes');
      expect(row?.created).toBeGreaterThan(0);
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
      const row = await rowOf(docId);
      // Positive control: the row is listed, so the created rule saw it.
      expect(row?.name).toBe('Pier survey');
      expect(row?.created).toBeUndefined();
    },
  );
});
