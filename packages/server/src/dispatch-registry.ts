/**
 * Which builder worktrees are currently working which tasks.
 *
 * The stall loop's clock reads board activity — transitions, edits, comments.
 * A dispatched builder works in a private git worktree the board cannot see,
 * so a task with a busy builder shows the exact silence the loop wakes the
 * lead over: measured 2026-08-28, 8 of 9 stall wakes were this false
 * positive. This registry is the missing witness. The lead registers a
 * dispatch {taskId, worktreePath} when it spawns a builder and closes it on
 * terminal (done or died); in between, a recursive fs.watch on the worktree
 * turns file churn into a lastActivityAt the stall pass can read.
 *
 * Shape decisions, each with its reason:
 *
 * - **One JSON file, `dispatches.json`, in the data dir**, rewritten whole on
 *   change via write-temp-then-rename — the agent-watches.ts pattern, for the
 *   same reasons (a handful of entries; a crash mid-write leaves the previous
 *   file). What persists is the SET of open dispatches, not the activity
 *   clock: activity arrives many times a second while a build runs, and a
 *   registry that flushed per keystroke would be its own load. After a
 *   restart a revived dispatch reads as no-signal until its next event —
 *   honest, and self-correcting within one write.
 * - **Activity is an event, never a poll.** The watcher records a timestamp
 *   when the OS says something changed; nothing walks the tree on a timer.
 *   doc-store.ts avoids fs.watch for BOUND FILES because a file watch pins the
 *   inode an editor's rename-save replaces; a directory watch has no single
 *   inode to go stale on, and this consumer needs none of the file watch's
 *   precision — any event at all is the answer.
 * - **A watcher that fails degrades to no-signal, never crashes.** Arm
 *   failure and runtime error both land in `watching: false` with the
 *   dispatch kept open: the row simply stalls by the ordinary clock, which is
 *   the pre-feature behavior. This is the bound-docs posture (a broken
 *   watcher must not take the doc down) applied here — and it is also the
 *   Linux story, where Bun's recursive directory watch has measurably
 *   dropped events.
 * - **A worktree that no longer exists closes its dispatch on read** — the
 *   builder is gone and `git worktree remove` was its terminal statement.
 *   Prune-on-read rather than a sweeper, matching agent-watches: the readers
 *   (the stall pass, the REST list) are exactly the moments staleness would
 *   mislead. Dispatch records are coordination state, not user content, so
 *   hard-deleting a closed one is not a soft-delete concern.
 * - **A dispatch may name no worktree.** A lead on another machine has none
 *   this server can read. Such an entry is never looked up on disk, watched
 *   or asked of git; only its task being over, or `close`, ends it. Its one
 *   activity is its registration, so the stall check starts the builder's
 *   clock there and still names a builder that then says nothing.
 * - **A task the board is done with closes its dispatch the same way.** The
 *   registry does not know what a task is; the server hands it `isTaskOver`
 *   (done or archived) and every read — `list`, `activityFor`, and the
 *   boot-time `prune` — treats such a task exactly like a vanished
 *   worktree. Closed IN THE REGISTRY and persisted, never filtered by a
 *   caller: the cap view, the dispatch refusal, the stall gate's watching
 *   set and `/api/dispatches` all read this one set, and a filter in one of
 *   them would let the others keep counting a slot nobody holds. Measured
 *   2026-08-31 right after a deploy: the board read `inUse 12 / free 0`, every
 *   holder a task already `done` whose builder finished on a bundle that
 *   never sent `close_dispatch` — and the first real spawn would have been
 *   refused. Leaving the worktree directory behind (a done builder's checkout
 *   often lingers on disk) is exactly why the path check alone was not enough.
 * - **A corrupt file is renamed aside, never overwritten** — losing the set
 *   is recoverable (the lead re-registers on its next dispatch); destroying
 *   the evidence of what went wrong is not.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveCommit } from './git-diff.ts';
import { heldDrives } from './held-drives.ts';
import { tracked } from './held-sizes.ts';

const FILENAME = 'dispatches.json';
const FORMAT_VERSION = 1;

/** Same alphabet the durable watch keys allow — covers every opaque row id. */
const TASK_ID_RE = /^[a-zA-Z0-9_.:~\-]{1,104}$/;

