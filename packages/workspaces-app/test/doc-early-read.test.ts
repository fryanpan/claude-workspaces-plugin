/**
 * A doc with no copy on this device, seeded from the bytes its page asked for
 * over HTTP (doc-early-read.ts), and what the socket then does.
 *
 * Driven through the router's two hooks and the real client (`connect` in
 * core) on a stand-in WebSocket that keeps every frame sent.
 */
import { connect } from '@claude-workspaces/core';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { type CachedDocsOptions, cachedDocs } from '../src/doc-cache-boot.ts';
import type { CachedDoc, DocCacheStore } from '../src/doc-cache.ts';
import { keptDocs } from '../src/doc-early-read.ts';
import type { EarlyBytes } from '../src/early-copy.ts';
import type { DocMeta } from '../src/mount-context.ts';

class DrivableSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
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
}

const META = { docType: 'markdown', sourceUrl: '/x.md', workspaceId: 'w-1' } as unknown as DocMeta;

/** A server's doc, answering a client's frames as the real one does. */
function serverDoc(text: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return doc;
}
const textOf = (doc: Y.Doc): string => doc.getText('t').toString();
const bytesOf = (doc: Y.Doc): ArrayBuffer => new Uint8Array(Y.encodeStateAsUpdate(doc)).buffer;

/** The server opens the sync, and answers everything the page has sent. */
function serve(socket: DrivableSocket, server: Y.Doc): void {
  greet(socket, server);
  answer(socket, server);
}
function greet(socket: DrivableSocket, server: Y.Doc): void {
  const hello = encoding.createEncoder();
  encoding.writeVarUint(hello, 0);
  syncProtocol.writeSyncStep1(hello, server);
  socket.deliver(encoding.toUint8Array(hello));
}
function answer(socket: DrivableSocket, server: Y.Doc): void {
  for (const frame of socket.sent.splice(0)) {
    const dec = decoding.createDecoder(frame);
    if (decoding.readVarUint(dec) !== 0) continue;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.readSyncMessage(dec, enc, server, socket);
    if (encoding.length(enc) > 1) socket.deliver(encoding.toUint8Array(enc));
  }
}

/** Bytes the test hands over when it likes. */
function bytesOnTheWay() {
  let arrive: (b: ArrayBuffer | null) => void = () => {};
  const read: EarlyBytes & { got: number } = {
    doc: new Promise((resolve) => {
      arrive = resolve;
    }),
    got: 0,
    stop: vi.fn(() => arrive(null)),
  };
  return { read, arrive: (b: ArrayBuffer | null) => arrive(b) };
}
const inHand = (doc: Y.Doc): EarlyBytes => ({
  doc: Promise.resolve(bytesOf(doc)),
  got: 1,
  stop: vi.fn(),
});

function storeWith(copies: Record<string, CachedDoc> = {}) {
  const kept = new Map(Object.entries(copies));
  const store: DocCacheStore = {
    get: async (id) => kept.get(id) ?? null,
    put: async (id, d) => void kept.set(id, d),
    append: () => {},
    flush: () => {},
    delete: async (id) => void kept.delete(id),
    clear: async () => kept.clear(),
  };
  return { store, kept };
}

const open: Array<{ close(): void; ydoc: Y.Doc }> = [];
async function mount(over: Partial<CachedDocsOptions> & { docType?: string } = {}) {
  const refused = vi.fn();
  const docs = cachedDocs({
    store: storeWith().store,
    who: Promise.resolve('anon'),
    readMeta: async () => META,
    fallbackMeta: () => META,
    connect,
    onCopyRefused: refused,
    ...over,
  });
  const meta = await docs.fetchMeta('d-tide');
  const client = docs.connect('d-tide', over.docType ?? meta.docType, 'ws://docs.test/y');
  open.push(client);
  const ready = vi.fn();
  client.onReady(ready);
  await settled();
  const socket = DrivableSocket.all.at(-1);
  if (!socket) throw new Error('no socket was opened');
  return { docs, client, socket, ready, refused, text: () => textOf(client.ydoc) };
}
/** Every promise already answered has been heard. */
const settled = () => vi.advanceTimersByTimeAsync(0);

