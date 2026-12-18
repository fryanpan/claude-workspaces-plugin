/**
 * A lead's push, from the bundle it sent to the ref on GitHub.
 *
 * Each push is judged twice when it waits for approval: once when it is
 * asked for, so a person is only ever asked about a push that would land,
 * and again when they answer, because the list, upstream or the branch may
 * have moved in between. Judging means, in order:
 *
 *  1. the repo is on the board's list (`policy.ts`);
 *  2. the host has a credential (`credential.ts`);
 *  3. upstream names a default branch, and the branch is not it;
 *  4. the bundle carries exactly one ref, `refs/heads/<branch>`;
 *  5. every commit it builds on came from upstream (`run.ts`);
 *  6. its tip descends from upstream's tip of the branch, so it is never a
 *     force-push.
 *
 * A push then goes through at once unless its repo opts in with
 * `"approval": true`, which holds every push to it. Whatever the flag, a
 * push that adds, changes or deletes anything under `.github/` is held: a
 * workflow runs with the repo's Actions secrets as soon as it lands on any
 * branch, and a deploy key may write one on a public repo, so this hold is
 * the only gate on it, and on a repo the board's owner owns only the
 * owner's Push releases it: a repo's rule must say
 * `"workflowApprovers": "editors"` (an outside org's own repo) before an
 * editor's does. A held push is filed as a decision review
 * item with `step: 'push'` (owner-only when the board reserves that step,
 * or when it is a workflow change only the owner may approve),
 * at most `MAX_HELD_PER_BOARD` at a time. It runs only when the item's
 * answer chose Push AND carries `answeredBy`, which the store writes for a
 * person and never for an agent (`review-items/approver.ts`), so the lead
 * cannot approve its own push. An agent's answer is taken back: the push stays
 * held for a person.
 *
 * A repo that is not on this machine's list, on a board with a relay key
 * (`policy.ts` `proxy`), goes to the git relay on the Mac (`proxy-link.ts`).
 * The Mac holds that board's list, judges the push with the same `run.ts`
 * and says whether a person must approve; the item is filed and answered
 * here, the same way. An approved push waits for the Mac if it is away.
 */
import { join } from 'node:path';
import type { AccessRole } from '../share/board-access.ts';
import type { TaskStore } from '../tasks.ts';
import { approvalRefusal, byPerson } from './approval-check.ts';
import { type JudgedPush, PUSH_REJECT, approvalItem } from './approval-item.ts';
import type { PushAuth, PushCredential } from './credential.ts';
import { type GitRunner, realGit } from './git.ts';
import { type WorkflowApprovers, proxyKeyHash, ruleFor } from './policy.ts';
import { type PullRequestText, type PushVerdict, type Refusal, isPassing } from './proxy-jobs.ts';
import { ProxyGone, ProxyLink } from './proxy-link.ts';
import { type PushRecord, PushRecords, type PushState } from './records.ts';
import { type RunResult, githubUrlFor, runPush } from './run.ts';

export { PUSH_APPROVE, PUSH_REJECT } from './approval-item.ts';
export type { PushRecord, PushState } from './records.ts';

/** Who files the approval item: the server, on the lead's behalf. */
export const GIT_PUSH_ACTOR = {
  id: 'agent-workspaces-server',
  name: 'Claude Workspaces',
  kind: 'agent',
};

export interface PushOutcome {
  status: number;
  record: PushRecord;
}

export interface GitPusherOptions {
  dataDir: string;
  taskStore: TaskStore;
  credential: PushCredential;
  /** What a person may do on a board, or null for a non-member (`FeatureDeps`). */
  personAccessOn: (boardId: string, person: { id: string; email?: string }) => AccessRole | null;
  /** Upstream's URL for `owner/name`. Tests point it at a local bare repo. */
  remoteUrlFor?: (repo: string, auth: PushAuth['kind']) => string;
  runGit?: GitRunner;
  /** The Mac's relay, for a board that has one. Absent: none is ever connected. */
  proxy?: ProxyLink;
  /** The first wait before an approved push the Mac could not judge is sent again. */
  approvedRetryMs?: number;
  now?: () => number;
}

const GONE =
  'the Mac that reaches GitHub went away before it answered; asking again with the same commits is safe, and answers up-to-date if this push landed';

/** Pushes one board may have waiting for a person at once. */
export const MAX_HELD_PER_BOARD = 5;

/** Times an approved push is sent again, the wait doubling: half an hour in all. */
const APPROVED_RETRIES = 5;

