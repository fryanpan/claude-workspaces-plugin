/** `realpathSync` from `real-path.ts` against Bun's own, and the one case it
 *  exists for: on macOS it opens nothing. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  realpathSync as bunRealpathSync,
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from '../src/real-path.ts';
import { makeFifo } from './fifo.ts';
import { buildLinkTree, pathCases } from './harness/path-cases.ts';

let dir = '';
/** The path, or the code it was refused with. */
const answerOf = (real: (path: string) => string, path: string): string => {
  try {
    return real(path);
  } catch (err) {
    return `refused ${(err as NodeJS.ErrnoException).code}`;
  }
};
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code;
  }
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cw-real-path-'));
  mkdirSync(join(dir, 'Folder'));
  writeFileSync(join(dir, 'Folder', 'naïve file.md'), 'x');
  symlinkSync(join(dir, 'Folder'), join(dir, 'link'));
  symlinkSync(join(dir, 'loop-b'), join(dir, 'loop-a'));
  symlinkSync(join(dir, 'loop-a'), join(dir, 'loop-b'));
  writeFileSync(join(dir, 'locked.md'), 'x', { mode: 0o000 });
  mkdirSync(join(dir, 'locked'), { mode: 0o000 });
});
afterAll(() => {
  chmodSync(join(dir, 'locked'), 0o700);
  rmSync(dir, { recursive: true, force: true });
});

describe('realpathSync', () => {
  it('gives the answer Bun gives', () => {
    for (const path of [
      dir,
      join(dir, 'link'),
      join(dir, 'link', 'naïve file.md'),
      `${dir}/link/../Folder/.`,
      '/',
      '.',
    ]) {
      expect(realpathSync(path)).toBe(bunRealpathSync(path));
    }
  });

  it('throws the codes callers look for', () => {
    expect(codeOf(() => realpathSync(join(dir, 'missing.md')))).toBe('ENOENT');
    expect(codeOf(() => realpathSync(join(dir, 'missing', 'deep.md')))).toBe('ENOENT');
    expect(codeOf(() => realpathSync(join(dir, 'Folder', 'naïve file.md', 'x')))).toBe('ENOTDIR');
    expect(codeOf(() => realpathSync(join(dir, 'loop-a')))).toBe('ELOOP');
  });

  it('says where an open descriptor points', () => {
    const fd = openSync(join(dir, 'link', 'naïve file.md'), 'r');
    try {
      expect(realpathSync(`/dev/fd/${fd}`)).toBe(
        bunRealpathSync(join(dir, 'Folder', 'naïve file.md')),
      );
    } finally {
      closeSync(fd);
    }
  });

  // Links in every part of the path, chains, loops, `..` after a link, a
  // missing name, letter case and both Unicode forms. On Linux the two are the
  // same call; the comparison says something only on a Mac.
  it('gives the answer Bun gives for every generated path', () => {
    const tree = join(dir, 'tree');
    mkdirSync(tree);
    buildLinkTree(tree);
    try {
      const differ: string[] = [];
      let resolved = 0;
      const cases = pathCases(tree);
      for (const path of cases) {
        const ours = answerOf(realpathSync, path);
        const bun = answerOf((p) => bunRealpathSync(p), path);
        if (!bun.startsWith('refused')) resolved++;
        if (ours !== bun) differ.push(`${path}: ${ours}, not ${bun}`);
      }
      expect(differ).toEqual([]);
      // Both kinds of answer were compared.
      expect(resolved).toBeGreaterThan(500);
      expect(cases.length - resolved).toBeGreaterThan(500);
    } finally {
      chmodSync(join(tree, 'unlisted'), 0o700);
    }
  });

  // The same file by the names macOS gives it under its data volume, which a
  // containment check would otherwise take for a file somewhere else.
  it.skipIf(process.platform !== 'darwin')('gives one name to a file with two', () => {
    const data = '/System/Volumes/Data';
    const real = bunRealpathSync(dir);
    for (const path of [join(real, 'Folder'), join(real, 'link'), '/Users', '/private/tmp']) {
      for (const long of [`${data}${path}`, `${data.toLowerCase()}${path}`]) {
        expect(answerOf(realpathSync, long)).toBe(answerOf((p) => bunRealpathSync(p), long));
      }
    }
    for (const path of ['/home', `${data}/home`, '/etc/hosts', `${data}/private/etc/hosts`]) {
      expect(answerOf(realpathSync, path)).toBe(answerOf((p) => bunRealpathSync(p), path));
    }
    expect(realpathSync(`${data}/Users`)).toBe('/Users');
    expect(codeOf(() => realpathSync(`/.nofollow${real}`))).toBe('EACCES');
  });

  // An open of a pipe nobody writes to does not return, so an answer for one
  // shows that it was not opened to wait.
  it.skipIf(process.platform !== 'darwin')('answers for a pipe with no writer', () => {
    makeFifo(join(dir, 'pipe'));
    expect(realpathSync(join(dir, 'link', '..', 'pipe'))).toBe(join(bunRealpathSync(dir), 'pipe'));
  });
});
