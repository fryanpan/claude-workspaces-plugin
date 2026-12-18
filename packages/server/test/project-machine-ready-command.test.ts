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
const COMMIT = 'a'.repeat(40);

describe('the command the Mac sends', () => {
  /** Runs it here with a stand-in `bun` that prints what it was asked to run. */
  function run(layout: { release: boolean; image: boolean }) {
    const root = dir('cmd');
    const [releases, image, bin, proc] = ['releases', 'app', 'bin', 'proc'].map((d) =>
      join(root, d),
    ) as [string, string, string, string];
    const put = (app: string) => {
      mkdirSync(join(app, 'infra/project-machine'), { recursive: true });
      writeFileSync(join(app, 'infra/project-machine/ready-probe.ts'), '');
    };
    mkdirSync(releases);
    mkdirSync(bin);
    if (layout.release) put(join(releases, COMMIT));
    if (layout.image) put(image);
    mkdirSync(join(proc, '31'), { recursive: true });
    writeFileSync(
      join(proc, '31', 'cmdline'),
      ['bun', 'run', `${releases}/${COMMIT}/packages/server/src/bin.ts`, '--port', ''].join('\0'),
    );
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    const r = spawnSync('sh', ['-c', probeCommand(60, { releases, image, proc })], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    return { lines: r.stdout.trim().split('\n'), releases, image, stdout: r.stdout };
  }

  it('runs the probe of the release the server runs from, else the image’s', () => {
    const both = run({ release: true, image: true });
    expect(both.lines[1]).toBe(
      `${both.releases}/${COMMIT}/infra/project-machine/ready-probe.ts probe 60`,
    );
    const image = run({ release: false, image: true });
    expect(image.lines[1]).toBe(`${image.image}/infra/project-machine/ready-probe.ts probe 60`);
  });

  it('says so when the machine’s code has no probe', () => {
    expect(parseProbe(run({ release: false, image: false }).stdout)).toBe('no-probe');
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
        },
      }),
    );
    expect(dressed).toMatchObject({ board: null, clones: null, lead: { settingsEnv: [] } });
  });
});
