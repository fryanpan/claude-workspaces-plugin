import {
  constants,
  accessSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import type { PathGuards } from './bound-path-guard.ts';
import { DriveHeldError } from './held-drives.ts';
import { boundFiles } from './slow-fs.ts';

/** The largest mock source served live. A page is HTML a person reviews;
 *  past this it is not one, and the capture answers instead. */
const MOCKUP_SOURCE_MAX = 16 * 1024 * 1024;

/**
 * A mockup's HTML, captured beside its `.ydoc` so the link outlives the file.
 *
 * A mockup is bound to a docId, but the HTML itself lives outside the repo —
 * by project rule, and in practice inside an agent session's scratch
 * directory. When that directory is cleaned up the binding survives and the
 * content does not: the link still looks valid and serves a 404. That happened
 * to a review Bryan had been asked to look at, and the mock had to be rebuilt
 * from the design doc and re-bound to the same id. A rebuild, not a restore —
 * nobody could say it matched what he had been shown.
 *
 * The failure is silent AND delayed, which is what makes it worth code rather
 * than a rule: the agent that made the mock is gone, the link reads fine, and
 * the person who finds out is the reviewer, at the moment he sits down.
 *
 * So the served page stops depending on a directory nobody promised to keep:
 *
 * - **Bind captures.** `POST /api/docs` reads the file before it creates
 *   anything, so an unreachable path fails at bind time — with the path in the
 *   message — instead of 404ing at read time in front of the reviewer.
 * - **Serving re-captures.** Every serve refreshes the capture from the live
 *   file, so the fallback is the last thing anyone was actually shown rather
 *   than whatever round one looked like. Mockups iterate; a snapshot frozen at
 *   bind would be its own silent-wrong-content bug.
 * - **The live file still wins** while it is readable, so editing a mock and
 *   reloading keeps working exactly as it did.
 *
 * The capture is a copy, never the original: nothing here writes to, moves, or
 * removes the agent's own file. And a capture is only ever replaced by content
 * read from that file moments earlier — see `captureMockup` for the one case
 * it refuses, which is the case where replacing would lose the good copy.
 */

/** Suffix for a capture file, next to `<docId>.ydoc` in the data dir. */
const CAPTURE_SUFFIX = '.mock.html';

/** Where a mockup's captured HTML lives, given the dir its `.ydoc` is in. */
export function mockupCapturePath(dir: string, docId: string): string {
  return join(dir, `${docId}${CAPTURE_SUFFIX}`);
}

/**
 * Whether a bound source is the HTML kind — the only kind with a capture.
 *
 * Keyed on `.html` alone because that is what the static route's content-type
 * table answers `text/html` for, and this predicate stands in for that
 * decision. A mockup bound to an image or a `.htm` file is served straight
 * from disk exactly as it was before, and has no captured copy to fall back
 * on.
 */
export function isHtmlMockupSource(path: string): boolean {
  return extname(path).toLowerCase() === '.html';
}

/** Whether a doc is a mockup this server has a page for: one bound to a file,
 *  or one whose HTML was sent to it (`routes/mockup-upload.ts`). */
export function hasMockPage(meta: {
  type: string;
  sourceUrl?: string;
  mockBoard?: string;
}): boolean {
  return meta.type === 'mockup' && (!!meta.sourceUrl || !!meta.mockBoard);
}

export type MockupSourceCheck = { ok: true } | { ok: false; reason: string };

/**
 * Can this path be read as a mockup right now?
 *
 * `existsSync` alone is not the question — a path can exist and still be
 * unreadable (mode, or a directory where a file was meant), and both of those
 * reach the reviewer as the same blank 404. So this asks for read permission
 * on a regular file, and names which of those failed.
 */
export function checkMockupSource(
  path: string,
  guards: PathGuards = boundFiles.guards,
): MockupSourceCheck {
  if (guards.heldByRoot(path)) return checkInRoot(path, guards);
  if (!existsSync(path)) return { ok: false, reason: 'no such file' };
  // A folder a walled lead writes: its scratch, or a link out of its root.
  if (!guards.landsAllowedSync(path)) return { ok: false, reason: 'refused path' };
  try {
    if (!statSync(path).isFile()) return { ok: false, reason: 'not a regular file' };
  } catch (err) {
    return {
      ok: false,
      reason: `unreadable (${(err as NodeJS.ErrnoException).code ?? 'stat failed'})`,
    };
  }
  try {
    accessSync(path, constants.R_OK);
  } catch (err) {
    return {
      ok: false,
      reason: `unreadable (${(err as NodeJS.ErrnoException).code ?? 'no read permission'})`,
    };
  }
  return { ok: true };
}

/**
 * `checkMockupSource` under a walled lead's root: one stat through tree-fs,
 * which opens the file, so it is also the read check. A link anywhere on the
 * way is "refused path" whatever it points at, so the reason never says
 * whether a file outside exists.
 */
function checkInRoot(path: string, guards: PathGuards): MockupSourceCheck {
  try {
    if (!guards.statSync(path).isFile()) return { ok: false, reason: 'not a regular file' };
  } catch (err) {
    if (err instanceof DriveHeldError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, reason: 'no such file' };
    return { ok: false, reason: 'refused path' };
  }
  return { ok: true };
}

/** The live file's text, or null when it cannot be read. Never blocks on a
 *  FIFO, and where a guard covers the path never follows a link out of it. */
export function readMockupHtml(
  path: string,
  guards: PathGuards = boundFiles.guards,
): string | null {
  try {
    const text = guards.readBoundedSync(path, MOCKUP_SOURCE_MAX);
    return text === 'too-large' ? null : text;
  } catch {
    return null;
  }
}

/** The most bytes of a mock that is not HTML (an image, an SVG) served. */
const MOCKUP_FILE_MAX = 64 * 1024 * 1024;

/** A mock that is not HTML, by the same rules as `readMockupHtml`, or null. */
export function readMockupBytes(
  path: string,
  guards: PathGuards = boundFiles.guards,
): Uint8Array<ArrayBuffer> | null {
  try {
    const bytes = guards.readBoundedBytesSync(path, MOCKUP_FILE_MAX);
    return bytes === 'too-large' ? null : bytes;
  } catch {
    return null;
  }
}

/** The captured copy, or null when this doc has never been captured. */
export function readMockupCapture(dataDir: string, docId: string): string | null {
  const path = mockupCapturePath(dataDir, docId);
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    console.error(`[mockup-capture] unreadable capture for ${docId}:`, err);
    return null;
  }
}

