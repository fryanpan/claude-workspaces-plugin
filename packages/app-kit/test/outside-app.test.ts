/**
 * The tarball `packKit` writes, packed once for the two questions below.
 *
 * What it holds: every entry point the manifest exports, the prebuilt page
 * client among them, and none of this repo's tests or dev-only dependencies.
 *
 * Whether it works: a Worker app outside this repo installs the packed kit
 * and uses `./do` and `./markdown-file` with no shims. It typechecks under a
 * plain tsconfig (no DOM lib, no `allowImportingTsExtensions`), the program it
 * typechecks holds none of the page's DOM code, and neither does its server
 * bundle, which holds no Web Awesome either.
 *
 * The app's dependencies are linked from this repo's install, so nothing is
 * fetched. Web Awesome is not linked: a server import of it fails the build.
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packKit } from '../scripts/pack.ts';

const PKG_ROOT = join(import.meta.dirname, '..');
const LINKED = ['yjs', 'lib0', 'y-protocols', '@cloudflare/workers-types'];

let dir: string;
let tarball: string;
let listing: string[];
let app: string;

function readFromTarball(path: string): string {
  const r = spawnSync('tar', ['-xzOf', tarball, `package/${path}`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'app-kit-pack-test-'));
  tarball = packKit(dir);
  const r = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
  listing = r.stdout
    .split('\n')
    .filter(Boolean)
    .map((p) => p.replace(/^package\//, ''));
  app = join(dir, 'app');
  const kit = join(app, 'node_modules/@claude-workspaces/app-kit');
  mkdirSync(kit, { recursive: true });
  const untar = spawnSync('tar', ['-xzf', tarball, '-C', kit, '--strip-components=1'], {
    encoding: 'utf8',
  });
  if (untar.status !== 0) throw new Error(untar.stderr);
  for (const name of LINKED) {
    const target = join(app, 'node_modules', name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(join(PKG_ROOT, 'node_modules', name)), target, 'dir');
  }
  mkdirSync(join(app, 'src'));
  copyFileSync(join(PKG_ROOT, 'test/fixtures/outside-app/worker.ts'), join(app, 'src/worker.ts'));
  writeFileSync(
    join(app, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        lib: ['ES2022'],
        types: ['@cloudflare/workers-types'],
        strict: true,
        // `tsc --init`'s default. Yjs's own declarations name DOM types.
        skipLibCheck: true,
        noEmit: true,
      },
      include: ['src'],
    }),
  );
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the packed kit', () => {
  it('holds a file for every export the manifest names', () => {
    const manifest = JSON.parse(readFromTarball('package.json')) as {
      exports: Record<string, string | Record<string, string>>;
    };
    const missing = Object.values(manifest.exports)
      .flatMap((t) => (typeof t === 'string' ? [t] : Object.values(t)))
      .map((p) => p.replace(/^\.\//, ''))
      .filter((p) => !listing.includes(p));
    expect(missing).toEqual([]);
    expect(listing).toContain('dist/cw-collab.js');
    expect(listing).toContain('dist/cw-collab.mjs');
  });

  it('ships compiled JavaScript and declarations, with no TypeScript source', () => {
    expect(listing.filter((p) => p.endsWith('.ts') && !p.endsWith('.d.ts'))).toEqual([]);
    expect(listing).toContain('lib/do/index.js');
    expect(listing).toContain('lib/do/index.d.ts');
    expect(listing).toContain('lib/access/index.js');
    expect(listing).toContain('lib/do/durable-presence.js');
    // Relative imports name the compiled files, in the code and its types.
    expect(readFromTarball('lib/markdown-file/markdown-file.js')).toMatch(
      /from ["']\.\.\/text\/splice\.js["']/,
    );
    expect(readFromTarball('lib/markdown-file/index.d.ts')).toMatch(
      /from ["']\.\/markdown-file\.js["']/,
    );
  });

  it('carries no tests and no dev-only dependencies', () => {
    expect(listing.filter((p) => p.endsWith('.test.ts'))).toEqual([]);
    const manifest = JSON.parse(readFromTarball('package.json')) as Record<string, unknown>;
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.scripts).toBeUndefined();
    expect(Object.keys(manifest.dependencies as object)).not.toContain('@claude-workspaces/core');
  });
});

describe('a Worker app outside this repo', () => {
  it('typechecks against the packed kit with a plain tsconfig, reading no page code', () => {
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    const run = spawnSync(process.execPath, [tsc, '-p', app, '--listFiles'], { encoding: 'utf8' });
    const kit = run.stdout.split('\n').filter((p) => p.includes('@claude-workspaces/app-kit/'));
    expect(run.stderr).toBe('');
    expect(run.stdout).not.toContain('error TS');
    expect(run.status).toBe(0);
    expect(kit.some((p) => p.endsWith('/markdown-file/index.d.ts'))).toBe(true);
    expect(kit.filter((p) => p.includes('/client/'))).toEqual([]);
  }, 60_000);

  it('bundles for workerd with no page code and no Web Awesome', async () => {
    const out = await build({
      entryPoints: [join(app, 'src/worker.ts')],
      absWorkingDir: app,
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      mainFields: ['module', 'main'],
      conditions: ['workerd', 'worker', 'import'],
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const inputs = Object.keys(out.metafile.inputs);
    const kit = inputs.filter((p) => p.includes('@claude-workspaces/app-kit/'));
    expect(kit.some((p) => p.includes('/markdown-file/'))).toBe(true);
    expect(kit.filter((p) => p.includes('/client/'))).toEqual([]);
    expect(inputs.filter((p) => p.includes('webawesome'))).toEqual([]);
  }, 60_000);

  it('installs without Web Awesome, which only the theme needs', () => {
    const manifest = JSON.parse(
      readFileSync(join(app, 'node_modules/@claude-workspaces/app-kit/package.json'), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    expect(Object.keys(manifest.dependencies)).not.toContain('@awesome.me/webawesome');
    expect(manifest.peerDependenciesMeta?.['@awesome.me/webawesome']?.optional).toBe(true);
  });
});
