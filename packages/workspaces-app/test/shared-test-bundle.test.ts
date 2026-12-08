/**
 * One app build per CI browser job (scripts/shared-test-bundle.ts): the first
 * finished build becomes the shared bundle, later builds link to it, and a
 * build that does not share behaves exactly as before.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  READY,
  SHARED_BUNDLE_ENV,
  buildShared,
  sharedBundleDir,
} from '../scripts/shared-test-bundle.ts';

let root = '';
let shared = '';
const env = () => ({ [SHARED_BUNDLE_ENV]: shared });
/** A stand-in for build.ts's build: the app.js a finished build has, and a
 *  note of who built it. */
const fakeBuild = (dist: string, who: string, calls: string[]) => async () => {
  calls.push(who);
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'app.js'), '');
  writeFileSync(join(dist, BY), who);
};
const BY = 'built-by.txt';
const builtBy = (dist: string) => readFileSync(join(dist, BY), 'utf8');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shared-bundle-'));
  shared = join(root, 'shared', 'app');
});

describe('which builds share', () => {
  it('shares only an --outdir build, outside --watch, with the variable set', () => {
    expect(sharedBundleDir(env(), true, false)).toBe(shared);
    expect(sharedBundleDir({}, true, false)).toBeNull();
    expect(sharedBundleDir({ [SHARED_BUNDLE_ENV]: '  ' }, true, false)).toBeNull();
    expect(sharedBundleDir(env(), false, false)).toBeNull();
    expect(sharedBundleDir(env(), true, true)).toBeNull();
  });
});

describe('buildShared', () => {
  it('builds every time, into the folder asked for, when it does not share', async () => {
    const calls: string[] = [];
    const a = join(root, 'a');
    const b = join(root, 'b');
    await buildShared(a, true, false, fakeBuild(a, 'a', calls), {});
    await buildShared(b, true, false, fakeBuild(b, 'b', calls), {});
    expect(calls).toEqual(['a', 'b']);
    expect(lstatSync(a).isSymbolicLink()).toBe(false);
    expect(existsSync(shared)).toBe(false);
  });

  it('publishes the first build and links every later one to it', async () => {
    const calls: string[] = [];
    const first = join(root, 'first', 'app');
    const second = join(root, 'second', 'app');
    await buildShared(first, true, false, fakeBuild(first, 'first', calls), env());
    await buildShared(second, true, false, fakeBuild(second, 'second', calls), env());
    // CONTROL: only the first build ran.
    expect(calls).toEqual(['first']);
    expect(existsSync(join(shared, READY))).toBe(true);
    for (const dist of [first, second]) {
      expect(lstatSync(dist).isSymbolicLink()).toBe(true);
      expect(builtBy(dist)).toBe('first');
    }
  });

  it('keeps a build that finished second where it was built', async () => {
    const calls: string[] = [];
    const late = join(root, 'late', 'app');
    // Somebody else published while this one was building.
    const build = async () => {
      await fakeBuild(late, 'late', calls)();
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, BY), 'early');
      writeFileSync(join(shared, READY), '');
    };
    await buildShared(late, true, false, build, env());
    expect(calls).toEqual(['late']);
    expect(lstatSync(late).isSymbolicLink()).toBe(false);
    expect(builtBy(late)).toBe('late');
    expect(builtBy(shared)).toBe('early');
  });

  it('keeps its own build when the shared folder fills between its check and its rename', async () => {
    const calls: string[] = [];
    const racer = join(root, 'racer', 'app');
    // A folder already there and not empty: the rename that publishes fails.
    const build = async () => {
      await fakeBuild(racer, 'racer', calls)();
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, BY), 'other');
    };
    await buildShared(racer, true, false, build, env());
    expect(lstatSync(racer).isSymbolicLink()).toBe(false);
    expect(builtBy(racer)).toBe('racer');
    expect(builtBy(shared)).toBe('other');
  });

  it('publishes nothing from a build that emitted no app.js', async () => {
    const broken = join(root, 'broken');
    await buildShared(broken, true, false, async () => mkdirSync(broken), env());
    expect(existsSync(shared)).toBe(false);
  });
});
