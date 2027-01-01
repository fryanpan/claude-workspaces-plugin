/**
 * The board's socket waits for the early copy of the board doc, for a bounded
 * time, and never lets two builds of the doc mix.
 *
 * Driven through the real client (`connect` in core) on a stand-in WebSocket
 * that keeps every frame sent, with the wait's timer advanced by hand.
 */
import { connect } from '@claude-workspaces/core';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { clientStateIsDead } from '../../server/src/board-sync-gate.ts';
import type { EarlyReads } from '../src/board/board-early-reads.ts';
import { type EarlySeed, MAX_TICKS, QUIET_TICKS, TICK_MS, earlySeed } from '../src/early-copy.ts';

class DrivableSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: DrivableSocket[] = [];
  readonly CONNECTING = 0;
  readyState = 0;
  binaryType = 'blob';
  sent: Uint8Array[] = [];
  constructor(readonly url: string) {
    super();
    DrivableSocket.all.push(this);
  }
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  deliver(frame: Uint8Array): void {
    this.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(frame).buffer }));
  }
  /** The state vector of each sync step 1 sent, in order. */
  asked(): Map<number, number>[] {
    return this.sent.flatMap((frame) => {
      const dec = decoding.createDecoder(frame);
      if (decoding.readVarUint(dec) !== 0) return [];
      if (decoding.readVarUint(dec) !== syncProtocol.messageYjsSyncStep1) return [];
      return [Y.decodeStateVector(decoding.readVarUint8Array(dec))];
    });
  }
}

function board(title: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getMap('tasks').set('t-1', { id: 't-1', title });
  return doc;
}
const bytesOf = (doc: Y.Doc): ArrayBuffer => new Uint8Array(Y.encodeStateAsUpdate(doc)).buffer;

function frame(write: (enc: encoding.Encoder) => void): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  write(enc);
  return encoding.toUint8Array(enc);
}

interface Page {
  seed: EarlySeed;
  early: EarlyReads & { got: number };
  client: ReturnType<typeof connect>;
  seeded: Promise<boolean>;
  arrive: (bytes: ArrayBuffer | null) => void;
  stopped: () => number;
  titles: () => string[];
}

let pages: Page[] = [];

/** A page whose copy is still on its way. */
function page(): Page {
  let stops = 0;
  let arrive: (bytes: ArrayBuffer | null) => void = () => {};
  const early = {
    session: Promise.resolve(null),
    record: Promise.resolve(null),
    doc: new Promise<ArrayBuffer | null>((resolve) => {
      arrive = resolve;
    }),
    got: 0,
    stop: () => {
      stops += 1;
    },
  };
  const seed = earlySeed(early);
  const client = connect('ws://board.test/y', undefined, seed.acceptSync);
  const made: Page = {
    seed,
    early,
    client,
    seeded: seed.into(client),
    arrive,
    stopped: () => stops,
    titles: () =>
      [...client.ydoc.getMap('tasks').values()].map((t) => (t as { title: string }).title),
  };
  pages.push(made);
  return made;
}

const socket = (): DrivableSocket => {
  const s = DrivableSocket.all.at(-1);
  if (!s) throw new Error('no socket was opened');
  return s;
};
const ticks = (n: number) => vi.advanceTimersByTimeAsync(n * TICK_MS);

const RealSocket = globalThis.WebSocket;
beforeEach(() => {
  vi.useFakeTimers();
  DrivableSocket.all = [];
  pages = [];
  (globalThis as { WebSocket: unknown }).WebSocket = DrivableSocket;
});
afterEach(() => {
  for (const p of pages) p.client.close();
  vi.useRealTimers();
  globalThis.WebSocket = RealSocket;
});

