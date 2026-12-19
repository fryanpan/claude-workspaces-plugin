/**
 * The stamp that tells the disk→doc poll a bound file has changed.
 *
 * The poll cannot read a bound file every tick — that is the syscall it
 * exists to avoid — so it compares a cheap stamp instead: the file's mtime
 * and its size. Whether that stamp can see an edit at all is decided here, by
 * how precisely the mtime is read.
 *
 * `stat().mtimeMs` is whole milliseconds under Bun, so two writes inside one
 * millisecond carry the SAME stamp; if such a write also leaves the file
 * exactly the same length, neither half of the stamp moves and the poll
 * concludes nothing happened — permanently, because the mtime it found is the
 * mtime it left. The disk is not the limit: APFS resolves nanoseconds and
 * gave six distinct stamps for six back-to-back writes where `mtimeMs` gave
 * one. `{ bigint: true }` is what asks the kernel for them.
 *
 * The nanoseconds are handed on as fractional milliseconds rather than as a
 * bigint so every existing comparison stays a number comparison — the
 * `.ydoc`-versus-file arbitration compares this against an ordinary
 * `statSync().mtimeMs` and would throw on a mixed compare. A double holds
 * today's epoch to ~256ns, three orders of magnitude finer than the gap
 * between two consecutive writes (~30µs measured). `stampOf` says how that is
 * done without ever naming an earlier millisecond than the file's own.
 *
 * What the stamp still cannot see, whatever the precision: a same-length
 * write that lands on a filesystem whose own timestamp granularity is coarser
 * than the gap (a network mount, FAT, HFS+ at one second), and a same-length
 * write that deliberately restores the previous mtime (`touch -r`, an archive
 * or an rsync that preserves times). Closing those needs the file's CONTENT,
 * which is the per-tick read the poll is built to skip.
 */
import { type BigIntStats, statSync } from 'node:fs';
import { rootView } from './bound-root-view.ts';
import { syncWaits } from './sync-waits.ts';

/** The stamp itself: a fractional-millisecond mtime and the byte count. */
export interface FileStamp {
  mtimeMs: number;
  size: number;
}

/** Told what a file being written will carry, just before the rename that puts
 *  it in place: the caller hears of the write itself only later. */
export type OnStamp = (st: BigIntStats) => void;

/**
 * The stamp of a file somebody has already stat'ed with `{ bigint: true }`.
 *
 * The whole milliseconds are converted on their own and the rest added.
 * Dividing the nanoseconds in one step rounds them to a double first, and one
 * whole millisecond in eight then came out just BELOW itself
 * (1797687317250 ms read as 1797687317249.9998). A file saved in the same
 * millisecond as the `.ydoc` read as the older side, and the doc was written
 * over an edit the tie should have handed to disk.
 */
export function stampOf(st: BigIntStats): FileStamp {
  const ms = Number(st.mtimeNs / 1_000_000n) + Number(st.mtimeNs % 1_000_000n) / 1e6;
  return { mtimeMs: ms, size: Number(st.size) };
}

/** The stamp of a file, read synchronously. Throws exactly like `statSync`,
 *  and `GuardRefused`: a path a guard covers is stat'd through the guards
 *  (`bound-root-view.ts`), so a link under a walled lead's root is never
 *  followed to the size and mtime of a file outside it. */
export function statStampSync(path: string): FileStamp {
  return syncWaits.time('bound file check', () => {
    const view = rootView();
    if (view?.covers(path)) return stampOf(view.statBigSync(path));
    return stampOf(statSync(path, { bigint: true }));
  });
}
