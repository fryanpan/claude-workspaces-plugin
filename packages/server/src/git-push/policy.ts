/**
 * Which repos a board's lead may push to through its server, and which of
 * them may skip a person's approval.
 *
 * The policy is a file in the server's data dir, `git-push.json`:
 *
 *   { "boards": { "<boardId>": { "repos": [
 *       { "repo": "owner/name" },
 *       { "repo": "owner/other", "approval": true },
 *       { "repo": "outside-org/app", "workflowApprovers": "editors" } ] } } }
 *
 * A push goes through without a person unless its repo says
 * `"approval": true`, which holds every push to it. Whatever the flag, a
 * push that touches `.github/` waits for a person (`pusher.ts`): a workflow
 * runs with the repo's Actions secrets once it lands, and GitHub cannot stop
 * a deploy key from writing one on a public repo, so that check is the only
 * one there is. Only the board's owner may release that hold, unless the
 * repo says `"workflowApprovers": "editors"`: the operator writes that for an
 * outside org's own repo, whose secrets are the org's, so its own editors
 * approve its workflow changes.
 *
 * A board may also say `"proxy": { "keySha256": "<64 hex>" }`. Its pushes to
 * a repo not in `repos` then go to the git relay on the Mac
 * (`proxy-link.ts`), which holds that board's repo list and decides; `repos`
 * here keeps its deploy keys. The value is the SHA-256 of the relay's key for
 * this board, so this machine stores nothing that opens anything.
 *
 * No route writes it. The operator edits it on the machine: on the Mac in
 * prod's data dir, which a walled lead's profile denies; on a project
 * machine in `/data/cw`, mode 700 as `cw`, over `fly ssh console`. So the
 * lead that asks for a push can neither read nor change the list it is
 * judged against. It is read again on every request, so an edit needs no
 * restart, and a file that does not parse allows nothing.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const GIT_PUSH_POLICY_FILE = 'git-push.json';

export interface RepoRule {
  /** `owner/name`, as GitHub spells it. */
  repo: string;
  /** Hold every push for a person's answer on a review item. False unless the file says true. */
  approval: boolean;
  /**
   * Who may approve a push that changes `.github/`: the board's owner, or
   * any member who may edit the board. `owner` unless the file says
   * `editors`.
   */
  workflowApprovers: WorkflowApprovers;
}

export type WorkflowApprovers = 'owner' | 'editors';

/** `owner/name`: GitHub's own character set, no dot-only segment. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export function isRepoName(repo: string): boolean {
  if (!REPO.test(repo)) return false;
  const name = repo.split('/')[1] ?? '';
  return name !== '.' && name !== '..' && !name.endsWith('.git');
}

/**
 * A branch name the server will push: git's own ref-name rules, written out
 * so no git runs to judge input, plus no leading dash (it would read as an
 * option) and nothing outside a plain character set.
 */
export function isBranchName(branch: string): boolean {
  if (branch.length === 0 || branch.length > 200) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) return false;
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/')) return false;
  if (branch.endsWith('.') || branch.includes('..') || branch.includes('//')) return false;
  if (branch === 'HEAD' || branch.startsWith('refs/')) return false;
  return branch.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'));
}

/** The rules for every board, from the policy text. Null when it does not parse. */
export function parsePolicy(text: string): Map<string, RepoRule[]> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const boards = (raw as { boards?: unknown } | null)?.boards;
  if (typeof boards !== 'object' || boards === null || Array.isArray(boards)) return null;
  const out = new Map<string, RepoRule[]>();
  for (const [boardId, entry] of Object.entries(boards)) {
    const repos = (entry as { repos?: unknown } | null)?.repos;
    if (!Array.isArray(repos)) return null;
    const rules: RepoRule[] = [];
    for (const r of repos) {
      const repo = (r as { repo?: unknown } | null)?.repo;
      const approval = (r as { approval?: unknown }).approval;
      const approvers = (r as { workflowApprovers?: unknown }).workflowApprovers;
      if (typeof repo !== 'string' || !isRepoName(repo)) return null;
      if (approval !== undefined && typeof approval !== 'boolean') return null;
      if (approvers !== undefined && approvers !== 'owner' && approvers !== 'editors') return null;
      rules.push({
        repo,
        approval: approval === true,
        workflowApprovers: approvers === 'editors' ? 'editors' : 'owner',
      });
    }
    out.set(boardId, rules);
  }
  return out;
}

/** The rule for `repo` on `boardId`, or null when the board may not push to it. */
export function ruleFor(dataDir: string, boardId: string, repo: string): RepoRule | null {
  let text: string;
  try {
    text = readFileSync(join(dataDir, GIT_PUSH_POLICY_FILE), 'utf8');
  } catch {
    return null;
  }
  const rules = parsePolicy(text)?.get(boardId) ?? [];
  // GitHub treats owner and name case-insensitively; so does the list.
  return rules.find((r) => r.repo.toLowerCase() === repo.toLowerCase()) ?? null;
}

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * Each board the policy text gives a relay, with the SHA-256 of its key.
 * A file whose repo lists do not parse allows nothing, the relay included.
 */
export function proxyHashes(text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (parsePolicy(text) === null) return out;
  const { boards } = JSON.parse(text) as { boards: Record<string, { proxy?: unknown }> };
  for (const [boardId, entry] of Object.entries(boards)) {
    const hash = (entry.proxy as { keySha256?: unknown } | null | undefined)?.keySha256;
    if (typeof hash === 'string' && SHA256.test(hash)) out.set(boardId, hash);
  }
  return out;
}

/** The SHA-256 of the relay's key for `boardId`, or null when it has no relay. */
export function proxyKeyHash(dataDir: string, boardId: string): string | null {
  try {
    const text = readFileSync(join(dataDir, GIT_PUSH_POLICY_FILE), 'utf8');
    return proxyHashes(text).get(boardId) ?? null;
  } catch {
    return null;
  }
}

/** Whether `key` is the relay's key for `boardId`, compared in constant time. */
export function isProxyKey(dataDir: string, boardId: string, key: string | null): boolean {
  const want = proxyKeyHash(dataDir, boardId);
  if (want === null || key === null) return false;
  const given = createHash('sha256').update(key).digest();
  return timingSafeEqual(given, Buffer.from(want, 'hex'));
}
