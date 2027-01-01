/**
 * What a doc's page asks for before its socket: the doc's record and its Yjs
 * bytes, over plain HTTP on the connection the page already has.
 *
 * The page's head starts both as it is parsed (index.html) and leaves them on
 * one global, so they are often in hand when this bundle starts. The bytes are
 * those the doc's socket would send first, and the server decides who may have
 * them by the socket's own checks (`GET /workspaces/<ws>/docs/<id>/y?snapshot=1`).
 *
 * **A doc with a copy on this device asks for no bytes.** It paints from the
 * copy, so they would only take the link from the page's other requests. The
 * head cannot look in IndexedDB without making an empty database, so the store
 * keeps the ids of its docs in localStorage too (`keptDocs`). A wrong list
 * costs one read: a doc listed but not kept is asked for here instead, later;
 * one kept but not listed has its read dropped when the copy is found.
 */
import { api } from './doc-path.ts';
import type { EarlyBytes } from './early-copy.ts';

/** What the head left for the doc its address names. */
export interface EarlyDoc {
  /** The doc's record, or null when the read failed. */
  meta: Promise<unknown>;
  /** The doc's bytes, or null when this device says it holds a copy. */
  bytes: EarlyBytes | null;
}

/** The head's reads, once. */
export function takeEarlyDoc(win: object): EarlyDoc | null {
  const w = win as { __cwDoc?: EarlyDoc | undefined };
  const early = w.__cwDoc ?? null;
  w.__cwDoc = undefined;
  return early;
}

/** Ask for a doc's bytes now. The promise never rejects. */
export function readDocBytes(docId: string): EarlyBytes {
  const abort = new AbortController();
  const read: EarlyBytes = { doc: Promise.resolve(null), got: 0, stop: () => abort.abort() };
  const take = async (): Promise<ArrayBuffer | null> => {
    const res = await fetch(`${api(`docs/${encodeURIComponent(docId)}/y`)}?snapshot=1`, {
      signal: abort.signal,
    });
    // 204: a doc of a kind that is not read this way.
    if (res.status !== 200 || !res.body) return null;
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Blob(parts).arrayBuffer();
      parts.push(value);
      read.got = (read.got ?? 0) + value.length;
    }
  };
  read.doc = take().catch(() => null);
  return read;
}

/** Where the ids of the docs kept on this device are, for the page's head. */
const KEPT_KEY = 'cw.docCache.kept';
/** As many as the store keeps (`MAX_CACHED_DOCS`). */
const KEPT_MAX = 60;

const readKept = (): string[] => {
  const ids: unknown = JSON.parse(localStorage.getItem(KEPT_KEY) ?? '[]');
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
};
/** Storage a browser blocks throws on each use; the list is then not kept. */
const change = (next: (ids: string[]) => string[]): void => {
  try {
    const ids = readKept();
    const to = next(ids);
    if (to.join('\n') !== ids.join('\n')) localStorage.setItem(KEPT_KEY, JSON.stringify(to));
  } catch {}
};

/** The list of docs kept on this device, newest last. */
export const keptDocs = {
  add: (docId: string): void =>
    change((ids) => [...ids.filter((id) => id !== docId), docId].slice(-KEPT_MAX)),
  drop: (docId: string): void => change((ids) => ids.filter((id) => id !== docId)),
  clear: (): void => change(() => []),
};
