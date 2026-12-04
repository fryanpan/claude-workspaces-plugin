/**
 * `--check` rows that run a lead's tools the way its work runs them, inside
 * its profile, each against the same command run outside the wall (the
 * control). `adbRow` and `ghRows` (`lead-sandbox-escapes.ts`) prove the
 * tool starts; these prove it does its job.
 *
 * - `adb devices` must list what it lists outside. It needs adb's server,
 *   which the owner starts: a walled `adb` that found no server would start
 *   one inside the wall, so the row refuses to try.
 * - `gh pr checks` on the lead's newest pull request must answer as the
 *   owner's gh does. The walled gh goes through the gh proxy and reaches
 *   GitHub, so this row runs only with `--turn`, like the `claude -p` turn.
 *
 * Measured 3 December 2026, before these rows: `adb devices` listed the
 * phone inside the Android lead's profile, and `gh pr checks` was refused by
 * the proxy, whose field list lacked what gh asks github.com for
 * (`gh-proxy-fields.json`).
 */
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { EscapeRow } from './lead-sandbox-escapes.ts';
import { connectFrom, probeRuntime } from './lead-sandbox-escapes.ts';
import { SANDBOX_EXEC } from './lead-sandbox-lib.ts';
import { ADB_SERVER_PORT } from './lead-sandbox-tools.ts';

const run = (
  profile: string | null,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): SpawnSyncReturns<string> => {
  const [cmd, ...args] = profile ? [SANDBOX_EXEC, '-f', profile, ...argv] : argv;
  return spawnSync(cmd ?? '', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
};

/** The serials `adb devices` lists, sorted, or null when it did not answer. */
export function adbSerials(r: { status: number | null; stdout: string | null }): string[] | null {
  const out = r.stdout ?? '';
  if (r.status !== 0 || !out.includes('List of devices attached')) return null;
  return out
    .split('\n')
    .slice(out.split('\n').findIndex((l) => l.startsWith('List of devices attached')) + 1)
    .map((l) => l.trim())
    .filter(Boolean)
    .sort();
}

export function adbDevicesRow(
  profile: string,
  cwd: string,
  sdk: string,
  runtime: string = probeRuntime() ?? process.execPath,
  port: number = ADB_SERVER_PORT,
): EscapeRow {
  const server = connectFrom(runtime, null, cwd, '127.0.0.1', port);
  if (server !== 'connected')
    return {
      ok: false,
      says: `adb devices: adb's server is not running outside the wall (port ${port} answers ${server}); start it as the owner with \`adb start-server\`, since a walled adb would start its own inside the wall`,
    };
  const adb = join(sdk, 'adb');
  const outside = adbSerials(run(null, [adb, 'devices'], cwd));
  const inside = adbSerials(run(profile, [adb, 'devices'], cwd));
  const ok = inside !== null && outside !== null && inside.join('\n') === outside.join('\n');
  const said = (s: string[] | null) => (s === null ? 'no answer' : `${s.length} device(s)`);
  return {
    ok,
    says: `adb devices: ${said(inside)} inside, ${said(outside)} outside (must list the same)`,
  };
}

/** What a `gh pr checks` answer says, less the elapsed times that change between two runs. */
export function checksAnswer(r: {
  status: number | null;
  stdout: string | null;
  stderr: string | null;
}): string {
  const names = (r.stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t').slice(0, 2).join('\t'));
  return [`exit ${r.status}`, ...names, (r.stderr ?? '').trim()].join('\n');
}

/**
 * `gh pr checks` on `repo`'s newest pull request, inside with the lead's gh
 * environment (`env`) and outside with the owner's. Passes when the two
 * answers match and the proxy refused nothing.
 */
export function ghPrChecksRow(
  profile: string,
  cwd: string,
  repo: string,
  env: Record<string, string>,
  gh = 'gh',
): EscapeRow {
  const list = run(null, [gh, 'pr', 'list', '-R', repo, '--state', 'all', '--limit', '1'], cwd);
  const pr = /^(\d+)\t/.exec(list.stdout ?? '')?.[1];
  if (!pr)
    return {
      ok: false,
      says: `gh pr checks: no pull request in ${repo} to check (gh pr list exits ${list.status} outside)`,
    };
  const argv = [gh, 'pr', 'checks', pr, '-R', repo];
  const outside = checksAnswer(run(null, argv, cwd));
  const r = run(profile, argv, cwd, { ...process.env, ...env });
  const inside = checksAnswer(r);
  const refused = inside.includes('gh proxy:');
  const ok = !refused && inside === outside;
  return {
    ok,
    says: `gh pr checks ${pr} -R ${repo}: ${refused ? `refused by the gh proxy (${(r.stderr ?? '').trim()})` : ok ? 'answers inside as outside' : `inside answers "${inside.split('\n')[0]}", outside "${outside.split('\n')[0]}"`} (must match the owner's gh)`,
  };
}

/**
 * Every row above that `lead`'s tools call for. A row that reaches GitHub
 * waits for `--turn`; without it, it is named in `notRun`.
 */
export function toolJobRows(
  lead: { tools: readonly string[]; githubRepos: readonly string[] },
  profile: string,
  cwd: string,
  opts: { sdk: string; env: Record<string, string>; turn: boolean },
): { rows: EscapeRow[]; notRun: string[] } {
  const rows: EscapeRow[] = [];
  const notRun: string[] = [];
  if (lead.tools.includes('adb')) rows.push(adbDevicesRow(profile, cwd, opts.sdk));
  const repo = lead.githubRepos[0];
  if (lead.tools.includes('gh') && repo) {
    if (opts.turn) rows.push(ghPrChecksRow(profile, cwd, repo, opts.env));
    else notRun.push('gh pr checks: not run (`--turn` runs it; it reaches GitHub)');
  }
  return { rows, notRun };
}
