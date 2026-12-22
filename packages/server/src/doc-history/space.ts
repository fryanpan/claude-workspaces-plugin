/**
 * How much disk the doc history may take, and when it stops adding to it.
 *
 * `HistorySpace` wraps the history's store and counts what is appended, so
 * asking whether there is room is arithmetic and never touches the disk. The
 * folder is walked once, in the background, after the server starts; the
 * volume is read on a timer (`CHECK_MS`). Neither blocks a request.
 *
 * Recording stops when either is true:
 *
 *   - the history is over `HISTORY_SHARE` of the volume;
 *   - free space is under `FREE_SHARE` of the volume, or `FREE_MOST` when that
 *     is smaller, plus `BACKUP_COPIES` times the history.
 *
 * What the free space is for, on a project machine's 974 MB volume: a new
 * release beside the two kept ones takes about 206 MB until it becomes
 * current (`infra/project-machine/release-store.ts`), and a backup stages the
 * data folder twice, compressed and then encrypted (`snapshot.ts` there).
 * The history is in that folder, so its own two copies are counted apart.
 *
 * Nothing here deletes or shortens a file. Recording starts again by itself,
 * a little inside each limit (`RESUME`), so a volume that sits on the line
 * does not write a full copy of a doc at each crossing. A volume that cannot
 * be read stops nothing.
 */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { type HistoryStore, historyDir } from './log.ts';

export const HISTORY_SHARE = 0.15;
export const FREE_SHARE = 0.33;
export const FREE_MOST = 2 * 1024 ** 3;
export const BACKUP_COPIES = 2;
/** Room each limit must have to spare before recording starts again. */
const RESUME = 0.1;
const CHECK_MS = 60_000;

/** A volume's size and the bytes free on it. */
export interface Volume {
  total: number;
  free: number;
}

/** Why recording is stopped: the history's own size, or the volume's room. */
export type PausedFor = 'history-size' | 'free-space';

/** Which limit `history` bytes on this volume are past, or null. The limit
 *  recording is stopped by now, `was`, holds until it has `RESUME` to spare;
 *  the other one is judged as if recording were on. */
export function pastLimit(
  volume: Volume,
  history: number,
  was: PausedFor | null = null,
): PausedFor | null {
  const most = volume.total * HISTORY_SHARE;
  if (history > most * (was === 'history-size' ? 1 - RESUME : 1)) return 'history-size';
  const reserve = Math.min(volume.total * FREE_SHARE, FREE_MOST) + history * BACKUP_COPIES;
  return volume.free < reserve * (was === 'free-space' ? 1 + RESUME : 1) ? 'free-space' : null;
}

async function volumeOf(dir: string): Promise<Volume> {
  const s = await fs.statfs(dir);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

/** Bytes of history per doc id, one `stat` at a time. */
async function folderBytes(dir: string): Promise<Map<string, number>> {
  const sums = new Map<string, number>();
  const names = await fs.readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  for (const name of names) {
    // A file removed since the listing takes no room.
    const size = await fs.stat(join(dir, name)).then(
      (s) => s.size,
      () => 0,
    );
    const docId = name.replace(/\.yhist(\.\d+)?$/, '');
    sums.set(docId, (sums.get(docId) ?? 0) + size);
  }
  return sums;
}

const mb = (n: number) => `${Math.round(n / 1024 ** 2)} MB`;

export interface HistorySpaceOptions {
  dataDir: string;
  store: HistoryStore;
  /** Read the volume; tests hand in one of any shape. */
  readVolume?: (dir: string) => Promise<Volume>;
  /** Read the folder's bytes per doc; tests hand in one they can hold open. */
  readFolder?: (dir: string) => Promise<Map<string, number>>;
}

export class HistorySpace {
  /** The store to record through: it counts what it is given. */
  readonly store: HistoryStore;
  private readonly readVolume: (dir: string) => Promise<Volume>;
  private readonly readFolder: (dir: string) => Promise<Map<string, number>>;
  /** The last reading, or null when there is none to go by. */
  private volume: Volume | null = null;
  /** Bytes of history on disk; until the walk ends, those added since boot. */
  private bytes = 0;
  /** Bytes appended since the volume was read, which it has less free by. */
  private since = 0;
  /** Docs whose history changed before the walk ended, which it may have
   *  read at either size; null once it has. */
  private touched: Set<string> | null = new Set();
  private stopped = false;
  private checking: Promise<void> | null = null;
  private paused: PausedFor | null = null;
  private saidUnreadable = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: HistorySpaceOptions) {
    this.readVolume = opts.readVolume ?? volumeOf;
    this.readFolder = opts.readFolder ?? folderBytes;
    const inner = opts.store;
    this.store = {
      read: (id, segment, from) => inner.read(id, segment, from),
      segments: (id) => inner.segments(id),
      size: (id, segment) => inner.size(id, segment),
      truncate: (id, segment, length) => inner.truncate(id, segment, length),
      append: (id, segment, bytes) => {
        inner.append(id, segment, bytes);
        this.bytes += bytes.length;
        this.touched?.add(id);
        this.since += bytes.length;
        this.judge();
      },
      remove: (id) => {
        const gone = inner.size(id);
        inner.remove(id);
        this.bytes = Math.max(0, this.bytes - gone);
        this.touched?.add(id);
        this.judge();
      },
    };
  }

  /** Why nothing is being recorded now, or null while it is. */
  get pausedFor(): PausedFor | null {
    return this.paused;
  }

  /** Measure now, and again on a timer until `stop`. */
  start(): void {
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref?.();
    void this.check();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Read the volume, and the first time the folder too. Never rejects. One
   *  at a time: two walks would count the folder twice. */
  check(): Promise<void> {
    this.checking ??= this.measure().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async measure(): Promise<void> {
    try {
      const sinceBefore = this.since;
      const volume = await this.readVolume(this.opts.dataDir);
      if (!(volume.total > 0)) throw new Error('the volume reports no size');
      this.volume = volume;
      this.since -= sinceBefore;
      // The volume first, so a server that boots on a full one stops at once
      // and not after the walk.
      if (this.touched) {
        this.judge();
        await this.walk();
      }
      this.saidUnreadable = false;
    } catch (err) {
      if (this.stopped) return;
      this.volume = null;
      if (!this.saidUnreadable) {
        console.error('[doc-history] cannot read the free space; still recording:', err);
      }
      this.saidUnreadable = true;
    }
    this.judge();
  }

  /** Count what is on disk. A doc that changed meanwhile is asked again. */
  private async walk(): Promise<void> {
    const sums = await this.readFolder(historyDir(this.opts.dataDir));
    for (const id of this.touched ?? []) sums.set(id, this.opts.store.size(id));
    this.bytes = [...sums.values()].reduce((a, b) => a + b, 0);
    this.touched = null;
  }

  private judge(): void {
    if (this.stopped) return;
    const was = this.paused;
    const v = this.volume && { ...this.volume, free: this.volume.free - this.since };
    this.paused = v && pastLimit(v, this.bytes, was);
    if (this.paused && this.paused !== was) {
      const why =
        this.paused === 'history-size'
          ? 'the history has reached its share of the volume'
          : 'the server is low on space';
      console.error(
        `[doc-history] paused: ${why} (${mb(this.bytes)} of history, ${mb(v?.free ?? 0)} free of ${mb(v?.total ?? 0)}). Docs still save; nothing was deleted.`,
      );
    } else if (was && !this.paused) {
      console.error(`[doc-history] recording again (${mb(this.bytes)} of history)`);
    }
  }
}
