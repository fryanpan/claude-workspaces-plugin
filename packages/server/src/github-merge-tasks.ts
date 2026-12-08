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

/**
 * Whether a link points at this pull request. `/pull/12`, `/pull/12/files`
 * and a query or fragment on either are the same pull request; the owner and
 * name compare without case, as GitHub resolves them.
 */
export function linksPr(url: string, pr: MergedPr): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return false;
  const m = PR_PATH.exec(parsed.pathname);
  if (!m) return false;
  return (m[1] ?? '').toLowerCase() === pr.repo.toLowerCase() && Number(m[2]) === pr.number;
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
