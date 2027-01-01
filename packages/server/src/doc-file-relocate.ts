/**
 * Move a bound doc's file, or point the doc at a file git already moved.
 *
 * The doc stays the same document: same id, threads, anchors, backlinks and
 * front matter. Only the file it reads and writes changes, and its repo+path
 * address follows (the old address is kept as an alias, so a link to the old
 * path still opens this doc).
 *
 * Two modes:
 * - `move`: the server renames the file. It refuses a target that exists and
 *   never copies-then-deletes. Into ANOTHER checkout (another repository, or
 *   another worktree of this one) it writes the new file and leaves the old
 *   one exactly as it was: a rename there would be a delete in the old
 *   checkout, and user content is never hard-deleted. Edits not yet on disk
 *   go to the new file only. The old file's repo+path address becomes an
 *   alias of this doc, so binding that file later opens this doc.
 * - `repoint`: the file is already at the new path (after `git mv`); the doc
 *   follows it. Nothing is renamed.
 *
 * Unflushed edits are never lost. `move` flushes the doc to the old file
 * before the rename. Both modes then rebind with the old binding's
 * bookkeeping (`FileBindings.followMovedFile`): live edits that the file does
 * not hold are written to the new path, and an outside edit made while the
 * doc was idle is read in.
 *
 * A repoint also accepts a doc whose binding dropped when its file vanished:
 * the old path is then the one its meta records.
 *
 * Where the new path may be: inside a git repository on this machine for a
 * doc that is not under a walled root, the same one or another; under a
 * registered root for one that is. Under a walled root the server never
 * renames: a move to another registered root is an exclusive create through
 * the contained calls (`createNewSync`), and within one root only a repoint
 * is taken. No path is
 * opened that a caller could not already bind: a walled lead is held to its
 * own board's roots for both paths (`leadWritable`, the check its markdown
 * bind meets), and every other caller of this trusted-local route may
 * already bind any file on the machine with `attach_markdown`.
 *
 * Every refusal is decided before anything is written. The caller has
 * already refused share visitors and browsers.
 */
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { attachmentIdOf } from '@claude-workspaces/core';
import { type DocKeyParts, docKeyForPath } from './doc-key.ts';
import { placementEscapesRoot } from './doc-origin-repo.ts';
import type { DocStore } from './doc-store.ts';
import { stampOf, statStampSync } from './file-stamp.ts';
import { heldDrives } from './held-drives.ts';
import { boundFiles } from './slow-fs.ts';

export type RelocateMode = 'move' | 'repoint';

export type RelocateError =
  | 'bad-mode'
  | 'bad-path'
  | 'not-found'
  | 'not-markdown'
  | 'set-member'
  | 'home-pinned'
  | 'not-bound'
  | 'no-root'
  | 'same-path'
  | 'outside-root'
  | 'out-of-lead-scope'
  | 'contained-move'
  | 'target-exists'
  | 'target-missing'
  | 'source-missing'
  | 'path-held'
  | 'busy'
  | 'unreadable'
  | 'move-failed';

export type RelocateResult =
  | {
      ok: true;
      docId: string;
      mode: RelocateMode;
      path: string;
      previousPath: string;
      relPath: string;
    }
  | { ok: false; error: RelocateError; message: string };

export interface RelocateDeps {
  docStore: Pick<
    DocStore,
    'get' | 'boundPathOf' | 'recordedPathOf' | 'repos' | 'persistMeta' | 'fileMoves'
  >;
  /** Wait between checks for a write-back already on the pool. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RelocateRequest {
  docId: string;
  path: unknown;
  mode: unknown;
  /** Set for a walled lead: may this lead write `path`? */
  leadWritable?: (path: string) => boolean;
}

/** Longer than this is not a path a person chose for a doc. */
const MAX_PATH_CHARS = 4096;
/** How long to wait for a write-back already on the pool to land. */
const IN_FLIGHT_WAIT_MS = 5000;
const IN_FLIGHT_POLL_MS = 10;
/** Edits arriving between the read and the rename restart the attempt. */
const MAX_ATTEMPTS = 5;
const PROSE_EXT = /\.(md|mdx|markdown)$/i;

const refuse = (error: RelocateError, message: string): RelocateResult => ({
  ok: false,
  error,
  message,
});

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function exists(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

/** The new path, absolute, or null when it cannot be a doc's file. */
function resolveTarget(raw: unknown, root: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_PATH_CHARS) return null;
  if (raw.includes('\u0000') || raw.includes('\\')) return null;
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  return PROSE_EXT.test(abs) ? abs : null;
}

/** The repo-relative spelling, or null when `abs` is not inside `root`. */
function relInside(root: string, abs: string): string | null {
  const rel = relative(root, abs);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  const segments = rel.split(sep);
  if (segments.includes('.git')) return null;
  return segments.join('/');
}

type Destination =
  | { ok: true; root: string; relPath: string; newKey: DocKeyParts | null }
  | { ok: false; refusal: RelocateResult };

