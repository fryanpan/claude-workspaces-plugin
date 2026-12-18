import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';
import { aloneProject, filesAlone } from './scripts/vitest-isolation.ts';
import { DurationSequencer } from './scripts/vitest-sequencer.ts';

// A DOM is not free: creating a happy-dom window costs ~170ms of CPU per test
// FILE, and vitest builds one per file. Measured 2026-09-10 over packages/core
// alone (76 files): 12.84s of `environment` time against 9ms under `node`.
// Most of this suite never touches a document — the MCP client, the repo
// scripts, most of core — so the DOM is opt-in by PACKAGE, and one core file
// asks for it in its own docblock (`@vitest-environment happy-dom` in
// element.test.ts, which is about anchoring to real elements). A docblock
// still wins over the project's environment, and gives the file its own worker.
//
// A file that needs a DOM and does not get one fails loudly on `document is
// not defined`, so this cannot silently weaken a test.
const DOM_PACKAGES = ['workspaces-app', 'widget', 'components'];

const testFilesIn = (pkg: string) => [
  `packages/${pkg}/test/**/*.test.{ts,tsx}`,
  `packages/${pkg}/src/**/*.test.{ts,tsx}`,
];

// `core/plot-chart.ts` imports Plot from the esm.sh address a doc build
// accepts. Here it is the copy workspaces-app installs, the same version, as
// a site's bundler maps it (templates/astro-chart/astro.config.mjs).
const PLOT_FROM_ESM_SH = 'https://esm.sh/@observablehq/plot@0.6.17';
const installedPlot = createRequire(
  new URL('./packages/workspaces-app/package.json', import.meta.url),
).resolve('@observablehq/plot');

const EXCLUDE = ['packages/server/test/**', 'node_modules/**', 'dist/**'];

const DOM_FILES = DOM_PACKAGES.flatMap(testFilesIn);

const NODE_FILES = [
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
];

const NODE_EXCLUDE = [
  ...EXCLUDE,
  ...DOM_PACKAGES.map((pkg) => `packages/${pkg}/**`),
  // The design-kit trial's tests are `bun test` files: they import
  // bun:test and drive Bun.build and Bun.serve, which node has not
  // got. The kit runs them itself (`bun run test` in its folder).
  'templates/design-kit/**',
];

/**
 * One set of files as two projects: most share a worker (`isolate: false`),
 * and the ones `scripts/vitest-isolation.ts` names get one each. Every file is
 * in exactly one of the two. Each inherits the config below through
 * `extends: true`.
 */
function sharedAndAlone(
  name: string,
  include: string[],
  exclude: string[],
  environment: { shared: string; alone: string },
) {
  const alone = filesAlone(import.meta.dirname, include, exclude);
  return [
    {
      extends: true as const,
      test: {
        name,
        isolate: false,
        provide: { sharesWorker: true },
        environment: environment.shared,
        include,
        exclude: [...exclude, ...alone],
      },
    },
    {
      extends: true as const,
      test: {
        name: aloneProject(name),
        provide: { sharesWorker: false },
        environment: environment.alone,
        include: alone,
        exclude,
      },
    },
  ];
}

export default defineConfig({
  // The address is rewritten in the importing source, not resolved: vitest's
  // module runner hands an `https://` import to Node as an external URL
  // before `resolve.alias` or a plugin's `resolveId` sees it.
  plugins: [
    {
      name: 'plot-from-esm-sh',
      enforce: 'pre',
      // Only the chart's own file: a test that names the address (a fake
      // esm.sh answering it) keeps it as written.
      transform: (code: string, id: string) =>
        id.endsWith('/packages/core/src/plot-chart.ts')
          ? {
              code: code.replaceAll(`'${PLOT_FROM_ESM_SH}'`, JSON.stringify(installedPlot)),
              map: null,
            }
          : null,
    },
  ],
  // Preact JSX for .tsx files (mirrors jsx/jsxImportSource in tsconfig.base.json).
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  test: {
    // One uncapped `vitest run` forks a worker per core (~10-19 processes);
    // two builders' gate runs on a 16GB box already hosting a dozen Claude
    // sessions froze the machine on 2026-08-31 (load 97, swap exhausted).
    // Four workers keeps a full run under a minute while leaving the box alive
    // no matter how many runs overlap. `pool` and `maxWorkers` are process-wide
    // in vitest 4 — they are not per-project options, and the pool's own
    // `poolOptions.forks.maxForks` is gone, folded into `maxWorkers`.
    pool: 'forks',
    maxWorkers: 4,
    // A test that clicks a link used to make happy-dom LOAD the target over
    // the network — `http://localhost:3000/w/…`, where nothing listens — and
    // print the refusal. With navigation off it still moves `location` (the
    // fallback that sets the URL stays on), which is all a test here reads.
    // The `fetch` half of the same refusal is in vitest.setup.ts.
    environmentOptions: {
      happyDOM: { settings: { navigation: { disableMainFrameNavigation: true } } },
    },
    setupFiles: ['./vitest.setup.ts'],
    // A script that asks the login shell for its PATH gets the plain one, not
    // the developer's profile. `lead-sandbox-owner-bins.ts` asks once per
    // config a test writes, about 4s of a run's CPU on a CI runner.
    env: { SHELL: '/bin/sh' },
    // `--shard` splits by measured duration and each shard starts its longest
    // files first, across both projects. Why, measured: scripts/vitest-shard.ts.
    sequence: { sequencer: DurationSequencer },
    // Two kinds of file, each in two projects (`sharedAndAlone` above). They
    // replace the `environmentMatchGlobs` that vitest 4 removed.
    projects: [
      ...sharedAndAlone('dom', DOM_FILES, EXCLUDE, {
        shared: './vitest.page.ts',
        alone: 'happy-dom',
      }),
      ...sharedAndAlone('node', NODE_FILES, NODE_EXCLUDE, { shared: 'node', alone: 'node' }),
    ],
    coverage: {
      // Vitest's V8 provider, trimmed for shared workers: vitest.coverage.ts.
      provider: 'custom',
      customProviderModule: './vitest.coverage.ts',
      reporter: ['text', 'html'],
      // These globs are also what makes a source file no test imports count as
      // 0% rather than vanishing from the denominator: vitest 4 removed
      // `coverage.all`, and an explicit `include` is what took its place — a
      // file matching one of these is instrumented whether a test loaded it or
      // not. A coverage number that only measures the files somebody already
      // tested is the number that cannot fall.
      //
      // `packages/server/src` is deliberately absent: vitest never runs the
      // server suite (see `exclude` above), so instrumenting its sources here
      // would report the whole package as untested. `bun test --coverage`
      // measures it instead, and `scripts/coverage.ts` joins the two.
      include: [
        'packages/core/src/**/*.ts',
        'packages/workspaces-app/src/**/*.{ts,tsx}',
        'packages/mcp/src/**/*.ts',
        'packages/widget/src/**/*.ts',
        'packages/components/src/**/*.ts',
      ],
      exclude: [
        'packages/*/src/**/*.test.{ts,tsx}',
        'packages/*/src/bin.ts',
        'packages/*/src/**/*.d.ts',
      ],
    },
  },
});
