/**
 * The private machine list as a whole (`infra/project-machine/machine-list.ts`):
 * a machine's number is its public name for good, a lost entry is refused,
 * and a missing list stops a job instead of deploying nothing.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivate } from '../../../infra/handoff/mac-store.ts';
import {
  EXAMPLE_FILE,
  machinesFile,
  parseMachineList,
  readMachines,
} from '../../../infra/project-machine/machine-list.ts';

const REPO = join(import.meta.dir, '..', '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'cw-machine-list-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const river = { number: 1, project: 'riverbend' };
const salt = { number: 2, project: 'saltmarsh' };
const list = (machines: unknown, retired: unknown = [], nextNumber: unknown = 3) =>
  JSON.stringify({ nextNumber, machines, retired });

describe('a machine’s number', () => {
  it('is kept whatever the order, and a retired project keeps its own', () => {
    const numbers = (text: string) => parseMachineList(text).machines.map((m) => m.number);
    expect(numbers(list([salt, river]))).toEqual([2, 1]);
    expect(numbers(list([salt], [river]))).toEqual([2]);
    expect(parseMachineList(list([salt], [river])).retired).toEqual([river]);
  });

  it('is refused when an entry was lost, so no list quietly deploys one machine fewer', () => {
    expect(() => parseMachineList(list([salt]))).toThrow('has no machine 1 and does not retire it');
    expect(() => parseMachineList(list([river], [], 4))).toThrow('has no machine 2');
  });

  it('is refused when it is missing, used twice, or not below nextNumber', () => {
    expect(() => parseMachineList(list([{ project: 'riverbend' }]))).toThrow('has no number');
    expect(() => parseMachineList(list([river, { ...salt, number: 1 }]))).toThrow('number 1 twice');
    expect(() => parseMachineList(list([salt], [{ ...river, number: 2 }]))).toThrow('2 twice');
    expect(() => parseMachineList(list([river], [{ ...river, number: 2 }]))).toThrow('as retired');
    expect(() => parseMachineList(list([river, salt], [], 2))).toThrow('nextNumber is 2');
    expect(() => parseMachineList(list([{ ...river, number: 1.5 }]))).toThrow('whole number');
    expect(() => parseMachineList(list([river, salt], [], null))).toThrow('no nextNumber');
    expect(() => parseMachineList('{"nextNumber":1,"machines":[]}')).toThrow('"retired"');
  });
});

describe('where the list is read from', () => {
  const env = { CW_PROJECT_MACHINES_DIR: join(tmp, 'lists') };

  it('is the secret when a step has it, else the Mac’s file', () => {
    writePrivate(machinesFile(env), list([river, salt]));
    expect(readMachines(env).map((m) => m.project)).toEqual(['riverbend', 'saltmarsh']);
    const secret = { ...env, CW_PROJECT_MACHINES: list([salt], [river]) };
    expect(readMachines(secret).map((m) => m.project)).toEqual(['saltmarsh']);
  });

  it('is never the Mac’s file in a job: a missing secret throws, and so does an empty list', () => {
    const job = { ...env, GITHUB_ACTIONS: 'true', CW_PROJECT_MACHINES: '' };
    expect(() => readMachines(job)).toThrow('CW_PROJECT_MACHINES is not set');
    expect(() => readMachines({ ...job, CW_PROJECT_MACHINES: list([], [river, salt]) })).toThrow(
      'lists no project machine',
    );
    expect(() => readMachines({ CW_PROJECT_MACHINES_DIR: join(tmp, 'none') })).toThrow(
      'no project machine list at',
    );
  });

  it('an error never quotes a list it could not read', () => {
    for (const text of ['riverbend', '["riverbend"]', '{"machines": riverbend}']) {
      let said = '';
      try {
        parseMachineList(text);
      } catch (e) {
        said = (e as Error).message;
      }
      expect(said).toContain('machines.json is not');
      expect(said).not.toContain('riverbend');
    }
  });
});

describe('fly.yml’s matrix', () => {
  const matrix = (env: Record<string, string>) => {
    const r = Bun.spawnSync([process.execPath, 'infra/project-machine/machines.ts', 'matrix'], {
      cwd: REPO,
      env: { PATH: process.env.PATH, HOME: tmp, GITHUB_ACTIONS: 'true', ...env },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  it('is numbers alone', () => {
    const r = matrix({ CW_PROJECT_MACHINES: list([salt], [river]) });
    expect(r).toEqual({ code: 0, out: 'matrix=[2]\n', err: '' });
  });

  it('fails the job when the list is missing or lost an entry, and prints no matrix', () => {
    for (const env of [{}, { CW_PROJECT_MACHINES: list([salt]) }]) {
      const r = matrix(env as Record<string, string>);
      expect(r.code).toBe(1);
      expect(r.out).toBe('');
      expect(r.err).toContain('[machines] FAILED');
    }
  });

  it('a deploy flag with no value is refused, not read as every machine', () => {
    const r = Bun.spawnSync(
      [process.execPath, 'infra/project-machine/machines.ts', 'deploy', '--number', ''],
      {
        cwd: REPO,
        env: { PATH: process.env.PATH, HOME: tmp, CW_PROJECT_MACHINES: list([river, salt]) },
      },
    );
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain('--number needs a value');
    expect(r.stdout.toString()).toBe('');
  });
});

it('the committed example is a whole list', async () => {
  const example = parseMachineList(await Bun.file(EXAMPLE_FILE).text());
  expect(example.machines.map((m) => m.number)).toEqual([1, 2, 3]);
});
