/**
 * Where a path really is, without opening it.
 *
 * On macOS Bun's `realpathSync` opens the file or folder it resolves. While
 * the system shows a "may read the external drive" prompt, an open on that
 * drive does not return, so a path check alone could stop the server.
 * Measured on Bun 1.3.10: `realpathSync` answers EACCES for a file nobody
 * may read, while `stat` answers normally.
 *
 * libc's own `realpath` follows the links by name and opens nothing. It gave
 * the same answer as Bun's for every path tried, letter case included. The
 * one difference is a file this user may not read: it has an answer here.
 *
 * Elsewhere, and where the library will not load, this is `realpathSync`.
 * `/dev/fd/<n>` is answered by Bun's version too: only an open can say where
 * a descriptor points, and that file is open already.
 */
import type * as BunFfi from 'bun:ffi';
import { realpathSync as openingRealpathSync, statSync } from 'node:fs';

/** The path resolved, or null when libc says it cannot be. */
type Resolve = (path: string) => string | null;

/** `PATH_MAX` on macOS is 1024; libc writes no more than that. */
const PATH_BYTES = 4_096;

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
    return (path) => {
      if (symbols.realpath$DARWIN_EXTSN(Buffer.from(`${path}\0`, 'utf8'), ptr(out)) === null) {
        return null;
      }
      return decoder.decode(out.subarray(0, out.indexOf(0)));
    };
  } catch (err) {
    console.error('[real-path] libc could not be loaded; resolving a path opens it:', err);
    return null;
  }
}

/** `fs.realpathSync`, opening nothing on macOS. Throws with the same codes. */
export function realpathSync(path: string): string {
  if (loaded === undefined) loaded = load();
  if (!loaded || path.startsWith('/dev/fd/') || path.includes('\0')) {
    // Kept in a name: a call in return position leaves no stack frame, and
    // `test/harness/held-drive.preload.ts` finds this file by its frame.
    const answer = openingRealpathSync(path);
    return answer;
  }
  const real = loaded(path);
  if (real !== null) return real;
  // Names the reason (ENOENT, ENOTDIR, ELOOP, EACCES) by throwing it.
  statSync(path);
  throw Object.assign(new Error(`EACCES: permission denied, realpath '${path}'`), {
    code: 'EACCES',
  });
}
