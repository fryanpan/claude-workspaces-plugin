/**
 * The traps of `unit.preload.ts`, each sprung by a child `bun test` on a probe
 * that does the forbidden thing, and each with the run that must not spring it.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../../..');
const PROBES = 'packages/server/test/fixtures/unit-probe';
const STARTS = `${PROBES}/starts.probe.ts`;
const BOOTS = `${PROBES}/boots.probe.ts`;

const dir = mkdtempSync(join(tmpdir(), 'unit-preload-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function runProbe(
  probe: string,
  env: Record<string, string>,
): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(
    [process.execPath, 'test', '--preload', './packages/server/test/unit.preload.ts', `./${probe}`],
    { cwd: ROOT, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, output: `${out}${err}` };
}

const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');

describe('the program trap', () => {
  it.each([
    'Bun.spawn',
    'Bun.spawnSync',
    'Bun.$',
    'spawn',
    'spawnSync',
    'execSync',
    'execFile',
    'execFileSync',
  ])(
    'names the file that starts one with %s, though the test passes',
    async (way) => {
      const log = join(dir, `${way}.log`);
      const run = await runProbe(STARTS, { CW_UNIT_STARTS_LOG: log, CW_PROBE_START: way });
      const lines = read(log).split('\n').filter(Boolean);
      expect(lines.length, run.output).toBe(1);
      const line = JSON.parse(lines[0] ?? '{}') as { file: string; program: string };
      expect(line.file).toBe(STARTS);
      // A shell is the program `execSync` starts.
      expect(line.program).toBe(way === 'execSync' ? 'sh' : 'git');
    },
    30_000,
  );

  it('throws an error that names the file and the program', async () => {
    const log = join(dir, 'thrown.log');
    const probe = join(dir, 'thrown.probe.ts');
    writeFileSync(
      probe,
      "import { it } from 'bun:test';\nit('x', () => void Bun.spawn(['git', '--version']));\n",
    );
    const child = Bun.spawn(
      [
        process.execPath,
        'test',
        '--preload',
        resolve(ROOT, 'packages/server/test/unit.preload.ts'),
        probe,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, CW_UNIT_STARTS_LOG: log },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const output =
      (await new Response(child.stderr).text()) + (await new Response(child.stdout).text());
    expect(await child.exited).toBe(1);
    expect(output).toMatch(/thrown\.probe\.ts started "git"/);
  }, 30_000);

  it('logs nothing for a test that starts a server and no program — the control', async () => {
    const log = join(dir, 'quiet.log');
    const run = await runProbe(BOOTS, { CW_UNIT_STARTS_LOG: log });
    expect(run.code, run.output).toBe(0);
    expect(read(log)).toBe('');
  }, 30_000);
});

describe('the server trap', () => {
  it('fails a file said to reach no server when it starts one', async () => {
    const list = join(dir, 'listed.json');
    writeFileSync(list, JSON.stringify([BOOTS]));
    const run = await runProbe(BOOTS, { CW_TEST_NO_BOARD: list });
    expect(run.code, run.output).toBe(1);
    expect(read(`${list}.log`)).toBe(`${BOOTS}\n`);
  }, 30_000);

  it('lets every other file start one — the control', async () => {
    const list = join(dir, 'unlisted.json');
    writeFileSync(list, JSON.stringify([STARTS]));
    const run = await runProbe(BOOTS, { CW_TEST_NO_BOARD: list });
    expect(run.code, run.output).toBe(0);
    expect(read(`${list}.log`)).toBe('');
  }, 30_000);
});
