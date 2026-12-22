/**
 * Which boards' doc and board sockets the collab core serves.
 *
 * Every board on every server, unless something here says off. Two settings,
 * and a board takes the core path only when both are on:
 *
 *   - Per board: `collab-core-boards.json` in the data folder. `off` names the
 *     boards turned off; `boards` names the ones turned on, which matters only
 *     when the default is off. Set by `POST /workspaces/<id>/collab-core`
 *     (`{ on }`).
 *   - Server-wide: `collab-core-server.json` beside it, set by the same route
 *     (`{ serverWide }`). Off returns every board to the old path for every
 *     socket opened afterwards, and leaves the per-board file alone.
 *
 * `CW_COLLAB_CORE` (or `ServerOptions.collabCore`) decides the server-wide
 * setting when it is set: `on`, `1` or `true` fixes it on, any other value
 * fixes it off, and a fixed setting cannot be changed at runtime. So an
 * operator can always force the core off with one variable.
 *
 * `CW_COLLAB_CORE_DEFAULT` (or `ServerOptions.collabCoreDefault`) set to
 * `off` starts both settings off instead. Whatever anybody saved still wins.
 *
 * A file that is there but cannot be read as a setting counts as off: the
 * main reason to write one is to turn the core off, and both paths hold the
 * same words, so a wrong off loses new history records and a wrong on
 * overrides a person.
 *
 * Read at connect: a socket keeps the path it opened on for its life, so a
 * change reaches a board's pages at their next reconnect. Both paths sync the
 * same live doc the doc store persists, so switching loses no words
 * (`collab-core-path.ts`).
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readSmallFile, replaceFile } from '@claude-workspaces/core/safe-file';

/** A board id this file will hold: what a workspace id may be. */
const BOARD_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;

export function collabCoreBoardsPath(dataDir: string): string {
  return join(dataDir, 'collab-core-boards.json');
}

export function collabCoreServerPath(dataDir: string): string {
  return join(dataDir, 'collab-core-server.json');
}

/**
 * `CW_COLLAB_CORE`: unset or blank leaves the setting to the runtime switch
 * (`undefined`); `on`, `1` or `true` fixes it on; anything else fixes it off.
 */
export function parseCollabCoreEnv(value: string | undefined): boolean | undefined {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '') return undefined;
  return v === 'on' || v === '1' || v === 'true';
}

/** `CW_COLLAB_CORE_DEFAULT`: unset or blank, `on`, `1` or `true` starts every
 *  board on; any other word starts them off. */
export function parseCollabCoreDefault(value: string | undefined): boolean {
  return parseCollabCoreEnv(value) ?? true;
}

/** The server-wide setting was fixed by the environment and cannot change. */
export class CollabCoreFixedError extends Error {
  constructor(readonly fixedOn: boolean) {
    super(`the collab core is fixed ${fixedOn ? 'on' : 'off'} by CW_COLLAB_CORE`);
  }
}

export interface CollabCoreSwitchOptions {
  dataDir: string;
  /** The server-wide setting as the environment fixes it, or `undefined`
   *  when it leaves it to the runtime switch. */
  fixed?: boolean | undefined;
  /** Whether every board, and the server-wide setting, start on. Default true. */
  defaultOn?: boolean | undefined;
  /** Every board the server has: no list names the boards that are on only
   *  by default. A server-wide flip tells each of these that is on, and the
   *  first save over a damaged boards file keeps the others off. */
  knownBoards?: (() => Iterable<string>) | undefined;
}

export class CollabCoreSwitch {
  /** The environment's fixed server-wide setting, if it set one. */
  readonly fixed: boolean | undefined;
  private readonly path: string;
  private readonly serverPath: string;
  private readonly defaultOn: boolean;
  private readonly knownBoards: () => Iterable<string>;
  private boards: Set<string>;
  /** Boards somebody turned off, whatever the default was at the time. */
  private off: Set<string>;
  /** The boards file is there and cannot be read: every board is off until
   *  the next save replaces it. */
  private damaged: boolean;
  /** What the server-wide file says, or null when there is none. */
  private saved: boolean | null;
  private readonly listeners = new Set<(workspaceId: string) => void>();

