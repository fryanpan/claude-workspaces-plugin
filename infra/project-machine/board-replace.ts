/**
 * Replacing a stale copy of a board on a project machine: the copy a failed
 * move left there, which nobody has used since. `move-board.ts
 * --replace-stale` drives it; `board-probe.ts` runs it on the machine.
 *
 * Whether a copy is stale is decided by its fingerprint (`board-print.ts`):
 * every import records the board's print just after it, and a copy whose
 * print still equals that record has not been touched by anyone. A copy that
 * differs is somebody's work, and is never replaced.
 *
 * Nothing is deleted. The replaced copy is moved aside, whole:
 *
 *   <root>/<board>/imported-print.json        the print recorded at the last import
 *   <root>/<board>/superseded-<stamp>/
 *       files/<path>                         every file the copy had in the data dir
 *       shared/<file>                        each shared file as it was before
 *       merges.json                          the board's entries taken out of them
 *       imported-print.json                  that copy's record, when it had one
 *
 * `<root>` is the machine's board-import dir (`/data/board-imports`). A
 * refused import puts the copy back where it was.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { STAMP } from '../../packages/server/src/provisioning/move-steps.ts';
import {
  BOARD_ID,
  type BoardManifest,
  MERGES,
  MoveRefused,
  boardDocIds,
  holdsBoard,
  importBoard,
  ownedPaths,
  pick,
  readBundle,
} from './board-bundle.ts';
import type { BoardPrint } from './board-print.ts';

/** `20261201T101500Z`: a UTC second, safe as a folder name and on a shell line. */
export { STAMP };

export function stampNow(d: Date = new Date()): string {
  return d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

export const importRecordPath = (root: string, board: string): string =>
  join(root, board, 'imported-print.json');

export const supersededDir = (root: string, board: string, stamp: string): string =>
  join(root, board, `superseded-${stamp}`);

function checkIds(board: string, stamp?: string): void {
  if (!BOARD_ID.test(board)) throw new MoveRefused(`not a board id: ${board}`);
  if (stamp !== undefined && !STAMP.test(stamp)) throw new MoveRefused(`not a stamp: ${stamp}`);
}

/** The print recorded when the machine's copy was imported, or null when none was. */
export function readImportRecord(root: string, board: string): BoardPrint | null {
  checkIds(board);
  const path = importRecordPath(root, board);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as BoardPrint;
}

export function writeImportRecord(root: string, board: string, print: BoardPrint): void {
  checkIds(board);
  const path = importRecordPath(root, board);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(print)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const ofBoard = (board: string) => (r: unknown) => isRec(r) && r.workspaceId === board;

/** A shared file's text with `board`'s entries taken out: the inverse of `pick`. */
function without(rule: (typeof MERGES)[number], text: string, board: string): string {
  if (rule.kind === 'jsonl') {
    const kept = text.split('\n').filter((l) => {
      if (!l.trim()) return false;
      try {
        return !ofBoard(board)(JSON.parse(l));
      } catch {
        return true;
      }
    });
    return kept.length ? `${kept.join('\n')}\n` : '';
  }
  const parsed = JSON.parse(text) as unknown;
  let next: unknown = parsed;
  if (rule.kind === 'rootArray') {
    next = Array.isArray(parsed) ? parsed.filter((r) => !ofBoard(board)(r)) : parsed;
  } else if (isRec(parsed)) {
    const t: Record<string, unknown> = { ...parsed };
    if (rule.kind === 'keyed') delete t[board];
    else {
      for (const f of rule.fields) {
        const v = t[f];
        if (rule.kind === 'arrays' && Array.isArray(v)) t[f] = v.filter((r) => !ofBoard(board)(r));
        if (rule.kind === 'idLists' && Array.isArray(v)) t[f] = v.filter((x) => x !== board);
        if (rule.kind === 'prefixedKeys' && isRec(v)) {
          t[f] = Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith(`${board}:`)));
        }
      }
    }
    next = t;
  }
  return `${JSON.stringify(next, null, 2)}\n`;
}

