/**
 * The daily wall report's row on push repos the private machine list does not
 * give a project. `fly-provision.yml` takes the repos from the list alone, so
 * a repo that is only on the machine was put there some other way: a hand-set
 * secret, an edited `git-push.json`, or a list changed back after a deploy.
 *
 * Two places on the machine name one: `git-push.json`'s rules, and the write
 * deploy keys in `CW_GITHUB_PUSH_KEYS`, whose repo names alone the probe
 * carries back. The lead's own key is not one of them: it is read-only, on a
 * repo the lead clones, and `deployKeyRows` fails it if it can write. Repos
 * pushed through the Mac's relay are in the Mac's `git-relay.json`.
 */
import type { MachineFacts } from './machine-facts.ts';
import type { Machine } from './machines.ts';
import type { Row } from './wall-drift.ts';

const CHECK = 'push repos are on the machine list';

export function pushListedRows(
  machines: readonly Machine[],
  facts: ReadonlyMap<string, MachineFacts>,
): Row[] {
  return [...facts].map(([project, f]) => {
    const row = (answer: string, ok: boolean): Row => ({ project, check: CHECK, answer, ok });
    // GitHub's names, and the server's key lookup, ignore case.
    const listed = new Set(
      (machines.find((m) => m.project === project)?.pushRepos ?? []).map((r) => r.toLowerCase()),
    );
    const named = new Map<string, string[]>();
    const add = (repo: string, where: string) => {
      const key = repo.toLowerCase();
      if (!listed.has(key)) named.set(key, [...new Set([...(named.get(key) ?? []), where])]);
    };
    for (const r of f.gitPush.rules) add(r.repo, 'git-push.json');
    for (const r of f.pushKeyRepos ?? []) add(r, 'a deploy key');
    if (named.size > 0)
      return row(
        `not on the list: ${[...named].map(([r, w]) => `${r} (${w.join(', ')})`).join(', ')}`,
        false,
      );
    if (f.gitPush.state === 'unparseable') return row('git-push.json does not parse', false);
    if (f.pushKeyRepos === undefined)
      return row(
        'deploy keys not reported: the machine runs an image older than this check',
        false,
      );
    if (f.pushKeyRepos === null) return row('the deploy keys could not be read', false);
    return row(f.gitPush.rules.length + f.pushKeyRepos.length === 0 ? 'none named' : 'yes', true);
  });
}