/**
 * The root the new path sits in, and its spelling there. A file under a
 * walled root stays under one (`PathGuards` decides which, and the lead
 * check after this decides whose); any other file stays out of every walled
 * root and inside a git checkout, the same repository or another.
 */
function destinationOf(target: string, contained: boolean): Destination {
  const guards = boundFiles.guards;
  const no = (message: string): Destination => ({
    ok: false,
    refusal: refuse('outside-root', message),
  });
  if (contained) {
    const c = guards.containedOf(target);
    const relPath = c ? relInside(c.root, target) : null;
    if (!c || relPath === null || !guards.allows(target)) {
      return no('The new path must be inside a folder registered for a board.');
    }
    return { ok: true, root: c.root, relPath, newKey: null };
  }
  const newKey = guards.covers(target) ? null : docKeyForPath(target);
  const relPath = newKey ? relInside(newKey.checkoutRoot, target) : null;
  // Under a git checkout, a link on the way must not carry the file out of it.
  if (!newKey || relPath === null || placementEscapesRoot(newKey.checkoutRoot, relPath)) {
    return no('The new path must be inside a git repository on this machine.');
  }
  return { ok: true, root: newKey.checkoutRoot, relPath, newKey };
}

/** Move or repoint a bound doc's file. See the module header. */
export async function relocateDocFile(
  deps: RelocateDeps,
  rq: RelocateRequest,
): Promise<RelocateResult> {
  const { docStore } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  if (rq.mode !== 'move' && rq.mode !== 'repoint') {
    return refuse('bad-mode', 'mode must be "move" (the server renames the file) or "repoint".');
  }
  const mode: RelocateMode = rq.mode;
  const doc = docStore.get(rq.docId);
  if (!doc) return refuse('not-found', 'No doc has this id.');
  const docId = doc.docId;
  if (doc.meta.type !== 'markdown') {
    return refuse('not-markdown', 'Only a markdown doc bound to a file can move.');
  }
  if (attachmentIdOf(doc.meta) !== undefined) {
    return refuse(
      'set-member',
      'This doc belongs to a diff review or folder browse. Use refresh_attachment_set after the file moves.',
    );
  }
  if (doc.meta.docHome !== undefined) {
    return refuse('home-pinned', 'This doc is pinned to a branch. Clear its home first.');
  }
  // A doc whose file git moved away is usually unbound by now: the binding
  // drops once its file is gone. Repoint follows it from the path its meta
  // still records. Move needs a live binding, because it renames that file.
  const old =
    docStore.boundPathOf(docId) ??
    (mode === 'repoint' ? docStore.recordedPathOf(docId) : undefined);
  if (!old) return refuse('not-bound', 'This doc is not bound to a file.');
  heldDrives.refuse(old);

  // The root the file is in now: a walled lead's registered root, or the git
  // checkout that holds the file. A relative path is read from it.
  const guards = boundFiles.guards;
  const contained = guards.containedOf(old);
  const oldKey = contained ? null : docKeyForPath(old);
  const root = contained ? contained.root : oldKey?.checkoutRoot;
  if (!root) {
    return refuse(
      'no-root',
      'This doc’s file is not in a git repository, so it has no root to move inside.',
    );
  }
  const target = resolveTarget(rq.path, root);
  if (target === null) {
    return refuse(
      'bad-path',
      'path must be a .md, .mdx or .markdown file: absolute, or relative to the repository root.',
    );
  }
  heldDrives.refuse(target);
  if (target === old) return refuse('same-path', 'The doc is already bound to this path.');
  const dest = destinationOf(target, contained !== null);
  if (!dest.ok) return dest.refusal;
  const { relPath, newKey } = dest;
  // Another checkout (another repository, or another worktree of this one),
  // or another registered folder: the old file is left where it was, never
  // deleted, and never written (see the module header).
  const crossRepo = dest.root !== root;
  // Only a same-checkout move renames the old file, so only it flushes there.
  const renames = mode === 'move' && !crossRepo;
  if (rq.leadWritable && !(rq.leadWritable(old) && rq.leadWritable(target))) {
    return refuse(
      'out-of-lead-scope',
      'Both the doc’s file and the new path must be inside the folders registered for this board.',
    );
  }
  if (mode === 'move' && contained && !crossRepo) {
    return refuse(
      'contained-move',
      'The server does not rename files inside a walled folder. Move it with git mv, then call this with mode "repoint".',
    );
  }
  if (docStore.fileMoves.boundAt(target).some((id) => id !== docId)) {
    return refuse('path-held', 'Another doc is already bound to this path.');
  }
  const holder = newKey ? docStore.repos.docIdFor(newKey.docKey) : undefined;
  if (holder !== undefined && holder !== docId) {
    return refuse('path-held', 'Another doc already holds this path in the repository.');
  }
  const taken = (abs: string) => (contained ? guards.exists(abs) : exists(abs));
  if (mode === 'move' && taken(target)) {
    return refuse('target-exists', 'A file is already at the new path. Nothing was moved.');
  }

  const readFrom = mode === 'move' ? old : target;
  // Every move but a rename leaves the old file as it was, so the old binding
  // must not save there while this runs: its debounced save used to fire
  // during the read below and write the old file.
  const release = renames ? undefined : docStore.fileMoves.holdWrites(docId);
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      // A pool write landing after the flush below would put older bytes back
      // on the old path, so wait for it first.
      for (let waited = 0; docStore.fileMoves.inFlight(docId); waited += IN_FLIGHT_POLL_MS) {
        if (waited >= IN_FLIGHT_WAIT_MS) {
          return refuse('busy', 'A save of this doc did not finish. Try again.');
        }
        await sleep(IN_FLIGHT_POLL_MS);
      }
      // A rename: the old file takes the live content before it is renamed. A
      // repoint must not flush, because the old path may be gone and a flush
      // would put the file back there. A copy into another checkout must not
      // either, because the old file is left as it was: edits not yet on disk
      // reach the new file through `follow`, as a repoint's do.
      if (renames) docStore.fileMoves.flushNow(docId);
      const read = await boundFiles.read(readFrom, { keep: false });
      if (read.status !== 'ok') {
        return refuse('unreadable', 'The file could not be read. Nothing was moved.');
      }
      if (!read.exists) {
        return mode === 'move'
          ? refuse(
              'source-missing',
              'The bound file is not on disk. If git moved it, use mode "repoint".',
            )
          : refuse(
              'target-missing',
              'No file is at the new path. Move it first, or use mode "move".',
            );
      }
      // Anything that changed during the read starts the attempt over.
      if (docStore.fileMoves.inFlight(docId)) continue;
      if (renames && docStore.fileMoves.pendingWrite(docId)) continue;
      let written: BigIntStats | undefined;
      if (mode === 'move') {
        try {
          const st = statStampSync(old);
          if (st.mtimeMs !== read.mtimeMs || st.size !== read.size) continue;
        } catch {
          continue;
        }
        if (taken(target)) {
          return refuse('target-exists', 'A file is already at the new path. Nothing was moved.');
        }
        try {
          heldDrives.refuse(target);
          // Under a walled root, only the contained calls: an exclusive create,
          // so a link at the name or on the way makes nothing.
          if (contained) {
            guards.mkdirSync(dirname(target));
            written = guards.createNewSync(target, Buffer.from(read.text, 'utf8'));
          } else {
            mkdirSync(dirname(target), { recursive: true });
            if (crossRepo) written = createNewFileSync(target, read.text);
            else renameSync(old, target);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            return refuse('target-exists', 'A file is already at the new path. Nothing was moved.');
          }
          console.error(`[doc-relocate] ${docId}: move failed:`, err);
          return refuse('move-failed', 'The file could not be moved. The doc did not move.');
        }
      }
      // A rename keeps the old file's stamp. A copy wrote a new file with its
      // own stamp, taken from the descriptor that wrote it: a stat of the path
      // afterwards would record an outside write landing in between as ours.
      const stamp: { mtimeMs: number; size: number } = written ? stampOf(written) : read;
      docStore.fileMoves.follow(doc, target, {
        exists: true,
        text: read.text,
        mtimeMs: stamp.mtimeMs,
        size: stamp.size,
      });
      claimAddress(deps, docId, newKey?.docKey);
      // Open pages re-read the doc's path off this (`doc-ready.ts`): the path
      // itself never enters the CRDT, which share visitors sync.
      doc.ydoc.transact(() => doc.ydoc.getMap('meta').set('fileMovedAt', Date.now()));
      return { ok: true, docId, mode, path: target, previousPath: old, relPath };
    }
    return refuse('busy', 'The doc kept changing while it was being moved. Try again.');
  } finally {
    release?.();
  }
}

/** A new file at `path` holding `text`, refused with `EEXIST` when the name
 *  is taken. Returns the stat of the bytes written, from the descriptor. */
function createNewFileSync(path: string, text: string): BigIntStats {
  const fd = openSync(path, 'wx', 0o666);
  try {
    const bytes = Buffer.from(text, 'utf8');
    let at = 0;
    while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at);
    return fstatSync(fd, { bigint: true });
  } finally {
    closeSync(fd);
  }
}

/** The new repo+path address, with the old one kept as an alias. */
function claimAddress(deps: RelocateDeps, docId: string, newKey: string | undefined): void {
  const { docStore } = deps;
  const doc = docStore.get(docId);
  if (!doc || newKey === undefined) return;
  const prior = docStore.repos.primaryKeyFor(docId);
  const aliased =
    prior !== undefined && prior !== newKey && docStore.repos.aliasKey(prior, newKey).ok;
  if (!aliased) docStore.repos.claim(newKey, docId);
  doc.meta.docKey = newKey;
  docStore.persistMeta(docId);
}