export function isValidDispatchTaskId(id: unknown): id is string {
  return typeof id === 'string' && !id.startsWith('.') && TASK_ID_RE.test(id);
}

/**
 * The seam tests drive by hand. The default wraps `fs.watch(path,
 * {recursive: true})`; `onError` means the watcher is dead and the dispatch
 * should read as unwatched from now on.
 */
export type WatchFactory = (
  path: string,
  onEvent: () => void,
  onError: (err: unknown) => void,
) => { close: () => void };

const fsWatchFactory: WatchFactory = (path, onEvent, onError) => {
  heldDrives.refuse(path);
  const watcher = watch(path, { recursive: true }, onEvent);
  watcher.on('error', onError);
  // A registry full of worktree watchers must not keep the process alive.
  watcher.unref?.();
  return { close: () => watcher.close() };
};

export interface DispatchRecord {
  taskId: string;
  /** Absent for a builder on another machine. */
  worktreePath?: string;
  /** When the lead registered this dispatch (ms epoch). Survives restarts. */
  registeredAt: number;
  /** Newest watcher event (ms epoch). In-memory only — absent means no
   *  signal, including the stretch between a restart and the next event. */
  lastActivityAt?: number;
  /** False when the watcher failed to arm or died: activity cannot be seen,
   *  so the row falls back to the ordinary stall clock. Also false with no
   *  `worktreePath`, which `hasOpenBuilder` tells apart. */
  watching: boolean;
  /** Display name of the agent driving this dispatch, if the caller named
   *  one. Purely descriptive — nothing here keys off it — and it exists so a
   *  parallelism-cap refusal can name who holds the slot instead of just the
   *  task id. Absent for callers on an older bundle that never sent it. */
  agentName?: string;
  /**
   * The commit the worktree was sitting on when this dispatch was
   * registered — the line between whatever was already on that branch and
   * what THIS dispatch's builder writes.
   *
   * It exists because a worktree outlives a dispatch. Reuse one for a second
   * task and the branch still carries the first task's commits, so a reader
   * asking "what has this builder changed" off the default branch alone is
   * handed the previous occupant's work as well. The UI gate is that reader,
   * and a stylesheet edit inherited from a finished task is exactly the
   * false positive it exists to stop.
   *
   * Absent when the path is not a git repo, when git could not be asked, and
   * on a record persisted before this field existed. A reader must degrade
   * to the default-branch merge base, never refuse to read.
   */
  baseCommit?: string;
}

export type RegisterResult =
  | { ok: true; dispatch: DispatchRecord }
  | { ok: false; error: 'bad-task-id' | 'path-not-absolute' | 'no-such-path' };

interface Entry {
  worktreePath?: string;
  registeredAt: number;
  lastActivityAt?: number;
  watcher: { close: () => void } | null;
  agentName?: string;
  baseCommit?: string;
}

interface FileShape {
  version: number;
  dispatches: Record<
    string,
    { worktreePath?: string; registeredAt: number; agentName?: string; baseCommit?: string }
  >;
}

/** Whether the row's silence is read on the builder's clock: its worktree is
 *  being watched, or its builder is on another machine and has none here. A
 *  watcher that failed is neither. */
export function hasOpenBuilder(d: DispatchRecord): boolean {
  return d.watching || d.worktreePath === undefined;
}

export interface DispatchRegistryOptions {
  dataDir: string;
  now?: () => number;
  watchFactory?: WatchFactory;
  /**
   * Does the board consider this task's work over — `done`, or archived?
   * A dispatch on such a task is closed on read exactly as one whose
   * worktree vanished. Absent (unit tests, a registry with no board), no
   * task is ever over and only the path check applies.
   */
  isTaskOver?: (taskId: string) => boolean;
  /**
   * The commit a worktree is sitting on, asked once at registration. The
   * default asks git; a unit test passes its own so the registry needs no
   * repo on disk. Returning null is fine and means "no baseline recorded".
   */
  headCommitOf?: (worktreePath: string) => string | null;
}

