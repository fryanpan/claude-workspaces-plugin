/**
 * What the Yjs docs in memory hold, for the memory line (`held-sizes.ts`).
 *
 * Reads counts Yjs already keeps: one array length per client id a doc has
 * seen, so a doc with a long history costs its clients, not its edits.
 *
 * `pending` and `cleanups` read zero on a healthy doc. Pending bytes are
 * updates that arrived before the ones they build on, and wait for them. A
 * cleanup is a transaction Yjs has not finished with; if a listener throws
 * while one finishes, every later transaction on that doc queues behind it
 * for good, and none of what they overwrote is freed.
 */
import type * as Y from 'yjs';
import { type HeldSize, heldSizes } from './held-sizes.ts';
import { type UncollectedKind, kindOfDoc } from './uncollected-docs.ts';

/** Structs held: one per run of edits, deleted ones included until merged. */
export function structsIn(ydoc: Y.Doc): number {
  let n = 0;
  for (const structs of ydoc.store.clients.values()) n += structs.length;
  return n;
}

type Resident = Iterable<{ docId: string; ydoc: Y.Doc }>;

/** Structs in every resident doc of one kind. */
export function structsOfKind(docs: Resident, kind: UncollectedKind): number {
  let n = 0;
  for (const d of docs) if (kindOfDoc(d.docId) === kind) n += structsIn(d.ydoc);
  return n;
}

/** Structs in the resident doc that holds the most. */
export function largestStructs(docs: Resident): number {
  let max = 0;
  for (const d of docs) max = Math.max(max, structsIn(d.ydoc));
  return max;
}

/** Docs with updates waiting for a missing one, and the bytes waiting. */
export function pendingUpdates(docs: Resident): HeldSize {
  let n = 0;
  let bytes = 0;
  for (const { ydoc } of docs) {
    const waiting =
      (ydoc.store.pendingStructs?.update.byteLength ?? 0) + (ydoc.store.pendingDs?.byteLength ?? 0);
    if (waiting > 0) n++;
    bytes += waiting;
  }
  return { n, bytes };
}

/** Transactions Yjs has begun and not finished cleaning up after. */
export function unfinishedTransactions(docs: Resident): number {
  let n = 0;
  for (const { ydoc } of docs) n += ydoc._transactionCleanups.length;
  return n;
}

/** Register the resident docs' sizes, a label per kind of doc. */
export function registerDocSizes(docs: Map<string, { docId: string; ydoc: Y.Doc }>): void {
  for (const kind of ['board', 'body', 'doc', 'history'] as const) {
    heldSizes.register(`yjs.structs.${kind}`, docs, (m) => structsOfKind(m.values(), kind));
  }
  heldSizes.register('yjs.structs.largest', docs, (m) => largestStructs(m.values()));
  heldSizes.register('yjs.pending', docs, (m) => pendingUpdates(m.values()));
  heldSizes.register('yjs.unfinished', docs, (m) => unfinishedTransactions(m.values()));
}