  constructor(opts: CollabCoreSwitchOptions) {
    this.fixed = opts.fixed;
    this.path = collabCoreBoardsPath(opts.dataDir);
    this.serverPath = collabCoreServerPath(opts.dataDir);
    this.defaultOn = opts.defaultOn !== false;
    this.knownBoards = opts.knownBoards ?? (() => []);
    const file = readBoards(this.path);
    this.boards = new Set(file.boards);
    this.off = new Set(file.off);
    this.damaged = file.damaged;
    this.saved = readServerWide(this.serverPath);
  }

  private get runtimeOn(): boolean {
    return this.saved ?? this.defaultOn;
  }

  /** Whether a board nobody has set is on. */
  private get startsOn(): boolean {
    return this.defaultOn && !this.damaged;
  }

  /** The server-wide setting in force: the environment's, else the runtime one. */
  get serverWide(): boolean {
    return this.fixed ?? this.runtimeOn;
  }

  /** The board's own setting, whatever the server-wide one is. */
  boardOn(workspaceId: string): boolean {
    if (this.off.has(workspaceId)) return false;
    return this.boards.has(workspaceId) || (this.startsOn && BOARD_ID.test(workspaceId));
  }

  /** Whether a socket opened now on this board takes the core path. */
  usesCore(workspaceId: string): boolean {
    return this.serverWide && this.boardOn(workspaceId);
  }

  /** Whether any board is switched on, whatever the server-wide setting. */
  anyBoardOn(): boolean {
    return this.startsOn || this.boardsOn().length > 0;
  }

  /** Every board switched on by name, sorted. A board on only by default is
   *  not listed: there is no list of them. */
  boardsOn(): string[] {
    return [...this.boards].filter((ws) => !this.off.has(ws)).sort();
  }

  /** Switch one board on or off, and save. An off is saved even when the
   *  board is off already, so a later change of the default keeps it. Throws
   *  on a bad id or a failed save. */
  set(workspaceId: string, on: boolean): void {
    if (!BOARD_ID.test(workspaceId)) throw new Error(`not a board id: ${workspaceId}`);
    if (on ? this.boardOn(workspaceId) : this.off.has(workspaceId)) return;
    const boards = new Set(this.boards);
    const off = new Set(this.off);
    // A damaged file held every board off. Replacing it would turn the
    // others on, so name them.
    if (this.damaged) for (const ws of this.knownBoards()) if (BOARD_ID.test(ws)) off.add(ws);
    if (on) {
      boards.add(workspaceId);
      off.delete(workspaceId);
    } else {
      boards.delete(workspaceId);
      off.add(workspaceId);
    }
    const before = this.usesCore(workspaceId);
    this.save(boards, off);
    if (this.usesCore(workspaceId) !== before) this.tell(workspaceId);
  }

  /**
   * Turn one board on and the server-wide setting with it: the owner's one
   * tap on a board. When that lifts a server-wide off, every other board not
   * named on is named off first, so the tap moves the board it was made on
   * and no board that off was keeping back. Throws as `set` and
   * `setServerWide` do; the server-wide half goes last, so a failed save
   * moves nothing.
   */
  bringOn(workspaceId: string): void {
    if (!BOARD_ID.test(workspaceId)) throw new Error(`not a board id: ${workspaceId}`);
    if (this.fixed === false) throw new CollabCoreFixedError(false);
    if (!this.serverWide && this.startsOn) {
      const boards = new Set(this.boardsOn()).add(workspaceId);
      const off = new Set(this.off);
      for (const ws of this.knownBoards()) if (BOARD_ID.test(ws) && !boards.has(ws)) off.add(ws);
      off.delete(workspaceId);
      this.save(boards, off);
    } else {
      this.set(workspaceId, true);
    }
    this.setServerWide(true);
  }

