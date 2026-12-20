/**
 * How many Y.Docs the server has finished with and the collector has not
 * freed yet, by kind. `residentDocs` counts the docs the store holds; this
 * counts the ones it let go, so a holder somewhere else shows as a number
 * that only climbs. An evicted doc that is merely waiting for a collection
 * comes back down.
 *
 * Holds no doc: the registry's references are weak and it keeps only each
 * doc's kind. Costs one registration per doc let go.
 */
import type * as Y from 'yjs';
import { isWorkspaceProjectionDoc } from './doc-ids.ts';

/** `history` is the copy a doc's edit history is replayed into on its first
 *  change after a load; the rest are docs that left the store. */
export type UncollectedKind = 'board' | 'body' | 'doc' | 'history';

export function kindOfDoc(docId: string): UncollectedKind {
  if (isWorkspaceProjectionDoc(docId)) return 'board';
  return docId.startsWith('task:') ? 'body' : 'doc';
}

export class UncollectedDocs {
  private readonly counts: Record<UncollectedKind, number> = {
    board: 0,
    body: 0,
    doc: 0,
    history: 0,
  };
  private readonly registry = new FinalizationRegistry<UncollectedKind>((kind) => {
    this.counts[kind]--;
  });

  /** Count `ydoc` until it is collected. Call once per doc. */
  add(ydoc: Y.Doc, kind: UncollectedKind): void {
    this.counts[kind]++;
    this.registry.register(ydoc, kind);
  }

  stats(): Record<UncollectedKind, number> {
    return { ...this.counts };
  }
}
