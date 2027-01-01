/**
 * Where a path really is, without opening it.
 *
 * On macOS Bun's `realpathSync` opens the file or folder it resolves. While
 * the system shows a "may read the external drive" prompt, an open on that
 * drive does not return, so a path check alone could stop the server.
 * Measured on Bun 1.3.10: `realpathSync` answers EACCES for a file nobody
 * may read, while `stat` answers normally.
 *
 * libc's own `realpath` follows the links by name and opens nothing. Alone it
 * does not give Bun's answer for every path, and callers decide by the answer
 * whether a path is inside a folder, so more is done here:
 *
 * - Bun takes `..` out of the path as text before it follows any link. libc
 *   takes it after. The path is given to libc with that already done.
 * - `stat` is asked too, so a path the system will not follow (too many links,
 *   or a slash after a file's name) is refused as Bun refuses it.
 * - A file or folder whose mode gives this user no right to read is refused.
 *   So are a socket and a device. One refused by an access list alone is not:
 *   that is the one difference known, and its bytes still cannot be read.
 * - `/Users`, `/Volumes` and others can also be reached under
 *   `/System/Volumes/Data`. Bun answers with the short name and libc with the
 *   one it was given, so the long one is shortened (`usualName`).
 *
 * `real-path.test.ts` compares the two over some 20,000 generated paths.
 *
 * Elsewhere, and where the library will not load, this is `realpathSync`.
 * `/dev/fd/<n>` is answered by Bun's version too: only an open can say where
 * a descriptor points, and that file is open already.
 */
import type * as BunFfi from 'bun:ffi';
import { type Stats, realpathSync as openingRealpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

/** The path resolved, or null when libc says it cannot be. */
type Resolve = (path: string) => string | null;

/** `PATH_MAX` on macOS is 1024; libc writes no more than that. */
const PATH_BYTES = 4_096;

const DATA_VOLUME = '/System/Volumes/Data';

/** `real` without the data volume's own folder in front, when that is the same
 *  file and no link is followed to reach it: a link there (`/home`) is not a
 *  second name, and Bun answers where it leads. Null for the system's other
 *  ways in (`/.nofollow/`, `/.resolve/`), which Bun does resolve: such a path
 *  is refused. */
function usualName(real: string, byName: Resolve): string | null {
  if (real.startsWith('/.')) return null;
  if (!real.startsWith(`${DATA_VOLUME}/`)) return real;
  const short = real.slice(DATA_VOLUME.length);
  const at = statSync(short, { throwIfNoEntry: false });
  const long = statSync(real);
  return at && at.dev === long.dev && at.ino === long.ino && byName(short) === short ? short : real;
}

let loaded: Resolve | null | undefined;

function load(): Resolve | null {
  if (process.platform !== 'darwin' || typeof Bun === 'undefined') return null;
  try {
    // Required here rather than imported at the top: node-run tests import
    // the server's modules too, and `bun:ffi` does not resolve there.
    const { dlopen, FFIType, ptr } = require('bun:ffi') as typeof BunFfi;
    // The spelling that reports a missing last name as missing, as
    // `realpathSync` does; the plain one on x86_64 does not.
    const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
      realpath$DARWIN_EXTSN: { args: [FFIType.cstring, FFIType.ptr], returns: FFIType.ptr },
    });
    const out = new Uint8Array(PATH_BYTES);
    const decoder = new TextDecoder();
    const byName: Resolve = (path) => {
      if (symbols.realpath$DARWIN_EXTSN(Buffer.from(`${path}\0`, 'utf8'), ptr(out)) === null) {
        return null;
      }
      return decoder.decode(out.subarray(0, out.indexOf(0)));
    };
    return (path) => {
      const real = byName(path);
      return real === null ? null : usualName(real, byName);
    };
  } catch (err) {
    console.error('[real-path] libc could not be loaded; resolving a path opens it:', err);
    return null;
  }
}

/** Whether its mode lets this user open it to read. Never a socket or a
 *  device: Bun's version cannot open most of those, and so refuses them. */
function mayRead(st: Stats): boolean {
  if (st.isSocket() || st.isCharacterDevice()) return false;
  const uid = process.geteuid?.();
  if (uid === 0) return true;
  if (st.uid === uid) return (st.mode & 0o400) !== 0;
  const mine = st.gid === process.getegid?.() || process.getgroups?.().includes(st.gid);
  return (st.mode & (mine ? 0o040 : 0o004)) !== 0;
}

/** `fs.realpathSync`, opening nothing on macOS. Throws with the same codes. */
export function realpathSync(path: string): string {
  if (loaded === undefined) loaded = load();
  if (!loaded || path.startsWith('/dev/fd/') || path.includes('\0')) {
    // `.native`, which nothing else here calls: the held-drive test tells
    // this file's calls from the others by it.
    return openingRealpathSync.native(path);
  }
  const plain = resolve(path);
  // Throws with the reason (ENOENT, ENOTDIR, ELOOP, EACCES). `resolve` drops a
  // last slash, which says the name is a folder's.
  const st = statSync(path.endsWith('/') && plain !== '/' ? `${plain}/` : plain);
  const real = mayRead(st) ? loaded(plain) : null;
  if (real !== null) return real;
  throw Object.assign(new Error(`EACCES: permission denied, realpath '${path}'`), {
    code: 'EACCES',
  });
}
