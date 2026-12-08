/**
 * A restart does not rebuild a client the last boot already built.
 *
 * On 8 December each prod boot spent 296–450s building the client on a
 * loaded Mac, and each watchdog restart started the next boot from scratch.
 * These run successive boots against one release root — the only thing that
 * crosses from one supervisor to the next — with a fake build that counts its
 * calls and writes a complete dist, so "rebuilt" is a number, not a log line.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentClientRelease, readPublishLedger } from '../src/client-release.ts';
import type { DeploySource } from '../src/deploy-source.ts';
import { prepareBootClient, reusableClientRelease } from '../src/supervisor-client-build.ts';

const WIDGET = [
  'widget.iife.js',
  'widget.esm.js',
  'mockup-live.js',
  'mic.js',
  'voice.js',
  'edit.js',
];
const APP = ['app.js', 'index.html', 'sw.js', 'manifest.webmanifest'];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** One checkout's dist dirs and one release root, plus a counting build. */
function machine() {
  const base = mkdtempSync(join(tmpdir(), 'cw-boot-client-'));
  dirs.push(base);
  const sources = { widget: join(base, 'widget-dist'), markdownApp: join(base, 'app-dist') };
  const root = join(base, 'client');
  const builds: string[] = [];
  let fail: string | null = null;
  const build = async (pkg: 'widget' | 'workspaces-app'): Promise<number | null> => {
    builds.push(pkg);
    if (pkg === fail) return 1;
    const [dir, files] = pkg === 'widget' ? [sources.widget, WIDGET] : [sources.markdownApp, APP];
    mkdirSync(dir, { recursive: true });
    for (const f of files) writeFileSync(join(dir, f), `// build ${builds.length}\n`);
    return 0;
  };
  /** One supervisor generation's client step. */
  const boot = (deploySource: DeploySource | null, force = false) =>
    prepareBootClient({ root, sources, deploySource, force, build, log: () => {} });
  return {
    root,
    builds,
    boot,
    failNext: (pkg: string | null) => {
      fail = pkg;
    },
  };
}

const AT = { sourceRef: '141bb550c' };

describe('a finished client build survives the server being killed', () => {
  it('the boot after a restart reuses the release instead of rebuilding', async () => {
    const m = machine();
    const first = await m.boot(AT);
    expect(m.builds).toEqual(['widget', 'workspaces-app']);
    expect(first.reused).toBe(false);
    // The watchdog kills the server here; the next supervisor runs the same step.
    const second = await m.boot(AT);
    expect(m.builds).toHaveLength(2);
    expect(second.reused).toBe(true);
    expect(second.stale).toBe(false);
    // `current` resolves through realpath, so compare the release ids.
    const id = (dir: string | null) => dir?.split('/').pop();
    expect(id(second.releaseDir)).toBe(id(first.releaseDir) as string);
    expect(currentClientRelease(m.root)?.id).toBe(id(first.releaseDir) as string);
    expect(readPublishLedger(m.root)?.consecutiveFailures).toBe(0);
  });

  it('a reuse after a recorded build failure clears the stale-client alarm', async () => {
    const m = machine();
    await m.boot(AT);
    // A later attempt failed and was recorded, e.g. a forced rebuild that broke.
    m.failNext('widget');
    await m.boot(AT, true);
    expect(readPublishLedger(m.root)?.consecutiveFailures).toBe(1);
    m.failNext(null);
    const reused = await m.boot(AT);
    expect(reused.reused).toBe(true);
    expect(readPublishLedger(m.root)?.consecutiveFailures).toBe(0);
  });

  it('three restarts in a row cost one build', async () => {
    const m = machine();
    for (let i = 0; i < 4; i++) await m.boot(AT);
    expect(m.builds).toEqual(['widget', 'workspaces-app']);
  });

  it('CONTROL: a new commit builds', async () => {
    const m = machine();
    await m.boot(AT);
    const next = await m.boot({ sourceRef: '9a4fad8dc' });
    expect(next.reused).toBe(false);
    expect(m.builds).toHaveLength(4);
  });

  it('CONTROL: a dirty tree, an unknown source and a forced rebuild all build', async () => {
    const m = machine();
    await m.boot(AT);
    await m.boot({ sourceRef: '141bb550c-dirty', dirtyPaths: ['packages/core/src/x.ts'] });
    expect(m.builds).toHaveLength(4);
    // The dirty build published a -dirty release, so a clean AT no longer matches either.
    await m.boot(AT);
    expect(m.builds).toHaveLength(6);
    await m.boot(null);
    expect(m.builds).toHaveLength(8);
    await m.boot(AT, true);
    expect(m.builds).toHaveLength(10);
  });

  it('CONTROL: a failed build publishes nothing, so the next boot builds again', async () => {
    const m = machine();
    m.failNext('workspaces-app');
    const first = await m.boot(AT);
    expect(first.stale).toBe(true);
    m.failNext(null);
    const second = await m.boot(AT);
    expect(second.reused).toBe(false);
    expect(m.builds).toHaveLength(4);
  });
});

describe('reusableClientRelease says why it will not reuse', () => {
  it('names a release that lost a file', async () => {
    const m = machine();
    const first = await m.boot(AT);
    rmSync(join(first.releaseDir as string, 'widget', 'mic.js'));
    const v = reusableClientRelease({ root: m.root, deploySource: AT });
    expect(v.reuse).toBe(false);
    if (!v.reuse) expect(v.reason).toContain('mic.js');
  });

  it('names an empty root', () => {
    const m = machine();
    const v = reusableClientRelease({ root: m.root, deploySource: AT });
    expect(v).toEqual({ reuse: false, reason: 'no release is live' });
  });
});
