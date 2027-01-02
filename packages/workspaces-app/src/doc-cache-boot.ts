/**
 * The doc editor's two router hooks — read a doc's meta, open its socket —
 * with this browser's copy of the doc (doc-cache.ts) put in front of both.
 *
 * With a copy, the meta comes from it and the socket's doc is seeded from it,
 * so the editor mounts without waiting on the network; the meta is re-read in
 * the background and stored for next time. Without one, a markdown doc is
 * seeded from the bytes the page asked for over HTTP (doc-early-read.ts), so
 * its words wait for no socket; the socket opens as it would have, and brings
 * the doc itself when those bytes are late, refused or broken. Markdown docs
 * only: the code and diff surfaces are not cached.
 */
import type { AcceptSync, FeedbackClient } from '@claude-workspaces/core';
import * as decoding from 'lib0/decoding';
import * as Y from 'yjs';
import { trackDocAccess, typingAllowed } from './doc-access.ts';
import type { WhoStorage } from './doc-cache-dbs.ts';
import {
  type CachedDoc,
  type DocCacheStore,
  type DocPersistence,
  cacheIdentity,
  openDocCacheStore,
  persistDoc,
  seedFromCopy,
  serverLostHistory,
  settleCacheIdentity,
} from './doc-cache.ts';
import { type EarlyDoc, readDocBytes } from './doc-early-read.ts';
import { fallbackDocMeta, readDocMetaOrNull } from './doc-meta.ts';
import { docIdFromPathOrNull } from './doc-path.ts';
import { mountFileConflictNotice } from './doc/file-conflict-notice.ts';
import { type EarlyBytes, type EarlySeed, earlySeed } from './early-copy.ts';
import type { DocMeta } from './mount-context.ts';
import { WRITE_ACCESS_LOOKUP_MS, readSessionBody } from './signin/write-gate.ts';

interface PageEvents {
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

/** `connect` from core, as the boot calls it. */
export type DocBootConnect = (
  url: string,
  protocol?: () => string | undefined,
  acceptSync?: AcceptSync,
) => FeedbackClient;

export interface DocBootOptions {
  pathname: string;
  /** Absent in a test that passes none, which boots with no copies. */
  indexedDB?: IDBFactory | undefined;
  storage: { getItem(k: string): string | null; setItem(k: string, v: string): void };
  connect: DocBootConnect;
  page?: PageEvents;
  /** The session as the page's head asked for it, or null for none. */
  earlySession?: Promise<unknown> | null;
  /** The first doc's record and bytes, asked for the same way. */
  earlyDoc?: EarlyDoc | null;
  onCopyRefused: () => void;
}

/** The session read the page's head started (index.html), once. */
export function takeEarlySession(win: object): Promise<unknown> | null {
  const w = win as { __cwSession?: Promise<unknown> | undefined };
  const early = w.__cwSession ?? null;
  w.__cwSession = undefined;
  return early;
}

/**
 * Everything the first mount needs from the network, started together: the
 * session (asked once, shared by the write gate and the identity), the first
 * doc's meta, and its local copy. They used to run one after another, three
 * round trips before the socket opened.
 *
 * `session` is bounded once, and every reader takes this bounded answer: a
 * session that never answers is an unknown identity (null), not a page that
 * never mounts. Each reader used to start its own 4s bound in series, so a
 * stalled link waited 8s for one unanswered read.
 */
export function startDocBoot(o: DocBootOptions): {
  session: Promise<unknown>;
  docs: CachedDocs;
} {
  const store = o.indexedDB ? openDocCacheStore(o.indexedDB) : null;
  // A read that failed is asked again, as the boot always asked.
  const asked = o.earlySession
    ? o.earlySession.then((body) => body ?? readSessionBody(), readSessionBody)
    : readSessionBody();
  const session = Promise.race([
    asked,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), WRITE_ACCESS_LOOKUP_MS)),
  ]);
  const who = session.then((body) => settleCacheIdentity(cacheIdentity(body), o.storage, store));
  const firstDocId = docIdFromPathOrNull(o.pathname);
  let firstMeta = firstDocId ? readDocMetaOrNull(firstDocId, o.earlyDoc?.meta) : null;
  let firstBytes = o.earlyDoc?.bytes ?? null;
  const docs = cachedDocs({
    store,
    who,
    storage: o.storage,
    readMeta: (docId) => {
      const early = docId === firstDocId ? firstMeta : null;
      firstMeta = null;
      return early ?? readDocMetaOrNull(docId);
    },
    bytesInHand: (docId) => {
      const early = docId === firstDocId ? firstBytes : null;
      firstBytes = null;
      return early;
    },
    readBytes: readDocBytes,
    fallbackMeta: fallbackDocMeta,
    connect: o.connect,
    ...(o.page ? { page: o.page } : {}),
    onCopyRefused: o.onCopyRefused,
  });
  return { session, docs };
}

