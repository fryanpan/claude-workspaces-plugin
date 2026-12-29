/**
 * The y-websocket framing, driven directly.
 *
 * Everything here runs against a real `Y.Doc` and a real `Awareness` with fake
 * sockets, over the real collab core, because the properties worth holding are about what arrives on the
 * wire and what lands in the doc — not about how the server is wired to Bun.
 *
 * Three of them have each been a live defect: a broadcast that skipped the
 * wrong peer (so B's edits never reached A), a disconnect that removed EVERY
 * peer's awareness rather than the leaving socket's, and a read-only socket
 * that could still write. None is reachable through an HTTP route, so a route
 * test cannot hold any of them.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { YKey } from '@claude-workspaces/core';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import type { FeedbackWs, LiveDoc } from '../src/doc-store.ts';
import {
  MSG_AWARENESS,
  MSG_SYNC,
  onClose as closeOn,
  onMessage as messageOn,
  onOpen as openOn,
} from '../src/yjs-protocol.ts';
import { coreOf } from './live-core.ts';

/** The three handlers, each over the core that serves the doc. */
const onOpen = (r: LiveDoc, ws: FeedbackWs) => openOn(r, ws, coreOf(r));
const onMessage = (r: LiveDoc, ws: FeedbackWs, data: Uint8Array) =>
  messageOn(r, ws, data, coreOf(r));
const onClose = (r: LiveDoc, ws: FeedbackWs) => closeOn(ws, coreOf(r));

/** Everything created in a test, torn down after it. Awareness starts a 3s
 *  interval in its constructor, so leaking one keeps the runner alive. */
const opened: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (opened.length > 0) opened.pop()?.destroy();
});

function doc(): LiveDoc {
  const ydoc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(ydoc);
  opened.push({
    destroy: () => {
      awareness.destroy();
      ydoc.destroy();
    },
  });
  return {
    docId: 'd-1',
    ydoc,
    awareness,
    peekAwareness: () => awareness,
    conns: new Set<FeedbackWs>(),
  } as unknown as LiveDoc;
}

/** A socket that records every frame it was handed. */
function socket(opts: { readOnly?: boolean; presenceOnly?: boolean; failSend?: boolean } = {}) {
  const sent: Uint8Array[] = [];
  const closed: number[] = [];
  const ws = {
    data: {
      docId: 'd-1',
      readOnly: opts.readOnly === true,
      presenceOnly: opts.presenceOnly === true,
    },
    sendBinary: (payload: Uint8Array) => {
      if (opts.failSend) throw new Error('socket closed');
      sent.push(payload.slice());
    },
    close: (code: number) => closed.push(code),
  } as unknown as FeedbackWs;
  return { ws, sent, closed };
}

/**
 * The REMOTE peers in a doc.
 *
 * `new Awareness(ydoc)` gives itself a local state, so a doc always carries
 * one entry of its own — the server's — and every joiner is told about it.
 * That is production's shape (`DocStore.createAwareness` constructs it the
 * same way and only clears the library's timer), so the fake keeps it and the
 * assertions subtract it rather than pretending docs start empty.
 */
const peers = (r: LiveDoc) =>
  [...r.awareness.getStates().keys()].filter((id) => id !== r.awareness.clientID).sort();

/** Decode an awareness frame the way a browser would, and say who it names. */
function peersIn(frame: Uint8Array, exclude: number): number[] {
  const dec = decoding.createDecoder(frame);
  decoding.readVarUint(dec);
  const payload = decoding.readVarUint8Array(dec);
  const doc = new Y.Doc();
  const mirror = new awarenessProtocol.Awareness(doc);
  awarenessProtocol.applyAwarenessUpdate(mirror, payload, null);
  const ids = [...mirror.getStates().keys()].filter(
    (id) => id !== mirror.clientID && id !== exclude,
  );
  mirror.destroy();
  doc.destroy();
  return ids.sort();
}

/** The message kind byte at the head of a frame. */
const kindOf = (frame: Uint8Array) => decoding.readVarUint(decoding.createDecoder(frame));

/** The sync sub-kind, after the leading MSG_SYNC. */
function syncStepOf(frame: Uint8Array): number {
  const dec = decoding.createDecoder(frame);
  decoding.readVarUint(dec);
  return decoding.readVarUint(dec);
}

/** A client-side doc carrying `text`, and the update frame that ships it. */
function updateFrame(text: string): Uint8Array {
  const client = new Y.Doc();
  client.getText('t').insert(0, text);
  const update = Y.encodeStateAsUpdate(client);
  client.destroy();
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  syncProtocol.writeUpdate(enc, update);
  return encoding.toUint8Array(enc);
}

