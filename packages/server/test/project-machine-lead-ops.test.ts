/**
 * `bun run machine:lead` (`infra/project-machine/lead-ops.ts`): a project
 * lead's health read from the Mac, and a restart through the Fly API.
 *
 * Nothing reaches Fly. The health read runs here, under stand-ins for
 * `setpriv` and `timeout`, against a lead root in a temp folder; `fly` is a
 * function that records what it was asked and answers as a machine would.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHealth, runLeadOps } from '../../../infra/project-machine/lead-ops.ts';

const tmp = mkdtempSync(join(tmpdir(), 'machine-lead-ops-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const S = Math.floor(NOW / 1000);

/** A machine whose lead root holds `health`, read the way `fly ssh console` would. */
function machine(health: string | null) {
  const root = mkdtempSync(join(tmp, 'lead-'));
  if (health !== null) writeFileSync(join(root, 'lead-health.json'), health);
  const stub = mkdtempSync(join(tmp, 'stub-'));
  writeFileSync(join(stub, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
  writeFileSync(
    join(stub, 'setpriv'),
    `#!/bin/sh\necho "$*" >> "${stub}/setpriv.log"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`,
  );
  chmodSync(join(stub, 'timeout'), 0o755);
  chmodSync(join(stub, 'setpriv'), 0o755);
  const apps: string[] = [];
  const onMachine = (app: string, command: string) => {
    apps.push(app);
    const local = command
      .replace('/data/lead', root)
      .replace(/PATH=\S+/, `PATH=${stub}:/usr/bin:/bin`);
    const r = spawnSync('sh', ['-c', local], { encoding: 'utf8' });
    return `Connecting to fdaa::3...\n${r.stdout}`;
  };
  const setpriv = () => readFileSync(join(stub, 'setpriv.log'), 'utf8');
  const write = (h: string) => writeFileSync(join(root, 'lead-health.json'), h);
  return { onMachine, apps, setpriv, write };
}

const health = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;

describe('machine:lead status', () => {
  it('reads each lead’s health as the lead user, and says DOWN with the remedy', async () => {
    const m = machine(
      health({ state: 'down', at: S - 600, why: 'stuck 3 times in a row', restarts: 4 }),
    );
    const out: string[] = [];
    const code = await runLeadOps(['status', '--project', 'saltmarsh'], {
      onMachine: m.onMachine,
      now: () => NOW,
      log: (l) => out.push(l),
    });
    expect(out).toEqual([
      'saltmarsh: DOWN since 2026-12-03T11:50Z: stuck 3 times in a row. Restart it: bun run machine:lead restart --project saltmarsh',
    ]);
    expect(code).toBe(1);
    expect(m.apps).toEqual(['cw-saltmarsh']);
    expect(m.setpriv()).toContain('--reuid=lead');

    m.write(
      health({ state: 'running', at: S - 120, why: 'restarted after it was stuck', restarts: 1 }),
    );
    out.length = 0;
    expect(
      await runLeadOps(['status'], {
        onMachine: m.onMachine,
        now: () => NOW,
        declared: () => ['saltmarsh'],
        log: (l) => out.push(l),
      }),
    ).toBe(0);
    expect(out).toEqual([
      'saltmarsh: running; 1 automatic restart(s); last: restarted after it was stuck, 2 min ago',
    ]);
  });

  it('takes nothing from a file the lead could have dressed up', () => {
    const read = (h: string) => parseHealth(`banner\ncw-lead-health-start\n${h}`);
    // POSITIVE CONTROL: the supervisor's own shape is read.
    expect(
      read(health({ state: 'running', at: S, why: 'supervisor started', restarts: 0 })),
    ).toEqual({
      state: 'running',
      at: S,
      why: 'supervisor started',
      restarts: 0,
    });
    for (const bad of [
      health({ state: 'fine', at: S, why: 'x', restarts: 0 }),
      health({ state: 'running', at: S, why: '\u001b]0;owned\u0007', restarts: 0 }),
      health({ state: 'running', at: S, why: 'x'.repeat(500), restarts: 0 }),
      health({ state: 'running', at: -1, why: 'x', restarts: 0 }),
      health({ state: 'running', at: S, why: 'x', restarts: 1.5 }),
      'not json',
    ]) {
      expect(read(bad)).toBeNull();
    }
    expect(parseHealth('no marker at all')).toBeNull();
  });

  it('says a machine with no health file has no reading', async () => {
    const m = machine(null);
    const out: string[] = [];
    await runLeadOps(['status', '--project', 'riverbend'], {
      onMachine: m.onMachine,
      log: (l) => out.push(l),
    });
    expect(out).toEqual([
      'riverbend: no health reading (no lead, or an image older than this code)',
    ]);
  });
});

/** Fly, as far as a restart uses it: the machine list, and restart. */
function fly(states: string[][]) {
  const calls: string[][] = [];
  let listed = 0;
  return {
    calls,
    flyJson: <T>(args: string[]): T => {
      calls.push(args);
      const now = states[Math.min(listed++, states.length - 1)] ?? [];
      return now.map((state, i) => ({ id: `m${i + 1}`, state })) as T;
    },
    flyOk: (args: string[]) => {
      calls.push(args);
      return '';
    },
  };
}

describe('machine:lead restart', () => {
  it('restarts the machine through the Fly API and waits for a fresh supervisor', async () => {
    const m = machine(
      health({ state: 'down', at: S - 3600, why: 'stuck 3 times in a row', restarts: 4 }),
    );
    const f = fly([['started'], ['stopped'], ['started']]);
    let sleeps = 0;
    const out: string[] = [];
    const code = await runLeadOps(['restart', '--project', 'saltmarsh'], {
      ...f,
      onMachine: m.onMachine,
      now: () => NOW,
      log: (l) => out.push(l),
      sleep: async () => {
        sleeps++;
        // The new supervisor reports once the machine has booted.
        if (sleeps === 2)
          m.write(health({ state: 'running', at: S + 5, why: 'supervisor started', restarts: 0 }));
      },
    });
    expect(code).toBe(0);
    expect(f.calls.filter((c) => c[1] === 'restart')).toEqual([
      ['machine', 'restart', 'm1', '--app', 'cw-saltmarsh'],
    ]);
    // Every Fly call names the app, so it runs on that app's own token.
    expect(f.calls.every((c) => c.includes('--app') && c.includes('cw-saltmarsh'))).toBe(true);
    expect(out.at(-1)).toBe(
      'saltmarsh: running; 0 automatic restart(s); last: supervisor started, 0 min ago',
    );
  });

  it('fails when the supervisor never reports after the restart', async () => {
    // The old file, from before the restart, is not a report.
    const m = machine(
      health({ state: 'running', at: S - 3600, why: 'supervisor started', restarts: 0 }),
    );
    const out: string[] = [];
    const code = await runLeadOps(['restart', '--project', 'saltmarsh'], {
      ...fly([['started']]),
      onMachine: m.onMachine,
      now: () => NOW,
      log: (l) => out.push(l),
      sleep: async () => {},
    });
    expect(code).toBe(1);
    expect(out.at(-1)).toContain("its lead's supervisor has not reported");
  });

  it('refuses a name that is not a project, and an app with no machine', async () => {
    const f = fly([[]]);
    expect(await runLeadOps(['restart', '--project', '../etc'], { ...f })).toBe(1);
    expect(await runLeadOps(['restart', '--project', 'saltmarsh'], { ...f })).toBe(1);
    expect(f.calls.filter((c) => c[1] === 'restart')).toEqual([]);
    expect(await runLeadOps(['restart'], { ...f })).toBe(2);
  });
});

describe('machine:lead take-release', () => {
  /** A machine's root folder, the command run in it as `fly ssh console` would. */
  function releaseMachine(image: 'new' | 'old') {
    const root = mkdtempSync(join(tmp, 'release-'));
    const infra = join(root, 'app', 'infra', 'project-machine');
    mkdirSync(infra, { recursive: true });
    mkdirSync(join(root, 'data', 'releases'), { recursive: true });
    if (image === 'new') writeFileSync(join(infra, 'release-wait.sh'), '');
    writeFileSync(
      join(root, 'setpriv'),
      `#!/bin/sh\necho "$*" >> "${root}/setpriv.log"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`,
    );
    chmodSync(join(root, 'setpriv'), 0o755);
    const apps: string[] = [];
    const onMachine = (app: string, command: string) => {
      apps.push(app);
      const local = command
        .replaceAll('/app/', `${root}/app/`)
        .replaceAll('/data/', `${root}/data/`)
        .replace(/PATH=\S+/, `PATH=${root}:/usr/bin:/bin`);
      return spawnSync('sh', ['-c', local], { encoding: 'utf8' }).stdout;
    };
    return { root, apps, onMachine, asked: join(root, 'data', 'releases', 'take-now') };
  }

  it('leaves the request as cwrelease, the one user besides root that can', async () => {
    const m = releaseMachine('new');
    const out: string[] = [];
    const io = { onMachine: m.onMachine, log: (l: string) => out.push(l) };
    expect(await runLeadOps(['take-release', '--project', 'saltmarsh'], io)).toBe(0);
    expect(existsSync(m.asked)).toBe(true);
    expect(m.apps).toEqual(['cw-saltmarsh']);
    expect(readFileSync(join(m.root, 'setpriv.log'), 'utf8')).toContain('--reuid=cwrelease');
    expect(out[0]).toContain('asked');
  });

  it('says so when the image has no wait, and fails when nothing confirms', async () => {
    const m = releaseMachine('old');
    const out: string[] = [];
    const io = { onMachine: m.onMachine, log: (l: string) => out.push(l) };
    expect(await runLeadOps(['take-release', '--project', 'saltmarsh'], io)).toBe(0);
    expect(existsSync(m.asked)).toBe(false);
    expect(out[0]).toContain('no wait for the lead');

    const silent = { ...io, onMachine: () => '' };
    expect(await runLeadOps(['take-release', '--project', 'saltmarsh'], silent)).toBe(1);
    expect(await runLeadOps(['take-release'], io)).toBe(2);
    expect(await runLeadOps(['take-release', '--project', '../etc'], io)).toBe(1);
  });
});
