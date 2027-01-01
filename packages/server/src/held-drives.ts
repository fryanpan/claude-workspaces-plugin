/**
 * Whether the drive a path is on is answering at all.
 *
 * While macOS shows any program's "may read the external drive" prompt, an
 * `open` on that drive does not return until somebody answers it. Twice in
 * December the server's only JavaScript thread made such an open and no board
 * answered for minutes. `slow-fs.ts` guards one file at a time, and learns
 * that a file is bad by waiting for it. Here the whole drive stops at once,
 * so one waiting call is enough to know about every path on it.
 *
 * Each drive in use, other than the one the data dir is on, is asked once a
 * second by opening one of its folders on the thread pool. A drive that has
 * not answered in `HOLD_AFTER_MS` is HELD until that same open returns. There
 * is never a second open waiting on a drive, so a hold costs this module one
 * pool thread however long it lasts.
 *
 * A busy machine makes an open late too. So before a late drive is called
 * held, the data dir's folder is opened, behind it in the same pool. If that
 * one is late as well the machine is slow, and the drive is given until just
 * after it returns, or `SLOW_MS` at most: a pool full of waiting opens looks
 * the same, and only the verdict keeps the main thread from joining them.
 *
 * Three ways to use it:
 *
 * - `held(path)` before a synchronous call that opens something. True means
 *   answer as for a file that cannot be read.
 * - `refuse(path)` where "cannot be read" would be taken for a fact about the
 *   file, such as which project it belongs to. It throws `DriveHeldError`,
 *   which a route answers with 503.
 * - `settled()` at the door of every request (`routes/hono-app.ts`). It asks a drive
 *   that has not answered in the last `FRESH_MS`, and waits for the verdict,
 *   so the calls behind the door act on a recent answer.
 *
 * What is left: a hold that starts in the moment between the last answer and
 * a synchronous open still stops the thread. So the calls that run most often
 * do not open on the main thread at all.
 *
 * A machine with one drive has nothing to ask: no timer is started and every
 * answer is "not held".
 */