/** A sync step 1 frame — the read half of the protocol. */
function step1Frame(): Uint8Array {
  const client = new Y.Doc();
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  syncProtocol.writeSyncStep1(enc, client);
  client.destroy();
  return encoding.toUint8Array(enc);
}

/** An awareness frame announcing one client id. */
function awarenessFrame(clientId: number, name: string): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  const aw = new awarenessProtocol.Awareness(doc);
  aw.setLocalStateField('user', { name });
  const payload = awarenessProtocol.encodeAwarenessUpdate(aw, [clientId]);
  aw.destroy();
  doc.destroy();
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_AWARENESS);
  encoding.writeVarUint8Array(enc, payload);
  return encoding.toUint8Array(enc);
}

describe('onOpen', () => {
  it('joins the doc and opens with sync step 1 — the server asking what it is missing', () => {
    const r = doc();
    const a = socket();
    onOpen(r, a.ws);
    expect(r.conns.has(a.ws)).toBe(true);
    expect(kindOf(a.sent[0] as Uint8Array)).toBe(MSG_SYNC);
    expect(syncStepOf(a.sent[0] as Uint8Array)).toBe(syncProtocol.messageYjsSyncStep1);
  });

  it('tells a joiner who is already in the doc', () => {
    // Presence has to arrive on connect, not on the next keystroke: a second
    // tab that learned about nobody shows an empty strip until somebody moves.
    const r = doc();
    const first = socket();
    onOpen(r, first.ws);
    onMessage(r, first.ws, awarenessFrame(4242, 'Alice'));

    const joiner = socket();
    onOpen(r, joiner.ws);
    expect(joiner.sent.map((f) => kindOf(f))).toEqual([MSG_SYNC, MSG_AWARENESS]);
    expect(peersIn(joiner.sent[1] as Uint8Array, r.awareness.clientID)).toEqual([4242]);
  });
});

describe('onMessage — sync', () => {
  it('applies an update from a writable socket', () => {
    const r = doc();
    const a = socket();
    onOpen(r, a.ws);
    onMessage(r, a.ws, updateFrame('hello'));
    expect(r.ydoc.getText('t').toString()).toBe('hello');
  });

  it('broadcasts an update to every OTHER connection, never back to its origin', () => {
    // The defect this holds: registering one handler per connection skipped
    // the wrong peer, so updates originating from B never reached A.
    const r = doc();
    const a = socket();
    const b = socket();
    const c = socket();
    for (const s of [a, b, c]) onOpen(r, s.ws);
    const before = { a: a.sent.length, b: b.sent.length, c: c.sent.length };
    onMessage(r, a.ws, updateFrame('hello'));
    expect(b.sent.length).toBe(before.b + 1);
    expect(c.sent.length).toBe(before.c + 1);
    // Nothing at all goes back to the sender: an update needs no reply, and
    // an echo of its own edit is the shape the wrong-peer bug had.
    expect(a.sent.length).toBe(before.a);
    expect(b.sent.slice(before.b).map((f) => kindOf(f))).toEqual([MSG_SYNC]);
    // And the broadcast really carried the edit: a fresh doc fed the frame
    // ends up with the same text.
    const mirror = new Y.Doc();
    const dec = decoding.createDecoder(b.sent[before.b] as Uint8Array);
    decoding.readVarUint(dec);
    syncProtocol.readSyncMessage(dec, encoding.createEncoder(), mirror, null);
    expect(mirror.getText('t').toString()).toBe('hello');
    mirror.destroy();
  });

  it('a peer whose socket has died does not stop the broadcast reaching the others', () => {
    const r = doc();
    const a = socket();
    const dead = socket({ failSend: true });
    const c = socket();
    onOpen(r, a.ws);
    // `dead` throws on its first presence frame; the room still holds it.
    expect(() => onOpen(r, dead.ws)).toThrow();
    onOpen(r, c.ws);
    const before = c.sent.length;
    onMessage(r, a.ws, updateFrame('hello'));
    expect(c.sent.length).toBe(before + 1);
  });
});

