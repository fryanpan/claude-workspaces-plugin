/**
 * When a project's mounts are walked again, and what a read answers between
 * walks.
 *
 * A walk is up to 20,000 stats per mount. On 10 Nov the first Library read
 * after a restart walked every mount of prod's largest board in one turn and
 * held the event loop ~24s, longer than the health check waits. So there are
 * two ways in:
 *
 *   - `walkSync` walks in the caller's turn, rate-limited by the TTL — for the
 *     paths that have just changed the answer themselves (a fresh mount, a
 *     serve that found its file missing) and the agent-facing listing.
 *   - `ready` is for a page read. A project walked before answers its last
 *     scan at once, and a stale one starts ONE sliced walk behind it; only a
 *     project never walked since the server started waits, and its walk
 *     yields the loop between slices.
 */
import { DriveHeldError } from './held-drives.ts';
import { heldSizes, sumOf, tracked } from './held-sizes.ts';
import type { ScanResult } from './mount-reconcile.ts';

/** How long a walk's verdict is trusted before the walk runs again. */
export const RECONCILE_TTL_MS = 5_000;

export class MountScanCache {
  private readonly walkedAt = new Map<string, number>();
  /** What the last walk of each project actually saw, and whether it was
   *  capped. Read inside the TTL, so a rate-limited answer is the same
   *  answer rather than the whole history. */
  private readonly last = new Map<string, ScanResult>();
  /** The sliced walk in progress per project: one at a time. */
  private readonly walking = tracked(
    'mount-scan-cache.walking',
    new Map<string, Promise<ScanResult>>(),
  );

  /** Bumped by `forget` and by every walk in a turn, so a sliced walk that
   *  began before a mount changed, or before a newer walk, stops writing the
   *  registry and does not land its answer. One per project: a mount on one
   *  project says nothing about another's walk. */
  private readonly epochs = tracked('mount-scan-cache.epochs', new Map<string, number>());

  constructor(private readonly now: () => number = Date.now) {
    heldSizes.register('mount-scan-cache.present', this.last, (m) =>
      sumOf(m.values(), (s) => s.present.size),
    );
  }

  /** Drop what is known of a project: its mounts just changed. */
  forget(repoKey: string): void {
    this.bump(repoKey);
    this.walkedAt.delete(repoKey);
    this.last.delete(repoKey);
    this.walking.delete(repoKey);
  }

  /** The last scan, when it is still inside the TTL. */
  fresh(repoKey: string): ScanResult | undefined {
    const at = this.walkedAt.get(repoKey);
    if (at === undefined || this.now() - at >= RECONCILE_TTL_MS) return undefined;
    return this.last.get(repoKey);
  }

  /** Walk in this turn and keep the answer. While the project's drive is held
   *  that is the last walk's, and with none the caller is refused: a list with
   *  files left out would read as files deleted. `force` is refused always:
   *  that caller has just seen the last walk to be out of date. */
  walkSync(repoKey: string, walk: () => ScanResult, force = false): ScanResult {
    const at = this.now();
    try {
      const scan = walk();
      // Not before: a refused walk must not stop a sliced one from landing.
      this.bump(repoKey);
      this.walkedAt.set(repoKey, at);
      this.last.set(repoKey, scan);
      return scan;
    } catch (err) {
      const last = this.last.get(repoKey);
      if (force || !last || !(err instanceof DriveHeldError)) throw err;
      // Not walked again for each read: mounts on other drives are walked too.
      this.walkedAt.set(repoKey, at);
      return last;
    }
  }

  /** The scan a page read answers with, walking behind it when stale. */
  async ready(
    repoKey: string,
    /** `current` turns false once the walk is superseded; the walk checks it
     *  before each registry write and stops. */
    walk: (current: () => boolean) => Promise<ScanResult>,
  ): Promise<ScanResult> {
    const hit = this.fresh(repoKey);
    if (hit) return hit;
    let running = this.walking.get(repoKey);
    if (!running) {
      this.walkedAt.set(repoKey, this.now());
      const epoch = this.epochOf(repoKey);
      const current = () => epoch === this.epochOf(repoKey);
      const mine: Promise<ScanResult> = walk(current)
        .then((scan) => {
          if (!current()) return this.last.get(repoKey) ?? scan;
          this.last.set(repoKey, scan);
          return scan;
        })
        .finally(() => {
          if (this.walking.get(repoKey) === mine) this.walking.delete(repoKey);
        });
      running = mine;
      this.walking.set(repoKey, running);
    }
    const stale = this.last.get(repoKey);
    if (!stale) return running;
    running.catch((err) => console.error(`[mount-scan-cache] ${repoKey} rewalk failed: ${err}`));
    return stale;
  }

  private epochOf(repoKey: string): number {
    return this.epochs.get(repoKey) ?? 0;
  }

  private bump(repoKey: string): void {
    this.epochs.set(repoKey, this.epochOf(repoKey) + 1);
  }
}
