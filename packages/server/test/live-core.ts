/**
 * The collab core over docs a test built itself, for tests that call
 * `yjs-protocol.ts` or the socket handlers with fake sockets.
 */
import { CollabCorePath } from '../src/collab-core-path.ts';
import { CollabRooms } from '../src/collab-rooms.ts';
import type { LiveDoc } from '../src/doc-store.ts';

const cores = new WeakMap<LiveDoc, CollabCorePath>();

/** The core over a store holding only `doc`; the same one each time. */
export function coreOf(doc: LiveDoc): CollabCorePath {
  let core = cores.get(doc);
  if (!core) {
    core = coreOver(() => doc);
    cores.set(doc, core);
  }
  return core;
}

/** A core over a test's own store. */
export function coreOver(getDoc: (docId: string) => LiveDoc | undefined): CollabCorePath {
  return new CollabCorePath({ getDoc, rooms: new CollabRooms() });
}