describe('onMessage — a read-only socket may read and may not write', () => {
  it('answers step 1, so a view-only client still loads the doc', () => {
    const r = doc();
    r.ydoc.getText('t').insert(0, 'server side');
    const viewer = socket({ readOnly: true });
    onOpen(r, viewer.ws);
    const before = viewer.sent.length;
    onMessage(r, viewer.ws, step1Frame());
    expect(viewer.sent.length).toBe(before + 1);
    const reply = viewer.sent[before] as Uint8Array;
    expect(syncStepOf(reply)).toBe(syncProtocol.messageYjsSyncStep2);
    // And the reply carries the content, not an empty step 2.
    const mirror = new Y.Doc();
    const dec = decoding.createDecoder(reply);
    decoding.readVarUint(dec);
    syncProtocol.readSyncMessage(dec, encoding.createEncoder(), mirror, null);
    expect(mirror.getText('t').toString()).toBe('server side');
    mirror.destroy();
  });

  it('drops an update, leaving the doc exactly as it was', () => {
    const r = doc();
    r.ydoc.getText('t').insert(0, 'server side');
    const viewer = socket({ readOnly: true });
    onOpen(r, viewer.ws);
    const before = viewer.sent.length;
    onMessage(r, viewer.ws, updateFrame('vandalism'));
    expect(r.ydoc.getText('t').toString()).toBe('server side');
    // Dropped in silence: no frame goes back for a write that was refused.
    expect(viewer.sent.length).toBe(before);
  });

  it('the SAME frame does land when the socket may write — the control on the two tests above', () => {
    const r = doc();
    r.ydoc.getText('t').insert(0, 'server side');
    const writer = socket();
    onOpen(r, writer.ws);
    onMessage(r, writer.ws, updateFrame('vandalism'));
    expect(r.ydoc.getText('t').toString()).not.toBe('server side');
  });
});

describe('a presence-only socket', () => {
  it('is answered with an empty doc, whatever the board doc holds', () => {
    const r = doc();
    r.ydoc.getText('t').insert(0, 'server side');
    const s = socket({ presenceOnly: true });
    onOpen(r, s.ws);
    onMessage(r, s.ws, step1Frame());
    r.ydoc.getText('t').insert(0, 'more ');
    const syncs = s.sent.filter((f) => kindOf(f) === MSG_SYNC);
    expect(syncs.map(syncStepOf)).toEqual([
      syncProtocol.messageYjsSyncStep1,
      syncProtocol.messageYjsSyncStep2,
    ]);
    const mirror = new Y.Doc();
    for (const frame of syncs) {
      const dec = decoding.createDecoder(frame);
      decoding.readVarUint(dec);
      syncProtocol.readSyncMessage(dec, encoding.createEncoder(), mirror, null);
    }
    expect(Y.encodeStateAsUpdate(mirror)).toEqual(Y.encodeStateAsUpdate(new Y.Doc()));
    mirror.destroy();
  });

  it('writes to neither the board doc nor another presence-only socket', () => {
    const r = doc();
    const a = socket({ presenceOnly: true });
    const b = socket({ presenceOnly: true });
    onOpen(r, a.ws);
    onOpen(r, b.ws);
    const before = b.sent.length;
    onMessage(r, a.ws, updateFrame('vandalism'));
    expect(r.ydoc.getText('t').toString()).toBe('');
    expect(b.sent.length).toBe(before);
    onMessage(r, b.ws, step1Frame());
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    expect([...(b.sent.at(-1) ?? [])].slice(-empty.length)).toEqual([...empty]);
  });
});

describe('a socket the core refuses', () => {
  it('is closed at once, sent nothing and kept in no list', () => {
    const r = doc();
    const s = socket();
    const refusing = { open: () => false, receive: () => {}, close: () => {} };
    openOn(r, s.ws, refusing);
    expect(s.closed).toEqual([1011]);
    expect(s.sent).toEqual([]);
    expect(r.conns.has(s.ws)).toBe(false);
    expect(() => closeOn(s.ws, refusing)).not.toThrow();
  });
});

describe('onMessage — awareness', () => {
  it('applies a peer’s presence into the doc, under the name the server set', () => {
    const r = doc();
    const a = socket();
    onOpen(r, a.ws);
    onMessage(r, a.ws, awarenessFrame(4242, 'Alice'));
    // A socket its upgrade stamped nothing on is a guest, whatever it typed.
    const user = (r.awareness.getStates().get(4242) as { user?: { id?: string; kind?: string } })
      .user;
    expect(user?.kind).toBe('guest');
    expect(user?.id).toMatch(/^guest-/);
  });

  it('broadcasts presence to the other peers but not to its origin', () => {
    const r = doc();
    const a = socket();
    const b = socket();
    onOpen(r, a.ws);
    onOpen(r, b.ws);
    const before = { a: a.sent.length, b: b.sent.length };
    onMessage(r, a.ws, awarenessFrame(4242, 'Alice'));
    expect(a.sent.length).toBe(before.a);
    expect(b.sent.slice(before.b).map((f) => kindOf(f))).toEqual([MSG_AWARENESS]);
  });
});

describe('onClose', () => {
  it('removes only the leaving socket’s peers, and leaves everyone else present', () => {
    // The defect: a disconnect used to clear every peer's awareness, so one
    // person closing a tab emptied the presence strip for the whole doc.
    const r = doc();
    const a = socket();
    const b = socket();
    onOpen(r, a.ws);
    onOpen(r, b.ws);
    onMessage(r, a.ws, awarenessFrame(111, 'Alice'));
    onMessage(r, b.ws, awarenessFrame(222, 'Bo'));
    expect(peers(r)).toEqual([111, 222]);

    onClose(r, a.ws);
    expect(peers(r)).toEqual([222]);
    expect(r.conns.has(a.ws)).toBe(false);
    expect(r.conns.has(b.ws)).toBe(true);
  });

  it('is safe on a socket that never opened', () => {
    const stray = socket();
    expect(() => onClose(doc(), stray.ws)).not.toThrow();
  });
});

