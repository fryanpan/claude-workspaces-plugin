/**
 * Which of a file's readings to believe.
 *
 * A page that says something new on every request (a token, a random order)
 * has a new stamp on every reading, and telling its readers would reload them
 * for ever. So a stamp is believed only once it has been read again unchanged:
 *
 *   - the first one after `FIRST_READS` equal readings spanning `holdMs`,
 *     which a page that changes every second never gives;
 *   - each later one after one more equal reading, which the watch takes at
 *     once, so an edit costs one extra request and no waiting.
 *
 * Three pairs of back-to-back readings that differ inside a minute make the
 * file `restless`: it is not read again while its readers stay.
 */

export const FIRST_READS = 3;
const STRIKES = 3;
const STRIKE_WINDOW_MS = 60_000;

export class SteadyStamp {
  /** The version believed in, or null before the first. */
  value: string | null = null;
  restless = false;
  /** The newest reading, believed or not. */
  last: string | null = null;
  private reads = 0;
  private since = 0;
  private strikes: number[] = [];

  constructor(private readonly holdMs: number) {}

  /** The newest reading is the one believed in. */
  get settled(): boolean {
    return this.value !== null && this.value === this.last;
  }

  /** Take one reading. True asks for a second one now, for `confirm`. */
  take(stamp: string, now: number): boolean {
    if (this.restless) return false;
    if (this.last !== null && stamp !== this.last) return true;
    if (this.last === null) this.start(stamp, now);
    else this.reads += 1;
    this.believe(now);
    return false;
  }

  /** The second of two back-to-back readings, or null when it failed. */
  confirm(first: string, second: string | null, now: number): void {
    if (second === null) return;
    this.start(second, now);
    if (first === second) {
      this.reads = 2;
      this.believe(now);
      return;
    }
    this.strikes = [...this.strikes.filter((t) => now - t < STRIKE_WINDOW_MS), now];
    if (this.strikes.length >= STRIKES) this.restless = true;
  }

  private start(stamp: string, now: number): void {
    this.last = stamp;
    this.reads = 1;
    this.since = now;
  }

  private believe(now: number): void {
    const enough =
      this.value !== null
        ? this.reads >= 2
        : this.reads >= FIRST_READS && now - this.since >= this.holdMs;
    if (enough) this.value = this.last;
  }
}