const RealSocket = globalThis.WebSocket;
beforeEach(() => {
  vi.useFakeTimers();
  DrivableSocket.all = [];
  (globalThis as { WebSocket: unknown }).WebSocket = DrivableSocket;
});
afterEach(() => {
  for (const c of open.splice(0)) c.close();
  vi.useRealTimers();
  globalThis.WebSocket = RealSocket;
});

describe('a doc whose bytes are in before its socket opens', () => {
  it('has its words and is ready, then is sent only what changed', async () => {
    const server = serverDoc('High water at noon.');
    const m = await mount({ bytesInHand: () => inHand(server) });
    expect(m.text()).toBe('High water at noon.');
    expect(m.ready).toHaveBeenCalledTimes(1);
    expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'used' });

    server.getText('t').insert(0, 'Today: ');
    m.socket.open();
    serve(m.socket, server);
    expect(m.text()).toBe('Today: High water at noon.');
    expect(m.ready).toHaveBeenCalledTimes(1);
    expect(m.refused).not.toHaveBeenCalled();
  });

  it('keeps words typed before the socket opens, on this device and on the server', async () => {
    const server = serverDoc('High water at noon.');
    const { store, kept } = storeWith();
    const m = await mount({ store, bytesInHand: () => inHand(server) });
    m.client.ydoc.getText('t').insert(0, 'Alice: ');
    await settled();
    const copy = new Y.Doc();
    Y.applyUpdate(copy, kept.get('d-tide')?.state ?? new Uint8Array([0, 0]));
    expect(textOf(copy)).toBe('Alice: High water at noon.');

    m.socket.open();
    serve(m.socket, server);
    answer(m.socket, server);
    expect(textOf(server)).toBe('Alice: High water at noon.');
  });

  it('goes the way a refused copy goes when the server has since rebuilt the doc', async () => {
    const early = serverDoc('High water at noon.');
    const readBytes = vi.fn(() => inHand(early));
    const m = await mount({ readBytes });
    expect(readBytes).toHaveBeenCalledTimes(1);
    m.socket.open();
    const rebuilt = serverDoc('High water at noon.');
    m.socket.sent = [];
    serve(m.socket, rebuilt);
    expect(m.refused).toHaveBeenCalledTimes(1);
    expect(textOf(rebuilt)).toBe('High water at noon.');

    // The mount that follows takes no early bytes: the socket decides.
    await m.docs.fetchMeta('d-tide');
    const again = m.docs.connect('d-tide', 'markdown', 'ws://docs.test/y');
    open.push(again);
    await settled();
    expect(readBytes).toHaveBeenCalledTimes(1);
    expect(textOf(again.ydoc)).toBe('');
  });
});

