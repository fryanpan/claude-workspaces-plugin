/**
 * A merged pull request moves the tasks that link it.
 *
 * The relay pushes the broker's merge line to the board
 * (`routes/github-hub.ts`). When that line says a pull request merged, each
 * task on the board whose links point at that pull request is acted on:
 *
 * - open done-when lines: the task stays where it is and gets one status
 *   note naming the merge and the first open line. The board refuses done
 *   while a line is open, and a merge is not proof of any line.
 * - no open lines and `in-progress`: moved to done through the ordinary
 *   transition gate, with a note naming the pull request.
 * - links another pull request no earlier merge note records: one status
 *   note, nothing moved, so the task closes when the last of them merges.
 * - any other status: one status note, nothing moved. A `todo` or `triage`
 *   row was not being worked, so a merge is news about it, not its close.
 * - already done: nothing.
 *
 * The line is read only from its fixed opening, `🔀 PR #<n> merged on
 * \`<repo>\`:`, which the broker writes before the title anybody can type,
 * and its repo must be the repo the push names. A close without a merge
 * opens with 🚫 and does nothing. The pull request's address is built from
 * the repo and number, never taken from the text.
 */
import { doneWhenRefusal, firstOpenDoneWhen } from '@claude-workspaces/core/done-when';
import type { Task, TaskStatus } from '@claude-workspaces/core/task-wire';
import { type GithubEventPush, isValidRepo } from './github-hub.ts';

/** Who the move and the note are attributed to: the server itself. */
export const GITHUB_MERGE_ACTOR = {
  id: 'agent-workspaces-server',
  name: 'Claude Workspaces',
  kind: 'agent',
} as const;

export interface MergedPr {
  repo: string;
  number: number;
  url: string;
}

/** What happened to one linked task. */
export interface MergeTaskOutcome {
  taskId: string;
  outcome: 'done' | 'noted' | 'already-done';
}

export interface MergeTaskStore {
  listTasks(workspaceId: string): Task[];
  transition(
    taskId: string,
    to: TaskStatus,
    opts: { actor: { id: string; name: string; kind?: string }; note?: string },
  ): { ok: boolean; message?: string; error?: string };
  appendNote(
    taskId: string,
    input: { kind: 'status'; text: string; agent: string; ts: number },
  ): unknown;
}

const MERGE_OPENING = /^🔀 PR #([1-9][0-9]{0,8}) merged on `([^`]{1,141})`:/;

/** The pull request a pushed merge line says merged, or null for any other push. */
export function mergedPrOf(push: Pick<GithubEventPush, 'repo' | 'kind' | 'text'>): MergedPr | null {
  if (push.kind !== 'merge') return null;
  const m = MERGE_OPENING.exec(push.text);
  if (!m) return null;
  const repo = m[2] ?? '';
  if (!isValidRepo(repo) || repo.toLowerCase() !== push.repo.toLowerCase()) return null;
  const number = Number(m[1]);
  return { repo, number, url: `https://github.com/${repo}/pull/${number}` };
}

const PR_PATH = /^\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]{0,8})(?:\/.*)?$/;
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

/**
 * The pull request a link points at, or null. `/pull/12`, `/pull/12/files`,
 * a query or fragment on either, `http:` and `www.github.com` all name the
 * same pull request, and GitHub resolves the owner and name without case.
 */
export function prOfUrl(url: string): { repo: string; number: number } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const m = PR_PATH.exec(parsed.pathname);
  if (!m) return null;
  return { repo: (m[1] ?? '').toLowerCase(), number: Number(m[2]) };
}

/** Whether a link points at this pull request. */
export function linksPr(url: string, pr: Pick<MergedPr, 'repo' | 'number'>): boolean {
  const at = prOfUrl(url);
  return at !== null && at.repo === pr.repo.toLowerCase() && at.number === pr.number;
}

const canonicalUrl = (pr: { repo: string; number: number }) =>
  `https://github.com/${pr.repo}/pull/${pr.number}`.toLowerCase();

/**
 * The other pull requests a task links that no earlier merge note on it
 * records. Every note this module writes holds `PR #<n> merged: <url>`, so a
 * task that links two pull requests closes on the second merge, not the
 * first. A note the store has since dropped reads as not merged, which only
 * ever holds a task open.
 */
function unmergedOthers(task: Task, pr: MergedPr): string[] {
  const notes = (task.notes ?? []).map((n) => n.text.toLowerCase());
  const seen = new Set<string>([canonicalUrl(pr)]);
  const out: string[] = [];
  for (const ref of task.links) {
    if (ref.kind !== 'url') continue;
    const other = prOfUrl(ref.url);
    if (!other) continue;
    const url = canonicalUrl(other);
    if (seen.has(url)) continue;
    seen.add(url);
    if (!notes.some((n) => n.includes(`pr #${other.number} merged: ${url}`))) out.push(url);
  }
  return out;
}

/** Act on every task on the board that links the merged pull request. */
export function moveTasksForMergedPr(
  store: MergeTaskStore,
  workspaceId: string,
  pr: MergedPr,
  now: () => number = Date.now,
): MergeTaskOutcome[] {
  const linked = store
    .listTasks(workspaceId)
    .filter((t) => t.links.some((r) => r.kind === 'url' && linksPr(r.url, pr)));
  const merged = `PR #${pr.number} merged: ${pr.url}`;
  const note = (taskId: string, text: string) =>
    store.appendNote(taskId, {
      kind: 'status',
      text,
      agent: GITHUB_MERGE_ACTOR.name,
      ts: now(),
    });
  const out: MergeTaskOutcome[] = [];
  for (const task of linked) {
    if (task.status === 'done') {
      out.push({ taskId: task.id, outcome: 'already-done' });
      continue;
    }
    const open = doneWhenRefusal(task.doneWhen) ? firstOpenDoneWhen(task.doneWhen) : undefined;
    if (open) {
      note(task.id, `${merged}. Not moved to done: "${open.text}" is not met yet.`);
      out.push({ taskId: task.id, outcome: 'noted' });
      continue;
    }
    const waiting = unmergedOthers(task, pr);
    if (waiting.length > 0) {
      note(
        task.id,
        `${merged}. Not moved to done: it also links ${waiting.join(', ')}, not merged yet.`,
      );
      out.push({ taskId: task.id, outcome: 'noted' });
      continue;
    }
    if (task.status !== 'in-progress') {
      note(task.id, `${merged}. Left at ${task.status}, since it was not in progress.`);
      out.push({ taskId: task.id, outcome: 'noted' });
      continue;
    }
    const moved = store.transition(task.id, 'done', { actor: GITHUB_MERGE_ACTOR, note: merged });
    if (moved.ok) {
      note(task.id, `Moved to done: ${merged}`);
      out.push({ taskId: task.id, outcome: 'done' });
    } else {
      const why = moved.message ?? moved.error ?? 'the transition was refused';
      note(task.id, `${merged}. Not moved to done: ${why}`);
      out.push({ taskId: task.id, outcome: 'noted' });
    }
  }
  return out;
}
