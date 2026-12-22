/**
 * The control of CI's two browser jobs: `client-browser` drives boards on the
 * old path and `client-browser-core` drives them on the collab core, and this
 * fails if either job's servers ran on the other engine. The engine expected
 * comes from the job's name (`ci-engine.ts`); the engine found comes from the
 * server and page that `board-engine-browser-driver.ts` opened.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { engineOfJob } from '../../server/test/ci-engine.ts';
// Types only: importing a value would run the driver in this process.
import type { BoardEngineRun } from './board-engine-browser-driver.ts';

const CHROME = chromeForSuite();
const DRIVER = join(import.meta.dirname, 'board-engine-browser-driver.ts');

describe.skipIf(CHROME === null)('the engine under the browser drivers', () => {
  it('is the one the CI job names, for the board page and the doc page', () => {
    const r = spawnSync('bun', [DRIVER], { encoding: 'utf8', timeout: 110_000 });
    expect(r.status, r.stderr).toBe(0);
    const run = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as BoardEngineRun;
    console.log(
      `[engine] job ${process.env.GITHUB_JOB ?? 'none'}: the browser drivers' server put its board on the ${run.board.onCore ? 'core' : 'old'} path, ${JSON.stringify(run)}`,
    );
    // Control: both pages had a socket open, so "not on the core" is a socket
    // on the old path and not a page that never connected.
    expect(run.board.sockets).toBeGreaterThan(0);
    expect(run.doc.sockets).toBeGreaterThan(0);
    // Outside CI nothing names an engine: the page and server must agree.
    const core = (engineOfJob(process.env) ?? (run.active ? 'core' : 'old')) === 'core';
    expect(run).toMatchObject({
      board: { onCore: core },
      doc: { onCore: core },
      active: core,
      strip: core ? 'wa' : 'classic',
    });
  }, 120_000);
});