describe('a socket that opens first', () => {
  it('drops a read none of which has come, and brings the doc itself', async () => {
    const server = serverDoc('High water at noon.');
    const { read } = bytesOnTheWay();
    const m = await mount({ bytesInHand: () => read });
    expect(m.ready).not.toHaveBeenCalled();
    m.socket.open();
    expect(read.stop).toHaveBeenCalled();
    serve(m.socket, server);
    await settled();
    expect(m.text()).toBe('High water at noon.');
    expect(m.ready).toHaveBeenCalledTimes(1);
    expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'late' });
  });

  it('waits for a read already arriving, so the doc is not sent twice', async () => {
    const server = serverDoc('High water at noon.');
    const { read, arrive } = bytesOnTheWay();
    read.got = 10;
    const m = await mount({ bytesInHand: () => read });
    m.socket.open();
    expect(m.socket.sent).toEqual([]);
    arrive(bytesOf(server));
    await settled();
    expect(m.text()).toBe('High water at noon.');
    const before = m.socket.sent.length;
    expect(before).toBeGreaterThan(0);
    serve(m.socket, server);
    expect(m.text()).toBe('High water at noon.');
    expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'used' });
  });

  it('goes on without a read that stops half way', async () => {
    const server = serverDoc('High water at noon.');
    const { read } = bytesOnTheWay();
    read.got = 10;
    const m = await mount({ bytesInHand: () => read });
    m.socket.open();
    await vi.advanceTimersByTimeAsync(1_000);
    serve(m.socket, server);
    await settled();
    expect(m.text()).toBe('High water at noon.');
    expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'stalled' });
  });

  it('never mixes in bytes the server it has met does not hold', async () => {
    const { read, arrive } = bytesOnTheWay();
    read.got = 10;
    const m = await mount({ bytesInHand: () => read });
    m.socket.open();
    const rebuilt = serverDoc('High water at noon.');
    serve(m.socket, rebuilt);
    arrive(bytesOf(serverDoc('High water at noon.')));
    await settled();
    answer(m.socket, rebuilt);
    expect(m.text()).toBe('High water at noon.');
    expect(m.refused).not.toHaveBeenCalled();
    expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'failed' });
  });
});

it.each([
  ['refused', null],
  ['not a doc at all', new Uint8Array([60, 104, 116, 109, 108, 62]).buffer],
])('a read that was %s leaves the doc to the socket', async (_what, body) => {
  const server = serverDoc('High water at noon.');
  const m = await mount({ bytesInHand: () => ({ doc: Promise.resolve(body), got: 6 }) });
  expect(m.ready).not.toHaveBeenCalled();
  m.socket.open();
  serve(m.socket, server);
  await settled();
  expect(m.text()).toBe('High water at noon.');
  expect(m.ready).toHaveBeenCalledTimes(1);
  expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'failed' });
});

describe('which docs ask', () => {
  it('a doc opened from inside the page asks for its own bytes', async () => {
    const readBytes = vi.fn(() => inHand(serverDoc('The ferry leaves on the hour.')));
    const m = await mount({ readBytes });
    expect(readBytes).toHaveBeenCalledWith('d-tide');
    expect(m.text()).toBe('The ferry leaves on the hour.');
  });

  it('a code file does not', async () => {
    const readBytes = vi.fn(() => inHand(serverDoc('')));
    await mount({ readBytes, readMeta: async () => ({ ...META, docType: 'code' }) });
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('a doc kept on this device drops the read and paints its copy', async () => {
    const mine = serverDoc('High water at noon.');
    const copy: CachedDoc = {
      who: 'anon',
      state: Y.encodeStateAsUpdate(mine),
      serverStateVector: Y.encodeStateVector(mine),
      meta: META,
      savedAt: 0,
    };
    const { read } = bytesOnTheWay();
    const readBytes = vi.fn(() => read);
    const { store } = storeWith({ 'd-tide': copy });
    const m = await mount({ store, readBytes, bytesInHand: () => read });
    expect(read.stop).toHaveBeenCalled();
    expect(readBytes).not.toHaveBeenCalled();
    expect(m.text()).toBe('High water at noon.');
    expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'device' });
  });

  it('nothing is put in a doc before the session has said who is reading', async () => {
    let answer: (who: string) => void = () => {};
    const mounted = mount({
      who: new Promise((resolve) => {
        answer = resolve;
      }),
      bytesInHand: () => inHand(serverDoc('High water at noon.')),
    });
    await settled();
    expect(DrivableSocket.all).toHaveLength(0);
    answer('user:known-alice');
    expect((await mounted).text()).toBe('High water at noon.');
  });
});

