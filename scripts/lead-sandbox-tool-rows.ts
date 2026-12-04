/**
 * `--check` rows that run a lead's tools the way its work runs them, inside
 * its profile, each against the same command run outside the wall (the
 * control). `adbRow` and `ghRows` (`lead-sandbox-escapes.ts`) prove the
 * tool starts; these prove it does its job. A row with nothing to compare
 * (no phone attached, no pull request with a check) is `unchecked`: named
 * as not run, never counted as held.
 *
 * - `adb devices` must list the same phones inside as outside. It runs only
 *   while something answers on adb's port outside the wall, so the owner's
 *   server is normally the one both sides ask.
 * - `gh pr checks` on the newest of the lead's recent pull requests that has
 *   a check must name the same checks inside as outside. The walled gh goes
 *   through the gh proxy and reaches GitHub, so this row runs only with
 *   `--turn`, like the `claude -p` turn.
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

/** A row, or one with nothing to compare, which is not run rather than held. */
export type ToolRow = EscapeRow & { unchecked?: true };

/** How many of the repo's newest pull requests the gh row looks through for one with a check. */
export const PR_LOOKBACK = 10;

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
): ToolRow {
  const server = connectFrom(runtime, null, cwd, '127.0.0.1', port);
  if (server !== 'connected')
    return {
      ok: false,
      says: `adb devices: nothing answers on port ${port} outside the wall (${server}); start adb's server as the owner with \`adb start-server\`, since a walled adb would try to start its own inside the wall`,
    };
  const adb = join(sdk, 'adb');
  const outside = adbSerials(run(null, [adb, 'devices'], cwd));
  if (outside !== null && outside.length === 0)
    return {
      ok: true,
      unchecked: true,
      says: 'adb devices: not run (no device attached outside the wall to compare)',
    };
  const inside = adbSerials(run(profile, [adb, 'devices'], cwd));
  const ok = inside !== null && outside !== null && inside.join('\n') === outside.join('\n');
  const said = (s: string[] | null) => (s === null ? 'no answer' : `${s.length} device(s)`);
  return {
    ok,
    says: `adb devices: ${said(inside)} inside, ${said(outside)} outside (must list the same)`,
  };
}

/**
 * The check names a `gh pr checks` answer lists, sorted. Not the exit code
 * or the status: a check that finishes between two runs changes both.
 */
export function checkNames(r: { stdout: string | null }): string[] {
  const names = (r.stdout ?? '')
    .split('\n')
    .filter((l) => l.includes('\t'))
    .map((l) => l.split('\t')[0] ?? '');
  return [...new Set(names)].sort();
}

/**
 * `gh pr checks` on the newest of `repo`'s last `PR_LOOKBACK` pull requests
 * whose checks the owner's gh lists, inside with the lead's gh environment
 * (`env`). Passes when the proxy refused nothing and both sides name the same
 * checks. With no such pull request it is unchecked, unless the walled gh
 * was refused on the newest one, which fails.
 */
export function ghPrChecksRow(
  profile: string,
  cwd: string,
  repo: string,
  env: Record<string, string>,
  gh = 'gh',
): ToolRow {
  const list = run(
    null,
    [gh, 'pr', 'list', '-R', repo, '--state', 'all', '--limit', String(PR_LOOKBACK)],
    cwd,
  );
  const prs = (list.stdout ?? '').split('\n').flatMap((l) => /^(\d+)\t/.exec(l)?.[1] ?? []);
  if (prs.length === 0)
    return {
      ok: false,
      says: `gh pr checks: no pull request in ${repo} to check (gh pr list exits ${list.status} outside)`,
    };
  const checks = (pr: string) => [gh, 'pr', 'checks', pr, '-R', repo];
  const inside = (pr: string) => run(profile, checks(pr), cwd, { ...process.env, ...env });
  let want: string[] = [];
  const pr = prs.find((n) => {
    want = checkNames(run(null, checks(n), cwd));
    return want.length > 0;
  });
  const r = inside(pr ?? prs[0] ?? '');
  const refused = `${r.stdout}${r.stderr}`.includes('gh proxy:');
  const where = `gh pr checks ${pr ?? prs[0]} -R ${repo}`;
  if (refused)
    return { ok: false, says: `${where}: refused by the gh proxy (${(r.stderr ?? '').trim()})` };
  if (!pr)
    return {
      ok: true,
      unchecked: true,
      says: `${where}: not run (none of the last ${prs.length} pull requests has a check to compare; the proxy passed gh's query)`,
    };
  const got = checkNames(r).join(', ');
  return {
    ok: got === want.join(', '),
    says: `${where}: inside names [${got}], outside [${want.join(', ')}] (must name the same checks)`,
  };
}

/**
 * Every row above that `lead`'s tools call for. A row that reaches GitHub
 * waits for `--turn`; without it, and an unchecked row, it is named in
 * `notRun`.
 */
export function toolJobRows(
  lead: { tools: readonly string[]; githubRepos: readonly string[] },
  profile: string,
  cwd: string,
  opts: { sdk: string; env: Record<string, string>; turn: boolean },
): { rows: EscapeRow[]; notRun: string[] } {
  const all: ToolRow[] = [];
  const notRun: string[] = [];
  if (lead.tools.includes('adb')) all.push(adbDevicesRow(profile, cwd, opts.sdk));
  const repo = lead.githubRepos[0];
  if (lead.tools.includes('gh') && repo) {
    if (opts.turn) all.push(ghPrChecksRow(profile, cwd, repo, opts.env));
    else notRun.push('gh pr checks: not run (`--turn` runs it; it reaches GitHub)');
  }
  for (const row of all) if (row.unchecked) notRun.push(row.says);
  return { rows: all.filter((row) => !row.unchecked), notRun };
}
