/**
 * The three answers the board's page asked for before this bundle arrived:
 * who is reading, the board's record, and the board doc's bytes.
 *
 * The script that asks is in the page's head (`server/src/board-first-reads.ts`)
 * and leaves its promises on one global. Each settles to null when its read
 * failed, and the boot then asks again the way it always did, so a page
 * without the script, or one whose reads all failed, boots as before.
 *
 * **Seeding the board doc.** The snapshot is what the socket's first sync
 * would have said. It goes in only while the socket has not opened: the
 * socket's first frame then names what the page holds, the server answers
 * with the difference, and a server that rebuilt the doc in between refuses
 * it and has the page reload (`server/src/board-sync-gate.ts`). Put in after
 * the socket had opened, it could mix two builds of the doc with nothing to
 * notice, so there it is dropped and the sync brings the whole doc.
 */
import type { FeedbackClient } from '@claude-workspaces/core';
import * as Y from 'yjs';

export interface EarlyReads {
  session: Promise<unknown>;
  record: Promise<unknown>;
  doc: Promise<ArrayBuffer | null>;
  /** Drops a snapshot still arriving. */
  stop?: () => void;
}

/** Where the page's script leaves them (`EARLY_READS_GLOBAL` on the server). */
type EarlyWindow = { __cwEarly?: EarlyReads | undefined };

/** The page's early reads, once: a second boot asks for its own. */
export function takeEarlyReads(win: object): EarlyReads | null {
  const w = win as EarlyWindow;
  const early = w.__cwEarly ?? null;
  w.__cwEarly = undefined;
  return early;
}

/** `early`'s answer, or the ordinary read when there is none. */
export async function earlyOr<T>(
  early: Promise<unknown> | undefined,
  read: () => Promise<T>,
): Promise<T> {
  const got = early ? await early.catch(() => null) : null;
  return got ? (got as T) : read();
}

/** Put the snapshot into the client's doc. False when it was not used. */
export async function seedBoardDoc(
  client: Pick<FeedbackClient, 'ydoc' | 'ws' | 'status' | 'onReady' | 'onStatus'>,
  early: EarlyReads | null | undefined,
): Promise<boolean> {
  if (!early) return false;
  let arrived = false;
  let overtaken = false;
  const overtake = (): void => {
    overtaken = true;
    if (!arrived) early.stop?.();
  };
  client.onStatus((s) => {
    if (s === 'open') overtake();
  });
  client.onReady(overtake);
  const bytes = await early.doc.catch(() => null);
  arrived = true;
  if (!bytes || overtaken) return false;
  try {
    // The socket as the origin: this is the server's own state, so the client
    // must not send it back (`docUpdate` in core's `ws-client.ts`).
    Y.applyUpdate(client.ydoc, new Uint8Array(bytes), client.ws);
    return true;
  } catch {
    return false;
  }
}
