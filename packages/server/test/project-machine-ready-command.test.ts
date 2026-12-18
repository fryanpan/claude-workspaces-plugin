/**
 * The command line the Mac sends to a machine for `bun run machine:ready`, and
 * the parser its answer goes through.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProbe } from '../../../infra/project-machine/ready-facts.ts';
import { probeCommand } from '../../../infra/project-machine/ready-probe.ts';
import { report } from './project-machine-ready-fixture.ts';

const tmp = mkdtempSync(join(tmpdir(), 'machine-ready-command-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const dir = (name: string) => mkdtempSync(join(tmp, `${name}-`));

const SECRET = 'sekrit-value-never-reported';

describe('the command the Mac sends', () => {
  /** Runs it here with a stand-in `bun` that prints what it was asked to run. */
  function run(hasProbe: boolean) {
    const root = dir('cmd');
    const image = join(root, 'app');
    const bin = join(root, 'bin');
    mkdirSync(join(image, 'infra/project-machine'), { recursive: true });
    mkdirSync(bin);
    if (hasProbe) writeFileSync(join(image, 'infra/project-machine/ready-probe.ts'), '');
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    const r = spawnSync('sh', ['-c', probeCommand(60, image)], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    return { image, stdout: r.stdout };
  }

  it('runs the image’s probe', () => {
    const { image, stdout } = run(true);
    expect(stdout.trim().split('\n')[1]).toBe(
      `${image}/infra/project-machine/ready-probe.ts probe 60`,
    );
  });

  it('runs nothing a release holds, because root runs it', () => {
    expect(probeCommand(60)).not.toContain('/data');
  });

  it('says so when the image has no probe', () => {
    expect(parseProbe(run(false).stdout)).toBe('no-probe');
  });

  it('takes nothing but the report from what comes back', () => {
    expect(parseProbe('Connecting...\n')).toBe('unreadable');
    expect(parseProbe('cw-ready-start\n[]\n')).toBe('unreadable');
    expect(parseProbe('cw-ready-start\n{"v":99}\n')).toBe('no-probe');
    const dressed = parseProbe(
      report({
        board: 'w-1\u001b]0;owned',
        clones: [{ repo: 'alice/x; rm', empty: false, fetch: null }],
        lead: {
          settingsEnv: [SECRET],
          health: 'running',
          stalled: null,
          inboxMinutes: null,
          channelAt: null,
          wakeAt: null,
          transcript: null,
          sent: null,
        },
      }),
    );
    expect(dressed).toMatchObject({ board: null, clones: null, lead: { settingsEnv: [] } });
  });
});
