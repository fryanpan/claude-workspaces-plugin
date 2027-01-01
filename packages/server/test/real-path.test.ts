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

let dir = '';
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

  // A file nobody may read cannot be opened, so an answer for it shows that
  // nothing was. Bun's own version answers EACCES here on macOS.
  it.skipIf(process.platform !== 'darwin')('opens nothing on macOS', () => {
    const real = bunRealpathSync(dir);
    expect(codeOf(() => bunRealpathSync(join(dir, 'locked.md')))).toBe('EACCES');
    expect(realpathSync(join(dir, 'locked.md'))).toBe(join(real, 'locked.md'));
    expect(realpathSync(join(dir, 'locked'))).toBe(join(real, 'locked'));
  });
});