export interface CachedDocsOptions {
  store: DocCacheStore | null;
  /** The identity copies belong to, once the session has answered. */
  who: Promise<string>;
  /** Where that identity is recorded (`persistDoc`). */
  storage?: WhoStorage;
  /** Null when the server could not be read. */
  readMeta: (docId: string) => Promise<DocMeta | null>;
  /** The bytes the page's head asked for, if they are this doc's. Once. */
  bytesInHand?: (docId: string) => EarlyBytes | null;
  /** Ask for a doc's bytes now. */
  readBytes?: (docId: string) => EarlyBytes;
  /** What the router mounts when there is neither a copy nor an answer. */
  fallbackMeta: () => DocMeta;
  connect: DocBootConnect;
  page?: PageEvents;
  /**
   * The copy was refused by the server's history: remount from the server.
   * Must close this doc's client before it returns (the router's remount
   * disposes the old mount synchronously): the socket answers no more frames
   * once it is closed, and the refused one goes unanswered.
   */
  onCopyRefused: () => void;
}

export interface CachedDocs {
  fetchMeta(docId: string): Promise<DocMeta>;
  connect(docId: string, docType: string, url: string): FeedbackClient;
  /** How the first doc's words were come by, for the page's load report. */
  loadFacts(): Record<string, number | string>;
}

/**
 * How long the socket waits for bytes that keep coming, in 100 ms ticks. Past
 * it core hangs up a socket that has not synced (`SYNC_TIMEOUT_MS`, 25 s).
 */
const MAX_BYTES_TICKS = 200;

interface Found {
  copy: CachedDoc | null;
  meta: DocMeta | null;
  who: string;
  bytes: EarlyBytes | null;
}