describe('a reader who leaves while the doc is still coming', () => {
  /** A router's boot whose records the test answers by hand. */
  function slowRecords(readBytes: (docId: string) => EarlyBytes) {
    const answers = new Map<string, () => void>();
    const docs = cachedDocs({
      store: storeWith().store,
      who: Promise.resolve('anon'),
      readMeta: (docId) => new Promise((resolve) => answers.set(docId, () => resolve(META))),
      readBytes,
      fallbackMeta: () => META,
      connect,
      onCopyRefused: () => {},
    });
    return { docs, answer: (docId: string) => answers.get(docId)?.() };
  }

  it('starts no read for a doc left before its record came', async () => {
    const readBytes = vi.fn((_docId: string) => inHand(serverDoc('High water at noon.')));
    const { docs, answer: record } = slowRecords(readBytes);
    const left = docs.fetchMeta('d-tide');
    const next = docs.fetchMeta('d-ferry');
    await settled();
    record('d-tide');
    await left;
    record('d-ferry');
    await next;
    expect(readBytes.mock.calls).toEqual([['d-ferry']]);
  });

  it('stops a read no mount took', async () => {
    const { read } = bytesOnTheWay();
    const { docs, answer: record } = slowRecords(() => read);
    const left = docs.fetchMeta('d-tide');
    await settled();
    record('d-tide');
    await left;
    expect(read.stop).not.toHaveBeenCalled();
    void docs.fetchMeta('d-ferry');
    expect(read.stop).toHaveBeenCalled();
  });

  it('keeps no copy of a doc whose words had not come, so the next open asks again', async () => {
    const server = serverDoc('High water at noon.');
    const { read } = bytesOnTheWay();
    read.got = 10;
    const { store, kept } = storeWith();
    const m = await mount({ store, bytesInHand: () => read });
    m.socket.open();
    greet(m.socket, server);
    m.client.close();
    m.client.ydoc.destroy();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(kept.size).toBe(0);
  });

  it('keeps the copy once the words are in', async () => {
    const server = serverDoc('High water at noon.');
    const { read, arrive } = bytesOnTheWay();
    read.got = 10;
    const { store, kept } = storeWith();
    const m = await mount({ store, bytesInHand: () => read });
    m.socket.open();
    greet(m.socket, server);
    arrive(bytesOf(server));
    await settled();
    answer(m.socket, server);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.docs.loadFacts()).toMatchObject({ earlyCopy: 'used' });
    const copy = new Y.Doc();
    Y.applyUpdate(copy, kept.get('d-tide')?.state ?? new Uint8Array([0, 0]));
    expect(textOf(copy)).toBe('High water at noon.');
  });

  it('puts nothing in a doc that is closed, and tells nobody', async () => {
    let arrive: (b: ArrayBuffer) => void = () => {};
    // Every byte had come, so stopping the read changes nothing.
    const read: EarlyBytes = { doc: new Promise((r) => (arrive = r)), got: 10, stop: () => {} };
    const { store, kept } = storeWith();
    const m = await mount({ store, bytesInHand: () => read });
    m.client.close();
    m.client.ydoc.destroy();
    arrive(bytesOf(serverDoc('High water at noon.')));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.text()).toBe('');
    expect(m.ready).not.toHaveBeenCalled();
    expect(kept.size).toBe(0);
  });
});

describe('the list of docs kept on this device', () => {
  const ids = (): string[] => JSON.parse(localStorage.getItem('cw.docCache.kept') ?? '[]');
  beforeEach(() => localStorage.clear());

  it('holds each doc once, the last kept at the end, and lets one go', () => {
    for (const id of ['tide', 'ferry', 'tide']) keptDocs.add(id);
    expect(ids()).toEqual(['ferry', 'tide']);
    keptDocs.drop('ferry');
    expect(ids()).toEqual(['tide']);
    keptDocs.clear();
    expect(ids()).toEqual([]);
  });

  it('forgets the oldest past sixty', () => {
    for (let i = 0; i < 62; i++) keptDocs.add(`d-${i}`);
    expect(ids()).toHaveLength(60);
    expect(ids()[0]).toBe('d-2');
  });

  it('starts over from a value it cannot use', () => {
    localStorage.setItem('cw.docCache.kept', '{"tide":1}');
    keptDocs.add('ferry');
    expect(ids()).toEqual(['ferry']);
  });
});
