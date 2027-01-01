/**
 * A page's Yjs doc seeded from bytes read over plain HTTP, ahead of the
 * socket that keeps it live. The board and the doc page both start this way.
 *
 * The bytes are what the socket's first sync would have said
 * (`server/src/board-first-reads.ts`). They must be in before the socket says
 * what the page holds: the server then answers with the difference, and a
 * page whose doc was rebuilt in between is refused, not merged
 * (`server/src/board-sync-gate.ts` for a board, `doc-cache-boot.ts` for a
 * doc). Put in after that, they could mix two builds of the doc with nothing
 * to notice.
 *
 * **A socket that opens first waits for the copy**, because dropping a copy
 * half arrived and asking the socket for the whole doc sends it twice. What
 * the page would say is kept back, and an update the server broadcasts
 * meanwhile is not applied: the sync asked for afterwards carries it. The wait
 * ends when the copy is in or has failed, after `QUIET_TICKS` with no byte of
 * it, or after `maxTicks` whatever it does; the socket then brings the whole
 * doc.
 */
import type { AcceptSync, FeedbackClient } from '@claude-workspaces/core';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

/** A doc's bytes on their way. */
export interface EarlyBytes {
  /** Null when the read failed or was dropped. */
  doc: Promise<ArrayBuffer | null>;
  /** How many of them have arrived. */
  got?: number;
  /** Drops a read still arriving. */
  stop?: () => void;
}

/**
 * What became of the early copy, for the load report. `waiting`: the report
 * went while the copy was still awaited. `late`: the socket was open before
 * any of it had come, so it was dropped. The server takes these words and no
 * others (`EARLY_COPY_WORDS` in its `slow-load-alarm.ts`).
 */
export type EarlyCopy = 'used' | 'none' | 'failed' | 'stalled' | 'slow' | 'late' | 'waiting';

/** The wait is counted in timer ticks and not read off a clock, so a page
 *  whose own scripts held the thread has not used it up. A hidden tab's timers
 *  run about once a second, so there 500 ms and 2 s become about 5 s and 20 s. */
export const TICK_MS = 100;
export const QUIET_TICKS = 5;
export const MAX_TICKS = 20;

const MSG_SYNC = 0;
const isSyncStep1 = (frame: Uint8Array): boolean =>
  frame[0] === MSG_SYNC && frame[1] === syncProtocol.messageYjsSyncStep1;
const isSyncStep2 = (frame: Uint8Array): boolean =>
  frame[0] === MSG_SYNC && frame[1] === syncProtocol.messageYjsSyncStep2;

/** The early copy, and the socket's wait for it. */
export interface EarlySeed {
  /** For the client's `connect`. */
  acceptSync: AcceptSync;
  /** Start the wait. True once the copy is in the doc, false if it never will be. */
  into(client: Pick<FeedbackClient, 'ydoc' | 'ws' | 'onStatus'>): Promise<boolean>;
  outcome(): EarlyCopy;
  /** Whether the doc holds the server's whole state, from the early copy or
   *  the socket's sync. True from just before it is put in, so what watches
   *  the doc change already reads it so. A broadcast is not the whole state. */
  serverStateIn(): boolean;
  /** Called once the whole state is in the doc; at once if it already is. */
  onServerState(cb: () => void): void;
  /** The page has left this doc: nothing more goes in, and nobody is told. */
  drop(): void;
}

export interface EarlySeedOptions {
  /** Drop a copy none of which has come when the socket opens, so a read the
   *  server is slow to answer holds nothing up. */
  dropIfSilent?: boolean;
  /** How long the socket waits at most while bytes keep coming. */
  maxTicks?: number;
  /** Put the bytes in the doc. False when they may not go in, which is then a
   *  failed read. Left out, they are applied as they are. */
  put?: (bytes: Uint8Array) => boolean;
}

export function earlySeed(
  early: EarlyBytes | null | undefined,
  o: EarlySeedOptions = {},
): EarlySeed {
  const maxTicks = o.maxTicks ?? MAX_TICKS;
  let outcome: EarlyCopy = early ? 'waiting' : 'none';
  let whole = false;
  let told = false;
  let dropped = false;
  let tell: (() => void)[] = [];
  const announce = (): void => {
    if (told || !whole || dropped) return;
    told = true;
    for (const cb of tell) cb();
    tell = [];
  };
  return {
    // Only step 1 is let through while the copy is awaited. The page has asked
    // for nothing yet, so any other frame is a broadcast.
    acceptSync(frame) {
      if (outcome === 'waiting') return isSyncStep1(frame);
      if (!whole && isSyncStep2(frame)) {
        whole = true;
        // The client applies the frame in this same task.
        queueMicrotask(announce);
      }
      return true;
    },
    outcome: () => outcome,
    serverStateIn: () => whole,
    onServerState(cb) {
      if (told) cb();
      else tell.push(cb);
    },
    drop() {
      dropped = true;
      tell = [];
      early?.stop?.();
    },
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
          if (outcome !== 'waiting' || dropped) return;
          const got = early.got ?? 0;
          const still = got === had ? quiet + 1 : 0;
          if (still < QUIET_TICKS && ticks < maxTicks) return wait(ticks + 1, still, got);
          settle(still < QUIET_TICKS ? 'slow' : 'stalled');
          early.stop?.();
          giveUp(null);
        }, TICK_MS);
      };
      // The client says it is open just before it sends its first frame.
      client.onStatus((s) => {
        if (s !== 'open' || outcome !== 'waiting' || dropped) return;
        if (o.dropIfSilent && !early.got) {
          settle('late');
          early.stop?.();
          giveUp(null);
          return;
        }
        letGo = holdFrames(client.ws, client.ydoc);
        if (!ticking) wait(1, 0, early.got ?? 0);
        ticking = true;
      });
      const bytes = await Promise.race([early.doc.catch(() => null), gaveUp]);
      if (outcome !== 'waiting' || dropped) return false;
      if (!bytes) {
        settle('failed');
        return false;
      }
      try {
        // The socket as the origin: this is the server's own state, so the
        // client must not send it back (`docUpdate` in core's `ws-client.ts`).
        whole = true;
        const update = new Uint8Array(bytes);
        if (!o.put) Y.applyUpdate(client.ydoc, update, client.ws);
        else if (!o.put(update)) throw new Error('not this doc');
        settle('used');
      } catch {
        whole = told;
        settle('failed');
        return false;
      }
      announce();
      return true;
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
