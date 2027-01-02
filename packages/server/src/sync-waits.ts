/**
 * What the one JavaScript thread waited on, by name.
 *
 * A synchronous child process or file call holds the event loop while using
 * almost no CPU, so a block it causes looks the same as the OS descheduling
 * the process. Each such call site runs through {@link SyncWaits.time}, and
 * `LoopLagMonitor` prints what ran during a block and for how long.
 *
 * Labels are a closed type, not strings: an argument, a path or a keychain
 * entry cannot reach the log because it does not typecheck as a label.
 */

/** The git subcommands the server runs synchronously. */
const GIT_VERBS = [
  'cat-file',
  'describe',
  'diff',
  'fetch',
  'hash-object',
  'log',
  'ls-files',
  'merge',
  'merge-base',
  'remote',
  'rev-list',
  'rev-parse',
  'show',
  'status',
] as const;

type GitCommand = 'git' | `git ${(typeof GIT_VERBS)[number]}`;

/** Who asked git, so one subcommand with several callers says which. */
type GitCaller =
  | 'activity'
  | 'deploy'
  | 'deploy source'
  | 'diff review'
  | 'doc copies'
  | 'doc renames'
  | 'folder scan'
  | 'provenance';

export type WaitLabel =
  | `${GitCommand} (${GitCaller})`
  | 'bun install (deploy)'
  | 'launchctl (deploy relays)'
  | 'security (google sign-in)'
  | 'security (keychain)'
  | 'security (send keys)'
  | 'tailscale status'
  | 'network names'
  | 'bound file check'
  | 'bound file read'
  | 'bound file write'
  | 'doc state backup'
  | 'doc state check'
  | 'doc state list'
  | 'doc state move'
  | 'doc state read'
  | 'doc state remove'
  | 'doc state write'
  | 'events log append'
  | 'task sidecar write';

/** A git call's label: its subcommand when it is one listed above, else `git`. */
export function gitWait(args: readonly string[], caller: GitCaller): WaitLabel {
  const verb = GIT_VERBS.find((v) => v === args.find((a) => !a.startsWith('-')));
  return verb ? `git ${verb} (${caller})` : `git (${caller})`;
}

export interface WaitTotal {
  label: WaitLabel;
  ms: number;
  count: number;
}

export class SyncWaits {
  private totals = new Map<WaitLabel, WaitTotal>();
  private timing = false;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /**
   * Run `fn`, which must be synchronous, and add its time to `label`. A call
   * made inside another timed call belongs to the outer one, so the totals
   * never count a millisecond twice.
   */
  time<T>(label: WaitLabel, fn: () => T): T {
    if (this.timing) return fn();
    this.timing = true;
    const start = this.now();
    try {
      return fn();
    } finally {
      const ms = this.now() - start;
      this.timing = false;
      const total = this.totals.get(label);
      if (total) {
        total.ms += ms;
        total.count++;
      } else {
        this.totals.set(label, { label, ms, count: 1 });
      }
    }
  }

  /** Every label timed since the previous call, longest first. */
  drain(): WaitTotal[] {
    if (this.totals.size === 0) return [];
    const out = [...this.totals.values()].sort((a, b) => b.ms - a.ms);
    this.totals = new Map();
    return out;
  }
}

/** The process's one recorder. */
export const syncWaits = new SyncWaits();

/** How many labels a report names. */
const NAMED_WAITS = 3;

function duration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/**
 * The block line's clause about recorded waits. A label under 1ms is left
 * out: the calls are on hot paths, so one is nearly always there, and naming
 * it would read as an accusation. When the recorded time is under half the
 * block, the clause says how much no recorded call explains.
 */
export function waitsClause(totals: readonly WaitTotal[], blockedMs: number): string {
  const long = totals.filter((t) => t.ms >= 1).sort((a, b) => b.ms - a.ms);
  if (long.length === 0) return 'no recorded child process or file call ran for 1ms or more';
  const named = long
    .slice(0, NAMED_WAITS)
    .map((t) => `${t.label} ${duration(t.ms)}${t.count > 1 ? ` in ${t.count} calls` : ''}`)
    .join(', ');
  const rest = long.length - NAMED_WAITS;
  const more = rest > 0 ? `, +${rest} more` : '';
  const unexplained = blockedMs - long.reduce((sum, t) => sum + t.ms, 0);
  const gap =
    unexplained > blockedMs / 2 ? `, leaving ${duration(unexplained)} in no recorded call` : '';
  return `waited on: ${named}${more}${gap}`;
}