export function cachedDocs(o: CachedDocsOptions): CachedDocs {
  const { store } = o;
  /** What `fetchMeta` found, waiting for the `connect` that follows it. */
  const pending = new Map<string, Found>();
  const live = new Map<string, DocPersistence>();
  /** Docs whose copy the server's history refused: not seeded again this page,
   *  even before the store's delete lands. */
  const refused = new Set<string>();
  /** Docs remounted because they held edits the server refused
   *  (`doc-access.ts`), and not since told they may type. Once each until
   *  then: a second refusal with no raise between would mean something on the
   *  page writes the doc by itself, and remounting again would never end. A
   *  raise clears the doc, so a later narrowing drops its words too. */
  const remounted = new Set<string>();
  const track = (client: FeedbackClient, docId: string): void => {
    const tracker = trackDocAccess(client, () => {
      // A refusal found on a raise cannot repeat (the next mount starts
      // unlocked), so only a narrowing counts against the guard.
      if (typingAllowed(tracker.current())) remounted.delete(docId);
      dropRefused(docId);
    });
    tracker.onChange((access) => {
      if (typingAllowed(access)) remounted.delete(docId);
    });
    mountFileConflictNotice(client);
  };
  const dropRefused = (docId: string): void => {
    if (remounted.has(docId)) return;
    remounted.add(docId);
    refused.add(docId);
    const kept = live.get(docId);
    if (kept) kept.abandon();
    else if (store) void store.delete(docId);
    o.onCopyRefused();
  };
  /** The first doc's steps, each ms from navigation start, and its words. */
  const steps: Record<string, number> = {};
  const step = (name: string): void => {
    if (!firstDone) steps[name] ??= Math.round(performance.now());
  };
  let firstDone = false;
  let firstCopy: (() => string) | null = null;

  /**
   * The HTTP bytes, held to the rule a kept copy is: a server that no longer
   * holds all they hold has rebuilt the doc, and the two must not mix.
   */
  const seedOf = (
    bytes: EarlyBytes | null,
    page: () => { client: FeedbackClient; kept: DocPersistence | null; server: Uint8Array | null },
  ): EarlySeed =>
    earlySeed(bytes, {
      dropIfSilent: true,
      maxTicks: MAX_BYTES_TICKS,
      put(update) {
        const { client, kept, server } = page();
        const holds = Y.encodeStateVectorFromUpdate(update);
        if (server && serverLostHistory(holds, server)) return false;
        // The socket as the origin: the server's own state is not sent back.
        Y.applyUpdate(client.ydoc, update, client.ws);
        // The vector a server that opens its sync later is judged against.
        if (!server) kept?.acceptServerState(holds);
        return true;
      },
    });

  /** Counts the docs asked for, so a read that answers after the reader has
   *  moved on starts no download for the doc they left. */
  let turns = 0;

  return {
    loadFacts: () => ({ ...steps, ...(firstCopy ? { earlyCopy: firstCopy() } : {}) }),

    async fetchMeta(docId) {
      turns += 1;
      const turn = turns;
      for (const left of pending.values()) {
        left.bytes?.stop?.();
        left.bytes = null;
      }
      const who = await o.who;
      step('msToIdentity');
      const found = store ? await store.get(docId) : null;
      step('msToDeviceRead');
      const copy =
        found && found.who === who && found.meta.docType === 'markdown' && !refused.has(docId)
          ? found
          : null;
      const fresh = o.readMeta(docId);
      const inHand = o.bytesInHand?.(docId) ?? null;
      if (copy) {
        inHand?.stop?.();
        pending.set(docId, { copy, meta: copy.meta, who, bytes: null });
        void fresh.then((meta) => {
          if (meta) live.get(docId)?.setMeta(meta);
        });
        return copy.meta;
      }
      const meta = await fresh;
      step('msToMeta');
      // A doc the server's history refused starts from the socket alone.
      const wanted =
        turn === turns && store !== null && meta?.docType === 'markdown' && !refused.has(docId);
      const bytes = wanted ? (inHand ?? o.readBytes?.(docId) ?? null) : null;
      if (!bytes) inHand?.stop?.();
      pending.set(docId, { copy: null, meta, who, bytes });
      return meta ?? o.fallbackMeta();
    },

    connect(docId, docType, url) {
      const found = pending.get(docId);
      pending.delete(docId);
      const first = !firstDone;
      firstDone = true;
      if (!store || !found || docType !== 'markdown' || !found.meta) {
        const client = o.connect(url);
        track(client, docId);
        return client;
      }
      let persistence: DocPersistence | null = null;
      let server: Uint8Array | null = null;
      const { bytes } = found;
      const seed = seedOf(bytes, () => ({ client, kept: persistence, server }));
      if (first) firstCopy = () => (found.copy ? 'device' : seed.outcome());
      const client = o.connect(url, undefined, (frame) => {
        const sv = serverStateVectorOf(frame);
        if (sv) server = sv;
        if (!sv || !persistence || persistence.acceptServerState(sv)) {
          return seed.acceptSync(frame);
        }
        refused.add(docId);
        o.onCopyRefused();
        return false;
      });
      if (found.copy) seedFromCopy(client.ydoc, found.copy);
      track(client, docId);
      persistence = persistDoc({
        ydoc: client.ydoc,
        docId,
        who: found.who,
        meta: found.meta,
        store,
        seededFrom: found.copy,
        whole: seed.serverStateIn,
        ...(o.storage ? { storage: o.storage } : {}),
        ...(o.page ? { page: o.page } : {}),
      });
      const mine = persistence;
      live.set(docId, mine);
      client.ydoc.once('destroy', () => {
        if (live.get(docId) === mine) live.delete(docId);
      });
      if (found.copy) return readyFromCopy(client);
      if (!bytes) return client;
      client.ydoc.once('destroy', seed.drop);
      void seed.into(client);
      return readyFromSeed(client, seed);
    },
  };
}

/** The SYNC message kind, and its step-1 sub-kind, from y-protocols. */
const MSG_SYNC = 0;
const SYNC_STEP_1 = 0;

/**
 * The server's state vector, when `frame` is the server opening a sync (step
 * 1); null for any other frame, or one that does not parse.
 */
export function serverStateVectorOf(frame: Uint8Array): Uint8Array | null {
  try {
    const dec = decoding.createDecoder(frame);
    if (decoding.readVarUint(dec) !== MSG_SYNC) return null;
    if (decoding.readVarUint(dec) !== SYNC_STEP_1) return null;
    return decoding.readVarUint8Array(dec);
  } catch {
    return null;
  }
}

/**
 * The client, with `onReady` answered at once. Every mount hook that waits on
 * it (the doc label, the comment list, a `?thread=` reveal) waits for the
 * doc's content to be there, and a seeded doc's content is there before any
 * socket opens. Offline the server's first sync never comes, and without this
 * the page showed the prose with no label and no comments.
 */
function readyFromCopy(client: FeedbackClient): FeedbackClient {
  return Object.create(client, {
    onReady: { value: (cb: () => void) => cb() },
  }) as FeedbackClient;
}

/** The client, with `onReady` answered once the doc's content is in, from the
 *  HTTP bytes or the socket, whichever is first. */
function readyFromSeed(client: FeedbackClient, seed: EarlySeed): FeedbackClient {
  return Object.create(client, {
    onReady: {
      value: (cb: () => void) => {
        let told = false;
        const once = (): void => {
          if (told) return;
          told = true;
          cb();
        };
        seed.onServerState(once);
        client.onReady(once);
      },
    },
  }) as FeedbackClient;
}