export type CaptureOutcome = 'written' | 'unchanged' | 'refused-empty' | 'failed';

/**
 * Store `html` as this doc's capture.
 *
 * Refuses exactly one write: emptying a capture that has content. Once the
 * source is gone the capture is the only copy left, and a blank page is
 * indistinguishable from the 404 this whole mechanism exists to prevent — so a
 * truncated or half-written source cannot take the good copy with it. Every
 * other write is content read from the bound file moments earlier, replacing
 * an older copy of that same file.
 *
 * `allowEmpty` is how a BIND opts out of that refusal, and it has to. The
 * refusal reads "this file was probably caught mid-write", which is only true
 * of a file the capture already came from. A rebind names a DIFFERENT source,
 * and if that one is deliberately empty then keeping the old copy leaves the
 * link resolving to a mockup nobody pointed it at — silently, which is the
 * exact failure this module exists to end. So a bind always replaces; only a
 * serve, which re-reads the same source, gets to protect the copy.
 */
export function captureMockup(
  dataDir: string,
  docId: string,
  html: string,
  opts?: { allowEmpty?: boolean },
): CaptureOutcome {
  const existing = readMockupCapture(dataDir, docId);
  if (existing === html) return 'unchanged';
  if (!opts?.allowEmpty && html.trim() === '' && existing !== null && existing.trim() !== '') {
    return 'refused-empty';
  }
  // Written to a sibling and renamed over, never truncated in place. A
  // straight `writeFileSync` opens the durable copy for truncation FIRST, so
  // a full disk or a process that dies mid-write leaves the fallback empty or
  // half-written — destroying the one thing this file exists to keep, at
  // precisely the moment it is needed. A same-directory rename is atomic: the
  // capture is either the old bytes or the new ones.
  const path = mockupCapturePath(dataDir, docId);
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, html);
    renameSync(tmp, path);
    return 'written';
  } catch (err) {
    console.error(`[mockup-capture] failed to capture ${docId}:`, err);
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best effort — a stray .tmp is inert and the next write reuses it */
    }
    return 'failed';
  }
}

/**
 * Drop a doc's capture. Called from the purge path only.
 *
 * Archiving deliberately leaves it where it is: the capture is addressed by
 * docId in the data dir, so a doc that comes back out of `_archive` finds its
 * copy exactly where it left it, and an archived mockup is not served in the
 * meantime. A purge is the one place that is asking for the bytes to be gone.
 */
export function deleteMockupCapture(dataDir: string, docId: string): void {
  const path = mockupCapturePath(dataDir, docId);
  try {
    rmSync(path, { force: true });
    // The staging sibling too: a purge that left one behind would leave the
    // page's bytes on disk under a name nobody looks for.
    rmSync(`${path}.tmp`, { force: true });
  } catch {
    /* best effort — a stray capture is inert */
  }
}
