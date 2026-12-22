/**
 * A crash between a doc's `.ydoc` save and its file write-back.
 *
 * `DocStore.simulateCrash()` drops the write-backs a store still owes, but not
 * one already on the thread pool: on a loaded machine both debounces can fire
 * before a test's wait returns, and that write lands on the file after the
 * "crash". A dead process writes nothing. So the file's write-backs are held
 * from before the edit, and the crash ends them unwritten.
 */
import { expect } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocStore } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { waitFor } from './wait-for.ts';

/** Hold every pool write to `path` from now on. The answer crashes `store`,
 *  drops what was held, and lets a second store's writes through. */
export function holdWriteBacks(path: string): (store: DocStore) => void {
  const { guards, deadlineMs } = boundFiles;
  const { write } = guards;
  let die = (): void => {};
  const crashed = new Promise<never>((_, reject) => {
    die = () => reject(new Error('the process that owed this write is gone'));
  });
  crashed.catch(() => {});
  // A held write that met the deadline would pause the file for the second
  // store too.
  boundFiles.deadlineMs = 60_000;
  guards.write = function (this: typeof guards, p, text, onStamp) {
    return p === path ? crashed : write.call(this, p, text, onStamp);
  };
  return (store) => {
    store.simulateCrash();
    guards.write = write;
    boundFiles.deadlineMs = deadlineMs;
    die();
  };
}

/** Make `edit` to a bound doc, wait until the `.ydoc` holds it, and crash the
 *  store: the `.ydoc` has the edit, the file at `path` never got it. */
export async function crashOwingWriteBack(
  store: DocStore,
  o: { dataDir: string; docId: string; path: string; edit: { find: string; replace: string } },
): Promise<void> {
  const crash = holdWriteBacks(o.path);
  try {
    expect(store.docEdits.findAndReplace(o.docId, o.edit).ok).toBe(true);
    const ydoc = join(o.dataDir, `${o.docId}.ydoc`);
    // Its bytes, not its mtime: a save from before the edit moves the mtime
    // too. The CRDT update carries inserted text verbatim.
    await waitFor(() => existsSync(ydoc) && readFileSync(ydoc).includes(o.edit.replace), {
      describe: `the .ydoc of ${o.docId} to hold ${JSON.stringify(o.edit.replace)}`,
    });
  } finally {
    // Also when the wait fails: the held writes are every later test's too.
    crash(store);
  }
}