export class GitPusher {
  private readonly root: string;
  private readonly records: PushRecords;
  private readonly proxy: ProxyLink;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly remoteUrlFor: (repo: string, auth: PushAuth['kind']) => string;
  private readonly runGit: GitRunner;
  private readonly now: () => number;
  private readonly unsubscribe: () => void;
  /** Held pushes whose answer is being acted on, so a second event waits. */
  private readonly answering = new Set<string>();
  /** Approved pushes the Mac could not judge yet: how often, and the next try. */
  private readonly retries = new Map<string, { n: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly o: GitPusherOptions) {
    this.root = join(o.dataDir, 'git-push');
    this.records = new PushRecords(this.root);
    this.proxy = o.proxy ?? new ProxyLink();
    this.remoteUrlFor = o.remoteUrlFor ?? githubUrlFor;
    this.runGit = o.runGit ?? realGit;
    this.now = o.now ?? Date.now;
    this.unsubscribe = o.taskStore.onEvent((e) => {
      if (e.type !== 'decision.answered' || !e.reviewItemId) return;
      const held = this.records
        .all()
        .find((r) => r.state === 'awaiting-approval' && r.reviewItemId === e.reviewItemId);
      if (held) this.once(held, () => this.answered(held));
    });
    // What a person approved while the Mac was away goes when it returns.
    this.proxy.onConnect((boardId) => {
      for (const r of this.records.all())
        if (r.boardId === boardId && r.state === 'approved')
          this.once(r, () => this.sendApproved(r));
    });
  }

  stop(): void {
    this.unsubscribe();
    for (const { timer } of this.retries.values()) clearTimeout(timer);
  }

  /** Run `act` on this record unless something is already acting on it. */
  private once(record: PushRecord, act: () => Promise<void>): void {
    if (this.answering.has(record.id)) return;
    this.answering.add(record.id);
    void act().finally(() => this.answering.delete(record.id));
  }

  /** Where the route writes an incoming bundle before calling `submit`. */
  bundlePath(id: string): string {
    return this.records.bundlePath(id);
  }

  get(boardId: string, id: string): PushRecord | null {
    const r = this.records.get(id);
    return r && r.boardId === boardId ? r : null;
  }

