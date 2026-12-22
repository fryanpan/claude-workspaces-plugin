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
 * would have said. It must be in before the socket says what the page holds:
 * the server then answers with the difference, and one that rebuilt the doc in
 * between refuses it and has the page reload (`server/src/board-sync-gate.ts`).
 * Put in after that, it could mix two builds of the doc with nothing to
 * notice.
 *
 * **A socket that opens first waits for the copy**, because dropping a copy
 * half arrived and asking the socket for the whole doc sends it twice. What
 * the page would say is kept back, and an update the server broadcasts
 * meanwhile is not applied: the sync asked for afterwards carries it. The wait
 * ends when the copy is in or has failed, after `QUIET_TICKS` with no byte of
 * it, or after `MAX_TICKS` whatever it does; the socket then brings the whole
 * doc.
 */
import type { AcceptSync, FeedbackClient } from '@claude-workspaces/core';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

export interface EarlyReads {
  session: Promise<unknown>;
  record: Promise<unknown>;
  doc: Promise<ArrayBuffer | null>;
  /** How many of the snapshot's bytes have arrived. */
  got?: number;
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

/**
 * What became of the early copy, for the load report. `waiting`: the report
 * went while the copy was still awaited. The server takes these words and no
 * others (`EARLY_COPY_WORDS` in its `slow-load-alarm.ts`).
 */
export type EarlyCopy = 'used' | 'none' | 'failed' | 'stalled' | 'slow' | 'waiting';

/** The wait is counted in timer ticks and not read off a clock, so a page
 *  whose own scripts held the thread has not used it up. A hidden tab's timers
 *  run about once a second, so there 500 ms and 2 s become about 5 s and 20 s. */
export const TICK_MS = 100;
export const QUIET_TICKS = 5;
export const MAX_TICKS = 20;

const MSG_SYNC = 0;
const isSyncStep1 = (frame: Uint8Array): boolean =>
  frame[0] === MSG_SYNC && frame[1] === syncProtocol.messageYjsSyncStep1;

/** The board doc's early copy, and the socket's wait for it. */
export interface BoardSeed {
  /** For the client's `connect`. */
  acceptSync: AcceptSync;
  /** Start the wait. True once the copy is in the doc, false if it never will be. */
  into(client: Pick<FeedbackClient, 'ydoc' | 'ws' | 'onStatus'>): Promise<boolean>;
  outcome(): EarlyCopy;
}

export function boardSeed(early: EarlyReads | null | undefined): BoardSeed {
  let outcome: EarlyCopy = early ? 'waiting' : 'none';
  return {
    // Only step 1 is let through while the copy is awaited. The page has asked
    // for nothing yet, so any other frame is a broadcast.
    acceptSync: (frame) => outcome !== 'waiting' || isSyncStep1(frame),
    outcome: () => outcome,
    async into(client) {
      if (!early) return false;
      let letGo = (): void => {};
      let ticking = false;
      const settle = (as: EarlyCopy): void => {
        outcome = as;
        letGo();
      };
      let giveUp = (_: null): void => {};
      const gaveUp = new Promise<null>((resolve) => {
        giveUp = resolve;
      });
      const wait = (ticks: number, quiet: number, had: number): void => {
        setTimeout(() => {
          if (outcome !== 'waiting') return;
          const got = early.got ?? 0;
          const still = got === had ? quiet + 1 : 0;
          if (still < QUIET_TICKS && ticks < MAX_TICKS) return wait(ticks + 1, still, got);
          settle(still < QUIET_TICKS ? 'slow' : 'stalled');
          early.stop?.();
          giveUp(null);
        }, TICK_MS);
      };
      // The client says it is open just before it sends its first frame.
      client.onStatus((s) => {
        if (s !== 'open' || outcome !== 'waiting') return;
        letGo = holdFrames(client.ws, client.ydoc);
        if (!ticking) wait(1, 0, early.got ?? 0);
        ticking = true;
      });
      const bytes = await Promise.race([early.doc.catch(() => null), gaveUp]);
      if (outcome !== 'waiting') return false;
      if (!bytes) {
        settle('failed');
        return false;
      }
      try {
        // The socket as the origin: this is the server's own state, so the
        // client must not send it back (`docUpdate` in core's `ws-client.ts`).
        Y.applyUpdate(client.ydoc, new Uint8Array(bytes), client.ws);
        settle('used');
        return true;
      } catch {
        settle('failed');
        return false;
      }
    },
  };
}

/** Keep back what the page sends on `ws`. The answer sends it all, in order,
 *  with a step 1 that names what `ydoc` holds by then. */
function holdFrames(ws: WebSocket, ydoc: Y.Doc): () => void {
  const held: Parameters<WebSocket['send']>[0][] = [];
  const { send } = ws;
  ws.send = (data) => {
    held.push(data);
  };
  return () => {
    ws.send = send;
    for (const frame of held) {
      ws.send(frame instanceof Uint8Array && isSyncStep1(frame) ? syncStep1(ydoc) : frame);
    }
  };
}

function syncStep1(ydoc: Y.Doc): Uint8Array<ArrayBuffer> {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  syncProtocol.writeSyncStep1(enc, ydoc);
  return encoding.toUint8Array(enc) as Uint8Array<ArrayBuffer>;
}