  private save(boards: Set<string>, off: Set<string>): void {
    const body: { boards: string[]; off?: string[] } = { boards: [...boards].sort() };
    if (off.size > 0) body.off = [...off].sort();
    replaceFile(this.path, `${JSON.stringify(body)}\n`, 0o600);
    this.boards = boards;
    this.off = off;
    this.damaged = false;
  }

  /**
   * Turn the server-wide setting on or off, and save. Throws
   * `CollabCoreFixedError` when the environment fixed it to the other value,
   * and on a failed save. An off is saved even when it was off already.
   * Every board switched on hears a change, by name or by default among
   * `knownBoards`.
   */
  setServerWide(on: boolean): void {
    if (this.fixed !== undefined) {
      if (this.fixed !== on) throw new CollabCoreFixedError(this.fixed);
      // Kept for when the variable is taken away.
      if (on || this.saved === false) return;
    }
    const before = this.serverWide;
    if (before === on && (on || this.saved === false)) return;
    replaceFile(this.serverPath, `${JSON.stringify({ on })}\n`, 0o600);
    this.saved = on;
    if (this.serverWide === before) return;
    const affected = new Set(this.boardsOn());
    if (this.startsOn) {
      for (const ws of this.knownBoards()) if (this.boardOn(ws)) affected.add(ws);
    }
    for (const ws of affected) this.tell(ws);
  }

  /** Be told which board's path changed, after it does. Returns the
   *  unsubscribe. A call that changes no board's path tells nobody. */
  onChange(fn: (workspaceId: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private tell(workspaceId: string): void {
    for (const fn of this.listeners) fn(workspaceId);
  }
}

/** What a board page is told about its board: whether its sockets take the
 *  core (`active`), the two settings behind that, and whether the
 *  environment fixed the server-wide one. */
export interface CollabCoreView {
  active: boolean;
  on: boolean;
  serverWide: boolean;
  fixed: 'on' | 'off' | null;
}

export function collabCoreView(sw: CollabCoreSwitch, workspaceId: string): CollabCoreView {
  return {
    active: sw.usesCore(workspaceId),
    on: sw.boardOn(workspaceId),
    serverWide: sw.serverWide,
    fixed: sw.fixed === undefined ? null : sw.fixed ? 'on' : 'off',
  };
}

/** Whether anything is at `path`. A path that cannot be looked at counts as
 *  there: only a file known to be missing leaves the default to decide. */
function present(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/** The ids the file names, on and off. `damaged` when a file is there that
 *  is not an object holding lists. */
function readBoards(path: string): { boards: string[]; off: string[]; damaged: boolean } {
  const text = readSmallFile(path);
  if (text === null && !present(path)) return { boards: [], off: [], damaged: false };
  try {
    const file = JSON.parse(text ?? '') as { boards?: unknown; off?: unknown };
    const { boards = [], off = [] } = file;
    const isObject = typeof file === 'object' && !Array.isArray(file);
    if (isObject && Array.isArray(boards) && Array.isArray(off))
      return { boards: boardIds(boards), off: boardIds(off), damaged: false };
  } catch {
    // Not JSON, or JSON that is not an object: damaged, below.
  }
  console.error(`[collab-core] ${path} cannot be read; every board takes the old path`);
  return { boards: [], off: [], damaged: true };
}

function boardIds(value: unknown[]): string[] {
  return value.filter((b): b is string => typeof b === 'string' && BOARD_ID.test(b));
}

/** What the file says; null when there is no file. One that is there and does
 *  not say `{"on": true}` is off. */
function readServerWide(path: string): boolean | null {
  const text = readSmallFile(path);
  if (text === null && !present(path)) return null;
  try {
    const { on } = JSON.parse(text ?? '') as { on?: unknown };
    if (typeof on === 'boolean') return on;
  } catch {
    // Not JSON: off, below.
  }
  console.error(`[collab-core] ${path} cannot be read; the collab core stays off`);
  return false;
}
