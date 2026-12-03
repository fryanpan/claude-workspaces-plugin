/**
 * The data dir of every server installed on this machine, so the wall can
 * deny it after every other rule wherever it sits.
 *
 * A server's data dir holds its signing key (`share-cookie.key`) and the
 * broker's policy file. Anyone who reads the key can sign a policy, and
 * anyone who writes the policy file can put an older one back. Prod's usual
 * data dir is under the prod root, which the profile already denies last.
 * But `scripts/launchd/install.sh` takes any `CW_DATA_DIR`, and one outside
 * the prod root sat under only the home-folder deny, which a lead's `allow`
 * reopens.
 *
 * Found by reading each launchd agent in `~/Library/LaunchAgents`: the
 * `CW_DATA_DIR` it sets, and a `--data-dir` in its arguments, which beats the
 * variable (`packages/server/src/data-dir.ts`). Every agent that names one is
 * counted, whatever its label, because `CW_LAUNCHD_LABEL` can rename prod.
 * An agent that mentions a data dir but cannot be read stops the launch: a
 * wall that silently left a data dir open would be the bug this exists for.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The launchd agent's keys this reads, as `plutil -convert json` gives them. */
export interface LaunchAgent {
  EnvironmentVariables?: Record<string, unknown>;
  ProgramArguments?: unknown[];
  WorkingDirectory?: unknown;
}

/**
 * The data dirs one agent names: its `CW_DATA_DIR` and its `--data-dir`. A
 * relative one is resolved the way the server sees it, from the agent's
 * `WorkingDirectory`, or `/` where launchd is given none. One that comes out
 * as `/` is refused: denying it would wall the lead out of everything.
 */
export function dataDirsOfAgent(agent: LaunchAgent): string[] {
  const out: string[] = [];
  const env = agent.EnvironmentVariables?.CW_DATA_DIR;
  if (typeof env === 'string') out.push(env.trim());
  const args = agent.ProgramArguments ?? [];
  args.forEach((a, i) => {
    if (a === '--data-dir' && typeof args[i + 1] === 'string')
      out.push((args[i + 1] as string).trim());
    else if (typeof a === 'string' && a.startsWith('--data-dir=')) out.push(a.slice(11).trim());
  });
  const cwd = typeof agent.WorkingDirectory === 'string' ? agent.WorkingDirectory : '/';
  const dirs = out.filter((p) => p !== '').map((p) => resolve(cwd, p));
  if (dirs.includes('/')) throw new Error('a launch agent names / as its data dir');
  return [...new Set(dirs)];
}

/** `plutil`, which reads the XML and binary forms alike; `null` when it cannot. */
function readAgent(path: string): LaunchAgent | null {
  const r = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path], {
    encoding: 'utf8',
  });
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout) as LaunchAgent;
  } catch {
    return null;
  }
}

/** Every data dir an installed launchd agent of `home` names. */
export function findServerDataDirs(
  home: string,
  read: (path: string) => LaunchAgent | null = readAgent,
): string[] {
  const dir = join(home, 'Library', 'LaunchAgents');
  if (!existsSync(dir)) return [];
  const found = new Set<string>();
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith('.plist'))
    .sort()) {
    const path = join(dir, name);
    const agent = read(path);
    if (!agent) {
      if (mentionsDataDir(path)) throw new Error(`cannot read ${path}, which names a data dir`);
      continue;
    }
    for (const d of dataDirsOfAgent(agent)) found.add(d);
  }
  return [...found];
}

function mentionsDataDir(path: string): boolean {
  try {
    const text = readFileSync(path, 'latin1');
    return text.includes('CW_DATA_DIR') || text.includes('--data-dir');
  } catch {
    // Unreadable bytes may still name one.
    return true;
  }
}