describe('a frame the server cannot make sense of', () => {
  it('ignores an unknown message kind instead of throwing', () => {
    const r = doc();
    const a = socket();
    onOpen(r, a.ws);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 99);
    const before = a.sent.length;
    expect(() => onMessage(r, a.ws, encoding.toUint8Array(enc))).not.toThrow();
    expect(a.sent.length).toBe(before);
  });

  it('swallows a malformed sync frame rather than taking the socket down', () => {
    const r = doc();
    const a = socket();
    onOpen(r, a.ws);
    r.ydoc.getText('t').insert(0, 'intact');
    expect(() => onMessage(r, a.ws, new Uint8Array([MSG_SYNC, 200, 200, 200]))).not.toThrow();
    expect(r.ydoc.getText('t').toString()).toBe('intact');
  });
});

describe('an agent socket while a comment is held', () => {
  /** An agent's socket that records its frames and how it was closed. */
  function agentSocket() {
    const sent: Uint8Array[] = [];
    const closed: number[] = [];
    const ws = {
      data: { docId: 'd-1', agent: true },
      sendBinary: (payload: Uint8Array) => sent.push(payload.slice()),
      close: (code: number) => closed.push(code),
    } as unknown as FeedbackWs;
    return { ws, sent, closed };
  }
  const step1 = () => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, new Y.Doc());
    return encoding.toUint8Array(enc);
  };

  it('is hung up on open, before any frame, when the doc already holds one', () => {
    const r = doc();
    r.ydoc.getMap(YKey.heldThreads).set('th-1', 'Riverbend asks for a bigger map');
    const agent = agentSocket();
    onOpen(r, agent.ws);
    expect(agent.closed).toEqual([4403]);
    expect(agent.sent).toEqual([]);
    expect(r.conns.has(agent.ws)).toBe(false);
  });

  it('syncs like any page while none is held', () => {
    const r = doc();
    r.ydoc.getText('t').insert(0, 'server side');
    const agent = agentSocket();
    onOpen(r, agent.ws);
    onMessage(r, agent.ws, step1());
    const mirror = new Y.Doc();
    for (const frame of agent.sent.filter((f) => kindOf(f) === MSG_SYNC)) {
      const dec = decoding.createDecoder(frame);
      decoding.readVarUint(dec);
      syncProtocol.readSyncMessage(dec, encoding.createEncoder(), mirror, null);
    }
    expect(mirror.getText('t').toString()).toBe('server side');
    mirror.destroy();
    onMessage(r, agent.ws, updateFrame('from the agent '));
    expect(r.ydoc.getText('t').toString()).toContain('from the agent');
    expect(agent.closed).toEqual([]);
  });

  it('is hung up when a comment is held, and is not sent it', () => {
    const r = doc();
    const agent = agentSocket();
    const person = socket();
    onOpen(r, agent.ws);
    onOpen(r, person.ws);
    const before = { agent: agent.sent.length, person: person.sent.length };
    r.ydoc.getMap(YKey.heldThreads).set('th-1', 'Riverbend asks for a bigger map');
    expect(agent.closed).toEqual([4403]);
    expect(agent.sent.length).toBe(before.agent);
    // CONTROL: the same change reaches a person's socket.
    expect(person.sent.length).toBe(before.person + 1);
    expect(person.closed).toEqual([]);
  });

  it('is hung up instead of answered when it asks to sync while one is held', () => {
    const r = doc();
    const agent = agentSocket();
    onOpen(r, agent.ws);
    expect(agent.closed).toEqual([]);
    // Held by a change the room does not send this socket (its own origin).
    r.ydoc.transact(() => r.ydoc.getMap(YKey.heldThreads).set('th-1', 'held'), agent.ws);
    const before = agent.sent.length;
    onMessage(r, agent.ws, step1());
    expect(agent.closed).toEqual([4403]);
    expect(agent.sent.length).toBe(before);
  });

  it('CONTROL: a person’s socket opens and is answered while one is held', () => {
    const r = doc();
    r.ydoc.getMap(YKey.heldThreads).set('th-1', 'held');
    const person = socket();
    onOpen(r, person.ws);
    const before = person.sent.length;
    expect(before).toBeGreaterThan(0);
    onMessage(r, person.ws, step1());
    expect(person.sent.length).toBeGreaterThan(before);
  });
});