/** Every data-dir path the machine's copy of `board` holds. */
function copyPaths(dataDir: string, board: string): string[] {
  const recordPath = join(dataDir, 'workspaces', `${board}.tasks.json`);
  const docIds = existsSync(recordPath)
    ? boardDocIds(JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>, board)
    : [`ws:${board}`];
  const wsDir = join(dataDir, 'workspaces');
  const own = existsSync(wsDir)
    ? readdirSync(wsDir)
        .filter((n) => n.startsWith(`${board}.`))
        .map((n) => join('workspaces', n))
    : [];
  const docs = ownedPaths(dataDir, board, docIds).filter((p) => !p.startsWith('workspaces/'));
  const priv = docIds.map((id) => `${id}.private.json`).filter((p) => existsSync(join(dataDir, p)));
  return [...new Set([...own, ...docs, ...priv])];
}

export interface Superseded {
  board: string;
  dir: string;
  files: string[];
  shared: string[];
}

/**
 * Moves the machine's copy of `board` out of `dataDir` into its superseded
 * folder. The server on `dataDir` must be stopped. Refuses, having moved
 * nothing, when the folder for `stamp` already exists.
 */
export function supersedeBoard(
  dataDir: string,
  root: string,
  board: string,
  stamp: string,
): Superseded {
  checkIds(board, stamp);
  const dir = supersededDir(root, board, stamp);
  if (existsSync(dir)) throw new MoveRefused(`${dir} already exists`);
  const files = copyPaths(dataDir, board);
  // Every rewrite is computed before anything moves, so a malformed file refuses cleanly.
  const shared: { file: string; path: string; before: string; after: string; mode: number }[] = [];
  const merges: Record<string, unknown> = {};
  for (const rule of MERGES) {
    const path = join(dataDir, rule.file);
    if (!existsSync(path)) continue;
    const before = readFileSync(path, 'utf8');
    const got = pick(rule, before, board);
    if (got === undefined) continue;
    merges[rule.file] = got;
    const mode = statSync(path).mode & 0o777;
    shared.push({ file: rule.file, path, before, after: without(rule, before, board), mode });
  }
  mkdirSync(join(dir, 'shared'), { recursive: true, mode: 0o700 });
  for (const s of shared) writeFileSync(join(dir, 'shared', s.file), s.before, { mode: 0o600 });
  writeFileSync(join(dir, 'merges.json'), `${JSON.stringify(merges, null, 2)}\n`, { mode: 0o600 });
  const record = importRecordPath(root, board);
  if (existsSync(record)) renameSync(record, join(dir, 'imported-print.json'));
  for (const p of files) {
    const to = join(dir, 'files', p);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    renameSync(join(dataDir, p), to);
  }
  for (const s of shared) {
    const tmp = `${s.path}.move-tmp`;
    writeFileSync(tmp, s.after, { mode: s.mode });
    renameSync(tmp, s.path);
  }
  return { board, dir, files, shared: shared.map((s) => s.file) };
}

/** Puts a superseded copy back: its files, its shared entries and its record. */
export function restoreSuperseded(dataDir: string, root: string, s: Superseded): void {
  for (const p of s.files) {
    const to = join(dataDir, p);
    mkdirSync(dirname(to), { recursive: true });
    renameSync(join(s.dir, 'files', p), to);
  }
  for (const file of s.shared) {
    const path = join(dataDir, file);
    copyFileSync(join(s.dir, 'shared', file), `${path}.move-tmp`);
    renameSync(`${path}.move-tmp`, path);
  }
  const record = join(s.dir, 'imported-print.json');
  if (existsSync(record)) renameSync(record, importRecordPath(root, s.board));
}

/**
 * Replaces the machine's copy of `board` with the bundle's: checks the bundle,
 * moves the copy aside, imports. A refused import puts the copy back. Whether
 * the copy may be replaced at all is the caller's question, answered by
 * comparing prints while the server still ran (`move-board.ts`).
 */
export function replaceBoard(
  bundleDir: string,
  dataDir: string,
  root: string,
  board: string,
  stamp: string,
): { manifest: BoardManifest; superseded: Superseded } {
  checkIds(board, stamp);
  const m = readBundle(bundleDir);
  if (m.boardId !== board) throw new MoveRefused(`the bundle holds ${m.boardId}, not ${board}`);
  if (!holdsBoard(dataDir, board)) throw new MoveRefused(`there is no copy of ${board} to replace`);
  const superseded = supersedeBoard(dataDir, root, board, stamp);
  try {
    return { manifest: importBoard(bundleDir, dataDir, board), superseded };
  } catch (e) {
    restoreSuperseded(dataDir, root, superseded);
    const why = e instanceof Error ? e.message : String(e);
    throw new MoveRefused(`${why}; the earlier copy of ${board} is back in place`);
  }
}