  async submit(input: {
    id: string;
    boardId: string;
    repo: string;
    branch: string;
    taskId?: string;
    pr?: PullRequestText;
    requestedBy: string;
  }): Promise<PushOutcome> {
    const at = this.now();
    const record: PushRecord = {
      id: input.id,
      boardId: input.boardId,
      repo: input.repo,
      branch: input.branch,
      state: 'refused',
      requestedBy: input.requestedBy,
      at,
      updatedAt: at,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.pr ? { pr: input.pr } : {}),
    };
    const rule = ruleFor(this.o.dataDir, input.boardId, input.repo);
    if (!rule) {
      if (proxyKeyHash(this.o.dataDir, input.boardId)) return this.submitViaProxy(record);
      return this.finish(
        record,
        403,
        'repo-not-listed',
        `${input.repo} is not on this board's push list`,
      );
    }
    if (record.pr) {
      return this.finish(
        record,
        400,
        'pull-request-needs-proxy',
        `${input.repo} is pushed with a deploy key, which cannot open a pull request; push without &pr=1`,
      );
    }
    if (rule.approval) {
      const cannot = this.cannotHold(
        record,
        `pushes to ${input.repo} wait for a person's approval`,
      );
      if (cannot) return cannot;
    }
    const judged = await this.run(record, !rule.approval, true);
    if (!judged.ok) return this.refuse(record, judged);
    record.sha = judged.sha;
    if (judged.upToDate) {
      record.state = 'up-to-date';
      record.message = `${input.branch} is already at ${judged.sha.slice(0, 12)}`;
      return this.done(record, 200);
    }
    if (judged.pushed) return this.pushed(record, judged.sha);
    if (!rule.approval) {
      // The repo does not ask for approval, but the push touches `.github/`, so it was not sent.
      const cannot = this.cannotHold(
        record,
        `this push changes ${judged.github.join(', ')}, and a change under .github/ waits for a person's approval`,
      );
      if (cannot) return cannot;
    }
    return this.hold(record, judged, rule.workflowApprovers);
  }

  /** A push the Mac judges: it sends it, refuses it, or says a person must approve. */
  private async submitViaProxy(record: PushRecord): Promise<PushOutcome> {
    record.viaProxy = true;
    if (!this.proxy.online(record.boardId)) {
      return this.finish(
        record,
        503,
        'proxy-offline',
        'the Mac that reaches GitHub is not connected; nothing was sent or queued, so ask again later',
      );
    }
    let r: PushVerdict | Refusal;
    try {
      r = await this.askProxy(record);
    } catch (err) {
      if (!(err instanceof ProxyGone)) throw err;
      return this.finish(record, 504, 'proxy-gone', GONE, 'failed');
    }
    if (!r.ok) return this.finish(record, r.status, r.error, r.message);
    record.sha = r.sha;
    record.workflowApprovers = r.workflowApprovers;
    if (!r.needsApproval) return this.settled(record, r);
    const cannot = this.cannotHold(
      record,
      r.github.length
        ? `this push changes ${r.github.join(', ')}, and a change under .github/ waits for a person's approval`
        : `pushes and pull requests to ${record.repo} wait for a person's approval`,
    );
    return cannot ?? this.hold(record, r, r.workflowApprovers);
  }

  private async askProxy(record: PushRecord, approvedSha?: string): Promise<PushVerdict | Refusal> {
    const answer = await this.proxy.request(
      record.boardId,
      {
        // The approved push is its own job: the relay answers a job id it
        // already sent to GitHub from its ledger.
        id: approvedSha ? `${record.id}-approved` : record.id,
        kind: 'push',
        repo: record.repo,
        branch: record.branch,
        ...(approvedSha ? { approvedSha } : {}),
        ...(record.pr ? { pr: record.pr } : {}),
      },
      this.bundlePath(record.id),
    );
    if (answer.ok && !('needsApproval' in answer)) throw new Error('not a push answer');
    return answer;
  }

  /** Nothing is left to ask: the branch is on GitHub. */
  private settled(record: PushRecord, r: PushVerdict): PushOutcome {
    if (r.prUrl) record.prUrl = r.prUrl;
    if (r.prError) record.prError = r.prError;
    const pull = r.prUrl ? `; pull request ${r.prUrl}` : '';
    const failed = r.prError ? `; the pull request was not opened: ${r.prError}` : '';
    if (r.pushed) return this.pushed(record, r.sha, pull + failed);
    record.state = 'up-to-date';
    record.message = `${record.branch} is already at ${r.sha.slice(0, 12)}${pull}${failed}`;
    record.error = undefined;
    return this.done(record, 200);
  }

  /** Send what a person approved, or leave it `approved` for the Mac's return. */
  private async sendApproved(record: PushRecord): Promise<void> {
    const first = record.state !== 'approved';
    record.state = 'approved';
    record.updatedAt = this.now();
    record.message = 'approved; it is sent as soon as the Mac that reaches GitHub is connected';
    this.records.put(record);
    let r: PushVerdict | Refusal;
    try {
      r = await this.askProxy(record, record.sha);
    } catch (err) {
      if (!(err instanceof ProxyGone)) throw err;
      // Gone: it waits for the Mac. Still there and never answered: over.
      if (!this.proxy.online(record.boardId)) {
        if (first) this.note(record);
        return;
      }
      r = { ok: false, status: 504, error: 'proxy-gone', message: GONE };
    }
    // A fault on the Mac's side does not use up a person's answer.
    if (!r.ok && isPassing(r) && this.retryLater(record, r.message)) return;
    this.retries.delete(record.id);
    if (r.ok) this.settled(record, r);
    else this.finish(record, r.status, r.error, r.message);
    this.note(record);
  }

  /** Leave `record` approved and try once more after a wait; false when that is used up. */
  private retryLater(record: PushRecord, why: string): boolean {
    const last = this.retries.get(record.id);
    clearTimeout(last?.timer);
    const n = (last?.n ?? 0) + 1;
    if (n > APPROVED_RETRIES) return false;
    const timer = setTimeout(
      () => this.once(record, () => this.sendApproved(record)),
      (this.o.approvedRetryMs ?? 60_000) * 2 ** (n - 1),
    );
    timer.unref?.();
    this.retries.set(record.id, { n, timer });
    record.message = `approved; not sent yet: ${why}; it is tried again`;
    this.records.put(record);
    return true;
  }

  /** Why `record` cannot be held for a person, or null when it can. */
  private cannotHold(record: PushRecord, why: string): PushOutcome | null {
    const task = record.taskId ? this.o.taskStore.getTask(record.taskId) : undefined;
    if (!task || task.workspaceId !== record.boardId) {
      return this.finish(
        record,
        400,
        'task-required',
        `${why}; name a task on this board with ?task=<taskId>`,
      );
    }
    if (this.heldOn(record.boardId) >= MAX_HELD_PER_BOARD) {
      return this.finish(
        record,
        429,
        'too-many-held',
        `this board already has ${MAX_HELD_PER_BOARD} pushes waiting for a person; wait for an answer first`,
      );
    }
    return null;
  }

  /**
   * Judge, and push when `push` is set, under the repo's lock. `holdGithub`
   * keeps back a push that touches `.github/` until a person approved it.
   */
  private run(record: PushRecord, push: boolean, holdGithub: boolean): Promise<RunResult> {
    return this.locked(record.repo, () =>
      runPush(
        {
          root: this.root,
          credential: this.o.credential,
          remoteUrlFor: this.remoteUrlFor,
          runGit: this.runGit,
        },
        {
          id: record.id,
          repo: record.repo,
          branch: record.branch,
          bundle: this.bundlePath(record.id),
          holdGithub,
        },
        push,
      ),
    );
  }

  private refuse(record: PushRecord, r: Extract<RunResult, { ok: false }>): PushOutcome {
    const state: PushState = r.error === 'push-failed' ? 'failed' : 'refused';
    return this.finish(record, r.status, r.error, r.message, state);
  }

  private pushed(record: PushRecord, sha: string, more = ''): PushOutcome {
    record.state = 'pushed';
    record.message = `pushed ${sha.slice(0, 12)} to ${record.repo} ${record.branch}${more}`;
    record.error = undefined;
    return this.done(record, 200);
  }

  private heldOn(boardId: string): number {
    const waiting = (r: PushRecord) => r.state === 'awaiting-approval' || r.state === 'approved';
    return this.records.all().filter((r) => r.boardId === boardId && waiting(r)).length;
  }

  private hold(
    record: PushRecord,
    judged: JudgedPush,
    workflowApprovers: WorkflowApprovers,
  ): PushOutcome {
    const taskId = record.taskId ?? '';
    const ownerOnly = judged.github.length > 0 && workflowApprovers === 'owner';
    const res = this.o.taskStore.addReviewItem(taskId, approvalItem(record, judged, ownerOnly), {
      actor: { ...GIT_PUSH_ACTOR },
    });
    if (!res.ok) {
      return this.finish(
        record,
        400,
        'approval-unfiled',
        `could not file the approval item: ${res.error}`,
      );
    }
    record.state = 'awaiting-approval';
    record.reviewItemId = res.item.id;
    record.github = judged.github;
    record.message = `waiting for a person to answer the review item on task ${taskId}`;
    record.error = undefined;
    this.records.put(record);
    return { status: 202, record };
  }

  /** The held push's item was answered: push only on a person's Push. */
  private async answered(record: PushRecord): Promise<void> {
    const item = this.o.taskStore
      .listReviewItems(record.taskId ?? '')
      .find((r) => r.id === record.reviewItemId);
    const answer = item?.answer;
    if (!answer) return;
    // An agent's answer, either way, is not a decision. The store lets only
    // the answerer change an answer, so it is taken back in that answerer's
    // name (it stays in `priorAnswers`): the item is open again and the push
    // stays held for a person.
    if (!byPerson(answer.answeredBy)) {
      this.o.taskStore.undoTaskReviewAnswer(record.taskId ?? '', record.reviewItemId ?? '', {
        actor: { id: GIT_PUSH_ACTOR.id, name: answer.by, kind: 'agent' },
      });
      this.o.taskStore.appendNote(record.taskId ?? '', {
        kind: 'status',
        text: `Push ${record.branch} to ${record.repo}: ${answer.by} answered for an agent, so nothing was sent; it waits for a person.`,
        agent: GIT_PUSH_ACTOR.name,
        ts: this.now(),
      });
      return;
    }
    if (answer.answeredWith === PUSH_REJECT) {
      this.finish(record, 200, 'rejected', `${answer.by} chose not to push`, 'rejected');
      this.note(record);
      return;
    }
    const refusal = approvalRefusal(this.o, record, answer);
    if (refusal) {
      this.finish(record, 403, 'not-approved', `${refusal}; nothing was sent — ask again`);
      this.note(record);
      return;
    }
    if (record.viaProxy) return this.sendApproved(record);
    record.updatedAt = this.now();
    const judged = await this.run(record, true, false);
    if (!judged.ok) this.refuse(record, judged);
    else if (judged.upToDate) {
      record.state = 'up-to-date';
      this.done(record, 200);
    } else this.pushed(record, judged.sha);
    this.note(record);
  }

  private note(record: PushRecord): void {
    if (!record.taskId) return;
    this.o.taskStore.appendNote(record.taskId, {
      kind: 'status',
      text: `Push ${record.branch} to ${record.repo}: ${record.state}. ${record.message ?? ''}`.trim(),
      agent: GIT_PUSH_ACTOR.name,
      ts: this.now(),
    });
  }

  private finish(
    record: PushRecord,
    status: number,
    error: string,
    message: string,
    state: PushState = 'refused',
  ): PushOutcome {
    record.state = state;
    if (state !== 'rejected') record.error = error;
    record.message = message;
    return this.done(record, status);
  }

  /** A push that is over: its bundle goes (transient, so a hard delete). */
  private done(record: PushRecord, status: number): PushOutcome {
    record.updatedAt = this.now();
    this.records.finish(record);
    return { status, record };
  }

  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }
}
