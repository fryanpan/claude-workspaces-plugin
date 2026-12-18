/**
 * The project machine's image installs from bun.lock as committed. The build
 * stage copies a chosen set of paths and then runs `bun install
 * --frozen-lockfile`; a root workspace glob whose folder is not copied makes
 * bun see a different workspace set from the lockfile's, and it refuses the
 * build. That is how CI's first Fly deploy of a project failed on 14 Nov, after
 * `templates/*` became a workspace and the Dockerfile never copied it.
 *
 * This lays out exactly what the Dockerfile's build-stage COPY lines name and
 * runs the same install in dry-run mode, which reads the lockfile and the
 * workspace manifests without fetching anything. The second half runs
 * image-install.sh and image-bundle.sh, the build's install and bundles with
 * their time limits, on a stand-in bun.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const REPO = join(import.meta.dir, '../../..');

/** The build stage's `COPY <src...> <dest>` lines, sources relative to the repo. */
function buildStageCopies(dockerfile: string): string[] {
  const sources: string[] = [];
  let inBuild = false;
  for (const line of dockerfile.split('\n')) {
    if (/^FROM\b/.test(line)) inBuild = /\bAS build\b/.test(line);
    if (!inBuild) continue;
    const m = /^COPY\s+(?!--)(.+)$/.exec(line.trim());
    if (!m?.[1]) continue;
    const parts = m[1].split(/\s+/);
    sources.push(...parts.slice(0, -1));
  }
  return sources;
}

function layOut(sources: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'cw-image-install-'));
  for (const src of sources) {
    const from = join(REPO, src);
    const to = join(dir, src);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, {
      recursive: statSync(from).isDirectory(),
      filter: (p) => !/[\\/](node_modules|dist|\.coverage)([\\/]|$)/.test(p),
    });
  }
  return dir;
}

function frozenInstall(dir: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, ['install', '--frozen-lockfile', '--dry-run'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, '.bun-cache') },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('project machine image', () => {
  const sources = buildStageCopies(
    readFileSync(join(REPO, 'infra/project-machine/Dockerfile'), 'utf8'),
  );

  it('copies what a frozen install of bun.lock needs', () => {
    const dir = layOut(sources);
    try {
      const r = frozenInstall(dir);
      if (r.status !== 0) throw new Error(r.out);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('fails the same install when a workspace folder is left out (positive control)', () => {
    const dir = layOut(sources.filter((s) => s !== 'templates'));
    try {
      const r = frozenInstall(dir);
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/lockfile had changes, but lockfile is frozen/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

/** Runs one of the image's scripts with a stand-in `bun` that does `body`, given its try number in `$n`. */
function runWithBun(body: string, script: string, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-image-retry-'));
  try {
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'app/packages/a/node_modules/half'), { recursive: true });
    writeFileSync(
      join(dir, 'bin/bun'),
      `#!/bin/sh\necho "$*" >> ../tries\nn=$(wc -l < ../tries | tr -d ' ')\n${body}\n`,
      { mode: 0o755 },
    );
    const r = spawnSync('sh', [join(REPO, 'infra/project-machine', script), ...args], {
      cwd: join(dir, 'app'),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        IMAGE_INSTALL_SECONDS: '1',
        IMAGE_BUNDLE_SECONDS: '1',
      },
    });
    return {
      status: r.status,
      tries: readFileSync(join(dir, 'tries'), 'utf8').trim().split('\n'),
      halfLeft: existsSync(join(dir, 'app/packages/a/node_modules')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const install = (body: string) => runWithBun(body, 'image-install.sh');
const bundle = (body: string) => runWithBun(body, 'image-bundle.sh', ['a.ts', 'b.ts']);

const FROZEN = 'install --frozen-lockfile';

// `timeout` is coreutils: in the image and on CI, not on a Mac.
describe.skipIf(Bun.which('timeout') === null)('image-install.sh', () => {
  it('installs once when the install works', () => {
    expect(install('exit 0')).toEqual({ status: 0, tries: [FROZEN], halfLeft: true });
  });

  it('stops an install that hangs, clears what it left and tries again', () => {
    expect(install('[ "$n" = 1 ] && exec sleep 60; exit 0')).toEqual({
      status: 0,
      tries: [FROZEN, FROZEN],
      halfLeft: false,
    });
  }, 30_000);

  it('fails after three installs that hang', () => {
    expect(install('exec sleep 60')).toMatchObject({ status: 1, tries: [FROZEN, FROZEN, FROZEN] });
  }, 30_000);

  it('does not repeat an install that refuses the lockfile', () => {
    expect(install('exit 7')).toMatchObject({ status: 7, tries: [FROZEN] });
  });
});

describe.skipIf(Bun.which('timeout') === null)('image-bundle.sh', () => {
  it('builds each bundle once, in order', () => {
    expect(bundle('exit 0')).toMatchObject({ status: 0, tries: ['run a.ts', 'run b.ts'] });
  });

  it('stops a bundle that hangs, tries it again, then builds the next', () => {
    expect(bundle('[ "$n" = 1 ] && exec sleep 60; exit 0')).toMatchObject({
      status: 0,
      tries: ['run a.ts', 'run a.ts', 'run b.ts'],
    });
  }, 30_000);

  it('fails after three tries that hang, and builds nothing more', () => {
    expect(bundle('exec sleep 60')).toMatchObject({
      status: 1,
      tries: ['run a.ts', 'run a.ts', 'run a.ts'],
    });
  }, 30_000);

  it('does not repeat a bundle that fails by itself', () => {
    expect(bundle('exit 7')).toMatchObject({ status: 7, tries: ['run a.ts'] });
  });
});
