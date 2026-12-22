import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';
import { DOM_FILES, EXCLUDE, NODE_EXCLUDE, NODE_FILES } from './scripts/vitest-files.ts';
import { BROWSER_PROJECT, aloneProject, filesApart } from './scripts/vitest-isolation.ts';
import { DurationSequencer } from './scripts/vitest-sequencer.ts';

// `core/plot-chart.ts` imports Plot from the esm.sh address a doc build
// accepts. Here it is the copy workspaces-app installs, the same version, as
// a site's bundler maps it (templates/astro-chart/astro.config.mjs).
const PLOT_FROM_ESM_SH = 'https://esm.sh/@observablehq/plot@0.6.17';
const installedPlot = createRequire(
  new URL('./packages/workspaces-app/package.json', import.meta.url),
).resolve('@observablehq/plot');

const DOM_APART = filesApart(import.meta.dirname, DOM_FILES, EXCLUDE);
const NODE_APART = filesApart(import.meta.dirname, NODE_FILES, NODE_EXCLUDE);
const BROWSER_FILES = [...DOM_APART.browser, ...NODE_APART.browser];

/**
 * The files that drive a real browser. Left out while the gate is shut: with
 * the project there and none of its files to run, the `client` shards took
 * about 11s longer on CI.
 */
const BROWSER_PROJECTS =
  BROWSER_FILES.length === 0
    ? []
    : [
        {
          extends: true as const,
          test: {
            name: BROWSER_PROJECT,
            isolate: false,
            provide: { sharesWorker: true },
            environment: 'node',
            include: BROWSER_FILES,
          },
        },
      ];

/**
 * One set of files as two projects: most share a worker (`isolate: false`),
 * and the ones `scripts/vitest-isolation.ts` names get one each. The files
 * that drive a browser are in neither (`browser` below). Each inherits the
 * config through `extends: true`.
 */
function sharedAndAlone(
  name: string,
  include: string[],
  exclude: string[],
  { alone, browser }: typeof DOM_APART,
  environment: { shared: string; alone: string },
) {
  return [
    {
      extends: true as const,
      test: {
        name,
        isolate: false,
        provide: { sharesWorker: true },
        environment: environment.shared,
        include,
        exclude: [...exclude, ...alone, ...browser],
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
    // Two kinds of file, each in two projects (`sharedAndAlone` above), and
    // the files that drive a real browser. They replace the
    // `environmentMatchGlobs` that vitest 4 removed.
    projects: [
      ...sharedAndAlone('dom', DOM_FILES, EXCLUDE, DOM_APART, {
        shared: './vitest.page.ts',
        alone: 'happy-dom',
      }),
      ...sharedAndAlone('node', NODE_FILES, NODE_EXCLUDE, NODE_APART, {
        shared: 'node',
        alone: 'node',
      }),
      ...BROWSER_PROJECTS,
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
