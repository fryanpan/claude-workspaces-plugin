/**
 * Which files vitest runs, and which of them get a page. Read by
 * `vitest.config.ts` and by `scripts/vitest-fast.ts`, so the command that runs
 * part of the suite and the config that runs all of it cannot disagree.
 */
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchesBrowser } from './vitest-isolation.ts';

// A DOM is not free: creating a happy-dom window costs ~170ms of CPU per test
// FILE, and vitest builds one per file. Measured 2026-09-10 over packages/core
// alone (76 files): 12.84s of `environment` time against 9ms under `node`.
// Most of this suite never touches a document — the MCP client, the repo
// scripts, most of core — so the DOM is opt-in by PACKAGE, and one core file
// asks for it in its own docblock (`@vitest-environment happy-dom` in
// element.test.ts, which is about anchoring to real elements). A docblock
// still wins over the project's environment, and gives the file its own worker
// (a browser file may ask for `node`, which it has anyway).
//
// A file that needs a DOM and does not get one fails loudly on `document is
// not defined`, so this cannot silently weaken a test.
const DOM_PACKAGES = ['workspaces-app', 'widget', 'components'];

const testFilesIn = (pkg: string) => [
  `packages/${pkg}/test/**/*.test.{ts,tsx}`,
  `packages/${pkg}/src/**/*.test.{ts,tsx}`,
];

export const EXCLUDE = ['packages/server/test/**', 'node_modules/**', 'dist/**'];

export const DOM_FILES = DOM_PACKAGES.flatMap(testFilesIn);

export const NODE_FILES = [
  'packages/*/test/**/*.test.{ts,tsx}',
  'packages/*/src/**/*.test.{ts,tsx}',
  // Repo-level scripts are gates (release, leak, bundle size); they
  // need covering too, and they are not under packages/.
  'scripts/**/*.test.ts',
  // Starter apps copied into new repos (templates/signin). Each runs
  // its own Worker code in node against a local workerd D1.
  'templates/*/test/**/*.test.ts',
  // The sign-in test app (infra/signin-test), the template made live.
  'infra/signin-test/test/**/*.test.ts',
  // The shared sign-in service (infra/signin-broker), run by workerd.
  'infra/signin-broker/test/**/*.test.ts',
];

export const NODE_EXCLUDE = [
  ...EXCLUDE,
  ...DOM_PACKAGES.map((pkg) => `packages/${pkg}/**`),
  // The design-kit trial's tests are `bun test` files: they import
  // bun:test and drive Bun.build and Bun.serve, which node has not
  // got. The kit runs them itself (`bun run test` in its folder).
  'templates/design-kit/**',
];

/** Every vitest file under `root`, and the ones among them that drive a real browser. */
export function clientFiles(root: string): { unit: string[]; browser: string[] } {
  const find = (include: string[], exclude: string[]) =>
    globSync(include, { cwd: root, exclude }).map((p) => p.split('\\').join('/'));
  const all = [...new Set([...find(DOM_FILES, EXCLUDE), ...find(NODE_FILES, NODE_EXCLUDE)])].sort();
  const browser = all.filter((p) => launchesBrowser(p, readFileSync(join(root, p), 'utf8')));
  const drives = new Set(browser);
  return { unit: all.filter((p) => !drives.has(p)), browser };
}