describe('a socket that opens before the copy is in', () => {
  it('asks once the copy is in, and only for what the copy lacks', async () => {
    const server = board('Survey the pilings');
    const p = page();
    socket().open();
    await ticks(2);
    expect(socket().sent).toHaveLength(0);
    p.arrive(bytesOf(server));
    expect(await p.seeded).toBe(true);
    expect(p.titles()).toEqual(['Survey the pilings']);
    expect(p.stopped()).toBe(0);
    expect(socket().asked()).toEqual([Y.decodeStateVector(Y.encodeStateVector(server))]);
    expect(p.seed.outcome()).toBe('used');
    // The page's own presence goes too, and frames flow again.
    expect(socket().sent).toHaveLength(2);
    const { length } = socket().sent;
    p.client.ws.send(new Uint8Array([9]));
    expect(socket().sent).toHaveLength(length + 1);
  });

  it('never mixes two builds: a broadcast that came during the wait is left out', async () => {
    const old = board('Survey the pilings');
    const rebuilt = board('Survey the ferry steps');
    const p = page();
    socket().open();
    socket().deliver(frame((e) => syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(rebuilt))));
    expect(p.titles()).toEqual([]);
    p.arrive(bytesOf(old));
    await p.seeded;
    // It names the old build alone, which is what the server refuses.
    const [asked] = socket().asked();
    expect([...(asked?.keys() ?? [])]).toEqual([old.clientID]);
    expect(
      clientStateIsDead({
        docId: 'ws:w-harbor',
        clientStateVector: Y.encodeStateVector(p.client.ydoc),
        docStateVector: Y.encodeStateVector(rebuilt),
      }),
    ).toBe(true);
  });

  it('applies broadcasts again once the wait is over', async () => {
    const server = board('Survey the pilings');
    const p = page();
    socket().open();
    p.arrive(bytesOf(server));
    await p.seeded;
    const had = Y.encodeStateVector(server);
    server.getMap('tasks').set('t-2', { id: 't-2', title: 'Paint the ferry' });
    const change = Y.encodeStateAsUpdate(server, had);
    socket().deliver(frame((e) => syncProtocol.writeUpdate(e, change)));
    expect(p.titles()).toContain('Paint the ferry');
  });

  it('asks for the whole doc at once when the copy fails', async () => {
    const p = page();
    socket().open();
    p.arrive(null);
    expect(await p.seeded).toBe(false);
    expect(socket().asked()).toEqual([new Map()]);
    expect(p.seed.outcome()).toBe('failed');
  });

  it('asks for the whole doc when the bytes are not a doc', async () => {
    const p = page();
    socket().open();
    p.arrive(new Uint8Array([9, 9, 9, 9]).buffer);
    expect(await p.seeded).toBe(false);
    expect(socket().asked()).toHaveLength(1);
    expect(p.seed.outcome()).toBe('failed');
  });

  it('gives up a copy that sends nothing, after its quiet ticks and no sooner', async () => {
    const p = page();
    socket().open();
    await ticks(QUIET_TICKS - 1);
    expect(socket().asked()).toHaveLength(0);
    await ticks(1);
    expect(await p.seeded).toBe(false);
    expect(socket().asked()).toEqual([new Map()]);
    expect(p.stopped()).toBe(1);
    expect(p.seed.outcome()).toBe('stalled');
    // Bytes that come after the sync was asked for are not put in.
    p.arrive(bytesOf(board('Survey the pilings')));
    await ticks(1);
    expect(p.titles()).toEqual([]);
  });

  it('waits on while bytes keep coming, and gives up a trickle at its last tick', async () => {
    const p = page();
    socket().open();
    for (let i = 1; i < MAX_TICKS; i++) {
      p.early.got += 1;
      await ticks(1);
    }
    expect(socket().asked()).toHaveLength(0);
    p.early.got += 1;
    await ticks(1);
    expect(await p.seeded).toBe(false);
    expect(socket().asked()).toEqual([new Map()]);
    expect(p.seed.outcome()).toBe('slow');
  });

  it('holds the next socket too when the first one drops during the wait', async () => {
    const server = board('Survey the pilings');
    const p = page();
    socket().open();
    socket().close();
    p.early.got += 1;
    await vi.advanceTimersByTimeAsync(500);
    expect(DrivableSocket.all).toHaveLength(2);
    socket().open();
    expect(socket().asked()).toHaveLength(0);
    p.arrive(bytesOf(server));
    expect(await p.seeded).toBe(true);
    expect(socket().asked()).toEqual([Y.decodeStateVector(Y.encodeStateVector(server))]);
  });
});

describe('a copy that is in before the socket opens', () => {
  it('goes in at once, and is not sent back', async () => {
    const server = board('Survey the pilings');
    const p = page();
    p.arrive(bytesOf(server));
    expect(await p.seeded).toBe(true);
    expect(p.titles()).toEqual(['Survey the pilings']);
    socket().open();
    expect(socket().asked()).toEqual([Y.decodeStateVector(Y.encodeStateVector(server))]);
    // Step 1 and the page's presence, and no update.
    expect(socket().sent).toHaveLength(2);
  });
});

describe("when the server's whole state is in", () => {
  const step2 = (doc: Y.Doc) => frame((e) => syncProtocol.writeSyncStep2(e, doc));

  it('is said once by the early copy, and not again by the sync after it', async () => {
    const server = board('Survey the pilings');
    const p = page();
    let told = 0;
    p.seed.onServerState(() => {
      told += 1;
      expect(p.titles()).toEqual(['Survey the pilings']);
    });
    // True already for what watches the doc change.
    const during: boolean[] = [];
    p.client.ydoc.on('update', () => during.push(p.seed.serverStateIn()));
    expect(p.seed.serverStateIn()).toBe(false);
    p.arrive(bytesOf(server));
    await p.seeded;
    expect(during).toEqual([true]);
    socket().open();
    socket().deliver(step2(server));
    await ticks(1);
    expect(told).toBe(1);
  });

  it('is not said by a broadcast, and is by the socket sync', async () => {
    const p = page();
    let told = 0;
    p.seed.onServerState(() => {
      told += 1;
    });
    socket().open();
    p.arrive(null);
    await p.seeded;
    const change = Y.encodeStateAsUpdate(board('Mend the net'));
    socket().deliver(frame((e) => syncProtocol.writeUpdate(e, change)));
    await ticks(1);
    // Control: the broadcast did reach the doc.
    expect(p.titles()).toEqual(['Mend the net']);
    expect([told, p.seed.serverStateIn()]).toEqual([0, false]);
    socket().deliver(step2(new Y.Doc()));
    await ticks(1);
    expect([told, p.seed.serverStateIn()]).toEqual([1, true]);
    // Asked after the fact, it answers at once.
    p.seed.onServerState(() => {
      told += 1;
    });
    expect(told).toBe(2);
  });

  it('is not said by bytes that are no doc', async () => {
    const p = page();
    p.arrive(new Uint8Array([9, 9, 9, 9]).buffer);
    await p.seeded;
    expect(p.seed.serverStateIn()).toBe(false);
  });
});

it('a page that asked for no copy does not wait', async () => {
  const seed = earlySeed(null);
  const client = connect('ws://board.test/y', undefined, seed.acceptSync);
  expect(await seed.into(client)).toBe(false);
  socket().open();
  expect(socket().asked()).toEqual([new Map()]);
  expect(seed.outcome()).toBe('none');
  client.close();
});
