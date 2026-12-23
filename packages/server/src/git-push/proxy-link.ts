/**
 * The board server's end of the git relay: jobs waiting for the Mac, and
 * whether the Mac is there at all.
 *
 * The Mac dials out. Its relay (`git-relay/`) holds one long poll open per
 * board (`routes/git-proxy-link.ts`), and a job is the answer to that poll.
 * A board is ONLINE while a poll is waiting, or one ended less than `goneMs`
 * ago. Off line, a request fails at once and nothing is queued, so a lead is
 * never left holding a request nobody will answer.
 *
 * Every poll names the jobs the relay is working on. A job that was handed
 * over and is not named was lost with the answer that carried it, so it is
 * offered again. The relay remembers the pushes it finished by job id, so a
 * job offered twice is sent to GitHub once.
 *
 * When the polls stop, every job on that board fails with `ProxyGone`: the
 * Mac may or may not have finished it, and the caller says so.
 */
import { tracked } from '../held-sizes.ts';
import type { FetchUpToDate, ProxyJob, PushVerdict, Refusal } from './proxy-jobs.ts';

/** The Mac is not connected, or went away before it answered. */
export class ProxyGone extends Error {}

/** A fetch that found something: the bundle's path on this machine. */
export interface FetchedBundle {
  ok: true;
  upToDate: false;
  path: string;
  sha: string;
  branch: string;
}

export type ProxyAnswer = PushVerdict | FetchUpToDate | FetchedBundle | Refusal;

export interface ProxyLinkTimings {
  /** How long one poll is held open with nothing to say. */
  holdMs: number;
  /** How long after the last poll the Mac counts as gone. */
  goneMs: number;
  /** The longest any one job may take. */
  jobMs: number;
}

export const PROXY_LINK_TIMINGS: ProxyLinkTimings = {
  holdMs: 25_000,
  goneMs: 15_000,
  jobMs: 600_000,
};

/** Jobs one board may have with the Mac at once. */
export const MAX_JOBS_PER_BOARD = 20;

interface Entry {
  job: ProxyJob;
  taken: boolean;
  /** The lead's bundle, for a push. */
  bundle?: string;
  settle: (answer: ProxyAnswer) => void;
  fail: (err: Error) => void;
  deadline: ReturnType<typeof setTimeout>;
}

interface Board {
  jobs: Map<string, Entry>;
  /** The poll waiting now; called with a job, or null to end it empty. */
  waiter: ((job: ProxyJob | null) => void) | null;
  goneTimer: ReturnType<typeof setTimeout> | null;
}

export class ProxyLink {
  private readonly boards = tracked('git-push/proxy-link.boards', new Map<string, Board>());
  private readonly connected: ((boardId: string) => void)[] = [];
  private stopped = false;

  constructor(private readonly t: ProxyLinkTimings = PROXY_LINK_TIMINGS) {}

  /** Call `fn` each time a board's relay comes back after being gone. */
  onConnect(fn: (boardId: string) => void): void {
    this.connected.push(fn);
  }

  online(boardId: string): boolean {
    const b = this.boards.get(boardId);
    return !!b && (b.waiter !== null || b.goneTimer !== null);
  }

  /** Ask the Mac to do `job`. Rejects with `ProxyGone` when it is not there. */
  request(boardId: string, job: ProxyJob, bundle?: string): Promise<ProxyAnswer> {
    const b = this.boards.get(boardId);
    if (this.stopped || !b || !this.online(boardId)) {
      return Promise.reject(new ProxyGone('not connected'));
    }
    // What a person approved is never crowded out by the lead's own requests.
    const approved = job.kind === 'push' && job.approvedSha !== undefined;
    if ((b.jobs.size >= MAX_JOBS_PER_BOARD && !approved) || b.jobs.has(job.id)) {
      return Promise.resolve({
        ok: false,
        status: 429,
        error: 'proxy-busy',
        message: 'the GitHub proxy already has as many requests from this board as it takes',
      });
    }
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(entry.deadline);
        b.jobs.delete(job.id);
      };
      const entry: Entry = {
        job,
        taken: false,
        ...(bundle ? { bundle } : {}),
        settle: (answer) => {
          end();
          resolve(answer);
        },
        fail: (err) => {
          end();
          reject(err);
        },
        deadline: setTimeout(() => entry.fail(new ProxyGone('took too long')), this.t.jobMs),
      };
      b.jobs.set(job.id, entry);
      this.offer(b);
    });
  }

  /**
   * One poll from the relay: the next job, or null after `holdMs` with none.
   * A second poll ends the first, whose connection is the older one.
   */
  next(
    boardId: string,
    working: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<ProxyJob | null> {
    let b = this.boards.get(boardId);
    if (!b) {
      b = { jobs: new Map(), waiter: null, goneTimer: null };
      this.boards.set(boardId, b);
    }
    const board = b;
    const back = !this.online(boardId);
    board.waiter?.(null);
    if (board.goneTimer) clearTimeout(board.goneTimer);
    board.goneTimer = null;
    for (const e of board.jobs.values()) if (e.taken && !working.has(e.job.id)) e.taken = false;
    return new Promise((resolve) => {
      const end = (job: ProxyJob | null) => {
        if (board.waiter !== end) return;
        board.waiter = null;
        clearTimeout(hold);
        signal.removeEventListener('abort', hangUp);
        board.goneTimer = setTimeout(() => this.gone(board), this.t.goneMs);
        resolve(job);
      };
      const hangUp = () => end(null);
      const hold = setTimeout(hangUp, this.t.holdMs);
      board.waiter = end;
      signal.addEventListener('abort', hangUp, { once: true });
      if (signal.aborted || this.stopped) return hangUp();
      this.offer(board);
      if (back) for (const fn of this.connected) fn(boardId);
    });
  }

  /** The bundle a push job carries, for the relay to read; null for no such job. */
  bundleOf(boardId: string, jobId: string): string | null {
    return this.boards.get(boardId)?.jobs.get(jobId)?.bundle ?? null;
  }

  /** The job the relay is answering, or null when nobody waits for it. */
  jobOf(boardId: string, jobId: string): ProxyJob | null {
    return this.boards.get(boardId)?.jobs.get(jobId)?.job ?? null;
  }

  /** Hand the answer to whoever asked; false when nobody waits for it any more. */
  settle(boardId: string, jobId: string, answer: ProxyAnswer): boolean {
    const entry = this.boards.get(boardId)?.jobs.get(jobId);
    entry?.settle(answer);
    return entry !== undefined;
  }

  stop(): void {
    this.stopped = true;
    for (const b of this.boards.values()) {
      b.waiter?.(null);
      if (b.goneTimer) clearTimeout(b.goneTimer);
      this.gone(b);
    }
  }

  private gone(b: Board): void {
    b.goneTimer = null;
    for (const e of [...b.jobs.values()]) e.fail(new ProxyGone('stopped answering'));
  }

  /** Give the waiting poll the oldest job nobody has, if both exist. */
  private offer(b: Board): void {
    if (!b.waiter) return;
    for (const e of b.jobs.values()) {
      if (e.taken) continue;
      e.taken = true;
      b.waiter(e.job);
      return;
    }
  }
}
