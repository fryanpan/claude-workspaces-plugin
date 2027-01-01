/**
 * A drive whose `open` does not return, for a server in a child process.
 *
 * While macOS shows a "may read the external drive" prompt, every `open` on
 * that drive waits until somebody answers. A pipe with no writer waits the
 * same way, but only for an open without `O_NONBLOCK`, and much of the
 * server opens with it. So this file, loaded with `--preload` before the
 * server, makes every filesystem call that opens a path under
 * `HELD_DRIVE_ROOT` first read a pipe nobody writes to. A synchronous call
 * parks the main thread and an async one parks a pool thread, as on the Mac.
 *
 * `stat`, `lstat`, `exists` and `access` open nothing and are not held. They
 * do report the folder as its own device, because a mounted drive is one.
 * `realpath` is held, because macOS opens what it resolves; the server's own
 * `real-path.ts` is let through, as the version it uses on a Mac opens
 * nothing (`real-path.test.ts` checks that). It is known by `.native`, which
 * only it calls.
 *
 * The hold is on while `<control>/on` exists. Each held call is a line in
 * `<control>/log`: `sync` or `async`, the function, and the path.
 *
 * Not modelled: files a child process opens by itself, and `Bun.file`. A
 * synchronous child process started on the drive is held here in the parent,
 * which is where the real one is waited for.
 */
import { join, resolve, sep } from 'node:path';

export const HELD_DRIVE_ROOT = 'HELD_DRIVE_ROOT';
export const HELD_DRIVE_CONTROL = 'HELD_DRIVE_CONTROL';

type Fn = (...args: unknown[]) => unknown;
type Mod = Record<string, Fn>;

const root = process.env[HELD_DRIVE_ROOT];
const control = process.env[HELD_DRIVE_CONTROL];

if (root && control) {
  const fs = require('node:fs') as Mod;
  const fsp = require('node:fs/promises') as Mod;
  const child = require('node:child_process') as Mod;
  const real = { ...fs };
  const realp = { ...fsp };
  const at = (name: string) => join(control, name);

  const onDrive = (p: unknown): boolean => {
    if (typeof p !== 'string' && !(p instanceof URL)) return false;
    const abs = resolve(p instanceof URL ? p.pathname : p);
    return abs === root || abs.startsWith(`${root}${sep}`);
  };
  const held = (p: unknown): boolean => onDrive(p) && real.existsSync?.(at('on')) === true;
  const note = (kind: string, name: string, p: unknown) =>
    real.appendFileSync?.(at('log'), `${kind} ${name} ${String(p)}\n`);

  const holdSync = (name: string, p: unknown) => {
    if (!held(p)) return;
    note('sync', name, p);
    real.readFileSync?.(at('gate'));
  };
  const holdAsync = async (name: string, p: unknown) => {
    if (!held(p)) return;
    note('async', name, p);
    await realp.readFile?.(at('gate'));
  };

  for (const name of [
    'readFileSync',
    'openSync',
    'readdirSync',
    'opendirSync',
    'writeFileSync',
    'appendFileSync',
    'copyFileSync',
    'watch',
  ]) {
    const was = real[name] as Fn;
    fs[name] = (...args) => {
      holdSync(name, args[0]);
      return was(...args);
    };
  }
  const realpathSync = real.realpathSync as Fn & { native: Fn };
  const resolving = (...args: unknown[]) => {
    holdSync('realpathSync', args[0]);
    return realpathSync(...args);
  };
  fs.realpathSync = Object.assign(resolving, { native: realpathSync.native });

  for (const name of [
    'readFile',
    'open',
    'readdir',
    'opendir',
    'writeFile',
    'copyFile',
    'realpath',
  ]) {
    const was = realp[name] as Fn;
    fsp[name] = async (...args) => {
      await holdAsync(name, args[0]);
      return was(...args);
    };
  }

  for (const name of ['spawnSync', 'execFileSync']) {
    const was = child[name] as Fn;
    child[name] = (...args) => {
      const argv = (Array.isArray(args[1]) ? args[1] : []) as unknown[];
      const opts = args.find((a) => typeof a === 'object' && a !== null && !Array.isArray(a));
      const on = [(opts as { cwd?: unknown } | undefined)?.cwd, ...argv].find(onDrive);
      if (on !== undefined) holdSync(name, on);
      return was(...args);
    };
  }

  const asItsOwnDevice = (p: unknown, st: unknown): unknown => {
    if (typeof st !== 'object' || st === null || !onDrive(p)) return st;
    const big = typeof (st as { ino: unknown }).ino === 'bigint';
    return Object.defineProperty(st, 'dev', { value: big ? 7_777n : 7_777, enumerable: true });
  };
  for (const name of ['statSync', 'lstatSync']) {
    const was = real[name] as Fn;
    fs[name] = (...args) => asItsOwnDevice(args[0], was(...args));
  }
  for (const name of ['stat', 'lstat']) {
    const was = realp[name] as Fn;
    fsp[name] = async (...args) => asItsOwnDevice(args[0], await was(...args));
  }
}