export class DispatchRegistry {
  private readonly path: string;
  private readonly now: () => number;
  private readonly watchFactory: WatchFactory;
  private readonly isTaskOver: (taskId: string) => boolean;
  private readonly headCommitOf: (worktreePath: string) => string | null;
  private readonly entries = tracked('dispatch-registry.entries', new Map<string, Entry>());
  /** Set when the file on disk was unreadable and moved aside. */
  readonly loadError: string | null = null;
  /** Task ids whose persisted dispatch was already stale at boot — a finished
   *  task or a vanished worktree — and was closed before anything read it. */
  readonly prunedAtBoot: readonly string[] = [];

  constructor(opts: DispatchRegistryOptions) {
    this.path = join(opts.dataDir, FILENAME);
    this.now = opts.now ?? Date.now;
    this.watchFactory = opts.watchFactory ?? fsWatchFactory;
    this.isTaskOver = opts.isTaskOver ?? (() => false);
    this.headCommitOf = opts.headCommitOf ?? ((path) => resolveCommit(path, 'HEAD'));
    if (!existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<FileShape>;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.dispatches !== 'object') {
        throw new Error('missing "dispatches" object');
      }
      for (const [taskId, rec] of Object.entries(parsed.dispatches ?? {})) {
        if (!isValidDispatchTaskId(taskId)) continue;
        if (!rec) continue;
        // No path is a builder on another machine; a path of another type, or
        // a record with neither field, is not one this wrote.
        const { worktreePath } = rec;
        const remote = worktreePath === undefined && typeof rec.registeredAt === 'number';
        if (typeof worktreePath !== 'string' && !remote) continue;
        const entry: Entry = {
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          registeredAt: typeof rec.registeredAt === 'number' ? rec.registeredAt : this.now(),
          watcher: null,
          ...(typeof rec.agentName === 'string' && rec.agentName.length > 0
            ? { agentName: rec.agentName }
            : {}),
          ...(typeof rec.baseCommit === 'string' && rec.baseCommit.length > 0
            ? { baseCommit: rec.baseCommit }
            : {}),
        };
        this.entries.set(taskId, entry);
        // A stale record is pruned below before anything reads it; arming
        // would throw ENOENT into the degraded branch for nothing.
        if (!this.stale(taskId, entry)) this.arm(entry);
      }
      // Boot is a read like any other: a record that was stale when the
      // server went down (or became stale while it was down — a task closed
      // by the board on a restart's other side) must not hold a slot.
      this.prunedAtBoot = this.prune();
    } catch (err) {
      const aside = `${this.path}.corrupt-${this.now()}`;
      try {
        renameSync(this.path, aside);
      } catch {
        // If even the rename fails the next save overwrites; loadError
        // still says what happened.
      }
      this.loadError = `${err instanceof Error ? err.message : String(err)} (moved to ${aside})`;
    }
  }

  /** `worktreePath` undefined: the builder is on another machine, and nothing
   *  here reads a folder for it. */
  register(taskId: string, worktreePath: string | undefined, agentName?: string): RegisterResult {
    if (!isValidDispatchTaskId(taskId)) return { ok: false, error: 'bad-task-id' };
    if (worktreePath !== undefined) {
      if (!worktreePath.startsWith('/')) return { ok: false, error: 'path-not-absolute' };
      if (!existsSync(worktreePath)) return { ok: false, error: 'no-such-path' };
    }
    // Re-registering replaces: the newest dispatch is the live one, and the
    // old worktree's activity must not vouch for the new worktree's silence.
    this.closeEntry(taskId);
    // Asked BEFORE the builder has written anything, which is the only
    // moment the answer is this dispatch's own starting line.
    const baseCommit = worktreePath === undefined ? null : this.headCommitOf(worktreePath);
    const entry: Entry = {
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      registeredAt: this.now(),
      watcher: null,
      ...(agentName ? { agentName } : {}),
      ...(baseCommit ? { baseCommit } : {}),
    };
    this.entries.set(taskId, entry);
    this.arm(entry);
    this.save();
    return { ok: true, dispatch: this.record(taskId, entry) };
  }

  close(taskId: string): { closed: boolean } {
    const closed = this.closeEntry(taskId);
    if (closed) this.save();
    return { closed };
  }

  /**
   * The stall pass's read: newest watcher event for this task's open
   * dispatch, or undefined when there is nothing trustworthy to say — no
   * dispatch, no event yet, a dead watcher, or a worktree that has vanished
   * (which also closes the dispatch, as its terminal statement). A dispatch
   * with no worktree answers when it was registered, all that is seen of it.
   */
  activityFor(taskId: string): number | undefined {
    const entry = this.entries.get(taskId);
    if (!entry) return undefined;
    if (this.stale(taskId, entry)) {
      this.closeEntry(taskId);
      this.save();
      return undefined;
    }
    return entry.worktreePath === undefined ? entry.registeredAt : entry.lastActivityAt;
  }

  /** Every open dispatch, stale ones (dead worktree, task done or archived) pruned
   *  by the read. */
  list(): DispatchRecord[] {
    this.prune();
    return [...this.entries.entries()]
      .map(([taskId, entry]) => this.record(taskId, entry))
      .sort((a, b) => a.registeredAt - b.registeredAt || a.taskId.localeCompare(b.taskId));
  }

  /** Close every watcher without touching the persisted set — shutdown. */
  stop(): void {
    for (const entry of this.entries.values()) {
      try {
        entry.watcher?.close();
      } catch {}
      entry.watcher = null;
    }
  }

  /**
   * Close every stale dispatch and persist if any went. Returns the task
   * ids closed. Every reader runs this first, so no caller ever sees — or
   * counts — a slot the board has already released.
   */
  prune(): string[] {
    const closed: string[] = [];
    for (const [taskId, entry] of this.entries) {
      if (!this.stale(taskId, entry)) continue;
      this.closeEntry(taskId);
      closed.push(taskId);
    }
    if (closed.length > 0) this.save();
    return closed;
  }

  /** The one definition of "this dispatch is over": the worktree is gone,
   *  or the board is done with the task. */
  private stale(taskId: string, entry: Entry): boolean {
    const gone = entry.worktreePath !== undefined && !existsSync(entry.worktreePath);
    return gone || this.isTaskOver(taskId);
  }

  private arm(entry: Entry): void {
    const { worktreePath } = entry;
    if (worktreePath === undefined) return;
    try {
      entry.watcher = this.watchFactory(
        worktreePath,
        () => {
          entry.lastActivityAt = this.now();
        },
        (err) => {
          // Dead watcher: from here the dispatch reads as no-signal, which
          // the stall pass treats exactly as it did before this feature.
          console.error(`[dispatch] watcher failed for ${worktreePath}:`, err);
          try {
            entry.watcher?.close();
          } catch {}
          entry.watcher = null;
          entry.lastActivityAt = undefined;
        },
      );
    } catch (err) {
      console.error(`[dispatch] could not watch ${worktreePath}:`, err);
      entry.watcher = null;
    }
  }

  private closeEntry(taskId: string): boolean {
    const entry = this.entries.get(taskId);
    if (!entry) return false;
    try {
      entry.watcher?.close();
    } catch {}
    this.entries.delete(taskId);
    return true;
  }

  private record(taskId: string, entry: Entry): DispatchRecord {
    return {
      taskId,
      ...(entry.worktreePath !== undefined ? { worktreePath: entry.worktreePath } : {}),
      registeredAt: entry.registeredAt,
      ...(entry.lastActivityAt !== undefined ? { lastActivityAt: entry.lastActivityAt } : {}),
      watching: entry.watcher !== null,
      ...(entry.agentName !== undefined ? { agentName: entry.agentName } : {}),
      ...(entry.baseCommit !== undefined ? { baseCommit: entry.baseCommit } : {}),
    };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const dispatches: FileShape['dispatches'] = {};
    for (const [taskId, entry] of this.entries) {
      dispatches[taskId] = {
        ...(entry.worktreePath !== undefined ? { worktreePath: entry.worktreePath } : {}),
        registeredAt: entry.registeredAt,
        ...(entry.agentName !== undefined ? { agentName: entry.agentName } : {}),
        ...(entry.baseCommit !== undefined ? { baseCommit: entry.baseCommit } : {}),
      };
    }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: FORMAT_VERSION, dispatches }, null, 2)}\n`);
    renameSync(tmp, this.path);
  }
}