import { constants, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { tracked } from './held-sizes.ts';
import { realpathSync } from './real-path.ts';

/** How long a drive may take to open one folder before it counts as held. */
export const HOLD_AFTER_MS = 1_000;
/** How much longer a drive has while the data dir's own disk is late too. */
export const SLOW_MS = 500;
/** How long after that disk answers a late drive is called held. */
const AFTER_HOME_MS = 100;
/** How often a drive in use is asked. */
const ASK_EVERY_MS = 1_000;
/** How old an answer a request may act on without asking again. */
export const FRESH_MS = 100;
/** How long the drive a path is on is remembered. */
const PLACE_TTL_MS = 60_000;
/** The most paths remembered; past it, all are forgotten and asked again. */
const PLACES_MAX = 10_000;

/** A synchronous call refused because the drive under it is held. Carries the
 *  code of a file whose bytes cannot be had just now (`isDataless`), and the
 *  answer a request gets when nothing closer to the file handles it. */
export class DriveHeldError extends Error {
  readonly code = 'EDEADLK';
  constructor() {
    super('the drive this file is on is not answering');
    this.name = 'DriveHeldError';
  }

  /** Read by Hono, and by `routes/hono-app.ts` for a route outside it. */
  getResponse(): Response {
    return Response.json(
      { error: 'drive-not-answering', message: this.message },
      { status: 503, headers: { 'retry-after': '5' } },
    );
  }
}

interface Drive {
  /** The folder that is opened to ask. */
  at: string;
  answeredAt: number;
  held: boolean;
  /** The open now waiting, if any: settles when it returns or the drive is
   *  judged held, whichever is first. */
  verdict: Promise<void> | null;
}

export interface HeldDrivesDeps {
  /** The device a path is on; throws when nothing is there. */
  device(path: string): number;
  /** Where a path really is, opening nothing. */
  real(path: string): string;
  /** Open and close a folder, off the main thread. */
  ask(path: string): Promise<void>;
  now(): number;
}

/** Only a folder, and without waiting: a pipe put in the folder's place must
 *  not read as a drive that has stopped. */
const ASK = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK;

export const realDeps: HeldDrivesDeps = {
  device: (path) => statSync(path).dev,
  real: realpathSync,
  ask: async (path) => {
    const fh = await open(path, ASK);
    await fh.close();
  },
  now: Date.now,
};

export class HeldDrives {
  private home: number | null = null;
  private homeAt = '';
  private homeAsk: Promise<void> | null = null;
  private readonly drives = tracked('held-drives.drives', new Map<number, Drive>());
  private readonly places = tracked(
    'held-drives.places',
    new Map<string, { drive: Drive | null; at: number }>(),
  );
  private beat: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: HeldDrivesDeps = realDeps) {}

  /** The drive the server's own data is on, which is never asked. Until this
   *  is called nothing is held: a script has no server to keep answering.
   *  The drives of `known` are asked from now on. Any other is asked from
   *  the first path on it, and that one call has no answer to go by. */
  useHome(dataDir: string, known: readonly string[] = []): void {
    this.reset();
    try {
      this.home = this.deps.device(dataDir);
      this.homeAt = dataDir;
    } catch {
      this.home = null;
    }
    for (const path of known) this.driveOf(path);
  }

  /** Whether an open of `path` would wait. Opens nothing. */
  held(path: string): boolean {
    return this.driveOf(path)?.held ?? false;
  }

  /** Throws `DriveHeldError` when `path` is on a held drive. */
  refuse(path: string): void {
    if (this.held(path)) throw new DriveHeldError();
  }

  /** A verdict on every drive in use no older than `FRESH_MS`, or null when
   *  there is nothing to wait for. Waits `HOLD_AFTER_MS + SLOW_MS` at most. */
  settled(): Promise<unknown> | null {
    const waits: Promise<void>[] = [];
    for (const drive of this.drives.values()) {
      if (drive.held || this.deps.now() - drive.answeredAt < FRESH_MS) continue;
      waits.push(this.ask(drive));
    }
    return waits.length === 0 ? null : Promise.all(waits);
  }

  /** Forget every drive. An open still waiting settles into nothing. */
  reset(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
    this.home = null;
    this.drives.clear();
    this.places.clear();
  }

  private driveOf(path: string): Drive | null {
    if (this.home === null) return null;
    const known = this.places.get(path);
    const now = this.deps.now();
    // While a drive is held its paths keep their place: a `stat` is not
    // held as far as is known, but there is no reason to rely on it.
    if (known && (known.drive?.held || now - known.at < PLACE_TTL_MS)) return known.drive;
    const drive = this.place(path);
    if (this.places.size >= PLACES_MAX) this.places.clear();
    this.places.set(path, { drive, at: now });
    return drive;
  }

  /** The drive of the nearest thing that exists at or above `path`. */
  private place(path: string): Drive | null {
    for (let at = path; ; at = dirname(at)) {
      let device: number;
      try {
        device = this.deps.device(at);
      } catch {
        if (dirname(at) === at) return null;
        continue;
      }
      if (device === this.home) return null;
      const known = this.drives.get(device);
      if (known) return known;
      const drive: Drive = {
        at: this.folderOn(device, at === path ? dirname(at) : at, at),
        answeredAt: Number.NEGATIVE_INFINITY,
        held: false,
        verdict: null,
      };
      this.drives.set(device, drive);
      this.ask(drive);
      this.startAsking();
      return drive;
    }
  }

  /** `folder` when it is on `device`. It is not for a link to another drive
   *  or for a drive's own top folder: then, one found from where `path`
   *  really is. */
  private folderOn(device: number, folder: string, path: string): string {
    try {
      if (this.deps.device(folder) === device) return folder;
      const real = this.deps.real(path);
      return this.deps.device(dirname(real)) === device ? dirname(real) : real;
    } catch {
      return path;
    }
  }

  /** Point `drive` at the nearest folder above its own that exists on it. */
  private moveUp(drive: Drive): boolean {
    for (let at = dirname(drive.at); ; at = dirname(at)) {
      try {
        if (at === drive.at || this.drives.get(this.deps.device(at)) !== drive) return false;
        drive.at = at;
        return true;
      } catch {
        if (dirname(at) === at) return false;
      }
    }
  }

  private startAsking(): void {
    if (this.beat) return;
    this.beat = setInterval(() => {
      for (const drive of this.drives.values()) this.ask(drive);
    }, ASK_EVERY_MS);
    this.beat.unref?.();
  }

  /** How long a late drive is still waited for. The data dir's folder is
   *  opened, and once that returns the drive has `AFTER_HOME_MS` more, since
   *  two opens begun together need not end together. `SLOW_MS` at most. */
  private async lastChance(): Promise<void> {
    this.homeAsk ??= this.deps
      .ask(this.homeAt)
      .catch(() => {})
      .finally(() => {
        this.homeAsk = null;
      });
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref?.();
      });
    await Promise.race([this.homeAsk.then(() => wait(AFTER_HOME_MS)), wait(SLOW_MS)]);
  }

  private ask(drive: Drive): Promise<void> {
    if (drive.verdict) return drive.verdict;
    drive.verdict = new Promise<void>((resolve) => {
      let answered = false;
      const late = async () => {
        if (answered) return;
        await this.lastChance();
        // Again a turn of the loop, for an answer waiting behind that timer.
        await new Promise((resolve) => setImmediate(resolve));
        if (answered) return;
        drive.held = true;
        console.error(
          '[held-drives] holding: a drive has stopped answering; its files are left alone until it does',
        );
        resolve();
      };
      // One more turn of the loop before the verdict: after the thread has
      // been busy for a second, an answer may be waiting behind this timer.
      const timer = setTimeout(() => setImmediate(late), HOLD_AFTER_MS);
      timer.unref?.();
      const back = (err?: unknown) => {
        // The folder is gone, which says nothing about the drive: ask one
        // that is still there.
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' && this.moveUp(drive)) {
          this.deps.ask(drive.at).then(() => back(), back);
          return;
        }
        answered = true;
        clearTimeout(timer);
        drive.answeredAt = this.deps.now();
        drive.verdict = null;
        if (drive.held) console.error('[held-drives] the drive answers again');
        drive.held = false;
        resolve();
      };
      // Any other error is an answer: the drive was there to refuse.
      this.deps.ask(drive.at).then(() => back(), back);
    });
    return drive.verdict;
  }
}

/** The one set of drives, shared by everything that opens a file. */
export const heldDrives = new HeldDrives();
