/**
 * `bun run machine:projects` (`infra/project-machine/machine-projects.ts`):
 * one command adds a project to the Mac's private list and sends the list to
 * GitHub. A stand-in `gh`; the files are in a temp folder.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivate } from '../../../infra/handoff/mac-store.ts';
import { machinesFile, parseMachineList } from '../../../infra/project-machine/machine-list.ts';
import {
  type ProjectsIo,
  machineProjects,
  realProjectsIo,
} from '../../../infra/project-machine/machine-projects.ts';

const root = mkdtempSync(join(tmpdir(), 'cw-machine-projects-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const START = {
  nextNumber: 3,
  machines: [{ number: 2, project: 'riverbend', pushRepos: ['alice/river'] }],
  retired: [{ number: 1, project: 'saltmarsh' }],
};

function world(start: unknown = START, status = 0) {
  const dir = mkdtempSync(join(root, 'w-'));
  const env = { CW_PROJECT_MACHINES_DIR: join(dir, 'lists') };
  if (start !== null) writePrivate(machinesFile(env), JSON.stringify(start));
  const sent: { args: string[]; input: string }[] = [];
  let text = '';
  let tick = 0;
  const io: ProjectsIo = {
    // Each send is kept under the time it happened, so the newest sorts last.
    ...realProjectsIo(() => new Date(Date.UTC(2026, 11, 18, 0, tick++)), env),
    gh: (args, input) => {
      sent.push({ args, input });
      return { status, stderr: status ? 'HTTP 403' : '' };
    },
    out: (s) => {
      text += s;
    },
    err: (s) => {
      text += s;
    },
  };
  const file = machinesFile(env);
  return {
    run: (...argv: string[]) => {
      text = '';
      return machineProjects(argv, io);
    },
    said: () => text,
    sent,
    file,
    list: () => parseMachineList(readFileSync(file, 'utf8')),
    history: () => {
      const h = join(env.CW_PROJECT_MACHINES_DIR, 'history');
      return existsSync(h) ? readdirSync(h) : [];
    },
  };
}

describe('machine:projects add', () => {
  it('gives the next number, never a retired one, saves the list private and sends it on stdin', () => {
    const w = world();
    expect(w.run('add', 'harborlight', '--memory', '1024', '--push-repo', 'alice/harbor')).toBe(0);
    expect(w.list().nextNumber).toBe(4);
    expect(w.list().machines.at(-1)).toEqual({
      number: 3,
      project: 'harborlight',
      tunnel: 'named',
      memory: 1024,
      pushRepos: ['alice/harbor'],
    });
    expect(statSync(w.file).mode & 0o777).toBe(0o600);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.args.slice(0, 3)).toEqual(['secret', 'set', 'CW_PROJECT_MACHINES']);
    expect(w.sent[0]?.args.join(' ')).not.toContain('harborlight');
    // One line: GitHub masks a secret line by line, and a lone brace would be one.
    expect(w.sent[0]?.input).not.toContain('\n');
    expect(parseMachineList(w.sent[0]?.input ?? '')).toEqual(w.list());
    expect(w.said()).toContain('machine=3');
    expect(w.said()).toContain('fly-p3');
  });

  it('refuses what a merge used to refuse, and leaves the list and GitHub as they were', () => {
    const w = world();
    const before = readFileSync(w.file, 'utf8');
    for (const [argv, why] of [
      [['riverbend'], 'twice'],
      [['org'], 'org'],
      [['harborlight', '--push-repo', 'not a repo'], 'pushRepos'],
      [['harborlight', '--push-repo', 'alice/river'], 'sharePushRepos'],
      [['harborlight', '--lead-token', 'Bad Label'], 'leadToken'],
      [['harborlight', '--memory', 'big'], 'memory'],
      [['harborlight', '--seed-owner-only'], 'seedBoard'],
      [['saltmarsh'], 'retired'],
      [['harborlight', '--new-list'], 'there is a list already'],
    ] as const) {
      expect({ argv, code: w.run('add', ...argv) }).toEqual({ argv, code: 1 });
      expect(w.said()).toContain(why);
    }
    expect(readFileSync(w.file, 'utf8')).toBe(before);
    expect(w.sent).toEqual([]);
  });

  it('never starts a list again by itself: numbering from 1 would reuse another project’s', () => {
    const w = world(null);
    expect(w.run('add', 'harborlight')).toBe(1);
    expect(w.said()).toContain('--new-list');
    expect(existsSync(w.file)).toBe(false);
    expect(w.run('add', 'harborlight', '--new-list')).toBe(0);
    expect(w.list().machines.map((m) => m.number)).toEqual([1]);
  });

  it('keeps the saved list when GitHub refuses it, and says how to send it', () => {
    const w = world(START, 1);
    expect(w.run('add', 'harborlight')).toBe(1);
    expect(w.said()).toContain('HTTP 403');
    expect(w.said()).toContain('machine:projects sync');
    expect(w.list().machines).toHaveLength(2);
    expect(w.history()).toEqual([]);
  });
});

describe('machine:projects retire and sync', () => {
  it('retire keeps the number, so the next project gets a new one', () => {
    const w = world();
    expect(w.run('add', 'harborlight')).toBe(0);
    expect(w.run('retire', 'riverbend')).toBe(0);
    expect(w.list().retired.map((r) => r.number)).toEqual([1, 2]);
    // With one left, a list of none would deploy nothing.
    expect(w.run('retire', 'harborlight')).toBe(1);
    expect(w.list().machines.map((m) => m.project)).toEqual(['harborlight']);
  });

  it('sync says what changed since the last list sent, and keeps each list it sent', () => {
    const w = world();
    expect(w.run('sync')).toBe(0);
    expect(w.said()).toContain('riverbend: added');
    const edited = {
      ...START,
      machines: [
        {
          ...START.machines[0],
          pushRepos: ['alice/river', 'bob/river'],
          leadToken: 'first-account',
        },
      ],
    };
    writePrivate(w.file, JSON.stringify(edited));
    expect(w.run('sync')).toBe(0);
    expect(w.said()).toContain('riverbend: pushRepos alice/river -> alice/river, bob/river');
    expect(w.said()).toContain('riverbend: leadToken unset -> first-account');
    expect(w.run('sync')).toBe(0);
    expect(w.said()).toContain('Nothing changed');
    expect(w.history()).toHaveLength(3);
  });

  it('sync sends nothing that does not parse, and a bad command line is usage', () => {
    const w = world({ ...START, nextNumber: 9 });
    expect(w.run('sync')).toBe(1);
    expect(w.sent).toEqual([]);
    for (const argv of [[], ['drop'], ['add'], ['sync', 'riverbend'], ['sync', '--memory', '1']])
      expect({ argv, code: w.run(...argv) }).toEqual({ argv, code: 2 });
  });
});
