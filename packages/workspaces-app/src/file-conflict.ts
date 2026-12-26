/**
 * The server's word that an open doc's file changed while the doc held an
 * edit, and that the doc kept the edit (`server/src/file-conflict-frame.ts`).
 * The page's notice and a component's `source.onFileConflict` both listen
 * here.
 *
 * Read with a listener of its own, as `doc-access.ts` reads its frame: the
 * widget bundles core's `ws-client.ts` and has no use for this.
 */
import type { FeedbackClient } from '@claude-workspaces/core';
import type { FileConflict } from '@claude-workspaces/core/mdx-component-runtime';
import * as decoding from 'lib0/decoding';
import type * as Y from 'yjs';

/** Contract with the server's `file-conflict-frame.ts`. */
export const MSG_FILE_CONFLICT = 5;

type Listener = (conflict: FileConflict) => void;

const listeners = new WeakMap<Y.Doc, Set<Listener>>();

/** Hear each conflict on `ydoc`'s file from now on. Returns the unsubscribe. */
export function onFileConflict(ydoc: Y.Doc, fn: Listener): () => void {
  const held = listeners.get(ydoc) ?? new Set<Listener>();
  listeners.set(ydoc, held);
  // Its own entry, so one function given twice is two subscriptions.
  const entry: Listener = (conflict) => fn(conflict);
  held.add(entry);
  return () => held.delete(entry);
}

/** The conflict frame's body, or null for any other frame. */
function conflictOfFrame(frame: Uint8Array): FileConflict | null {
  try {
    const dec = decoding.createDecoder(frame);
    if (decoding.readVarUint(dec) !== MSG_FILE_CONFLICT) return null;
    const body = JSON.parse(decoding.readVarString(dec)) as Partial<FileConflict>;
    return { backup: body.backup === true };
  } catch {
    return null;
  }
}

/** Pass on `client`'s conflict frames for as long as it lives. */
export function trackFileConflicts(client: FeedbackClient): void {
  client.onStatus((s) => {
    if (s !== 'open') return;
    client.ws.addEventListener('message', (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const conflict = conflictOfFrame(new Uint8Array(ev.data));
      if (!conflict) return;
      for (const fn of [...(listeners.get(client.ydoc) ?? [])]) {
        try {
          fn(conflict);
        } catch (err) {
          console.error('[doc] a file conflict listener threw', err);
        }
      }
    });
  });
}
