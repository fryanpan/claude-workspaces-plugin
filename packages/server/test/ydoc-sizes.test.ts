/**
 * What the resident Yjs docs hold, read off real docs: structs by kind,
 * updates waiting for a missing one, and transactions left unfinished by a
 * listener that threw. The last case drives a real `DocStore`'s memory line.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { DocStore } from '../src/doc-store.ts';
import { heldSizes } from '../src/held-sizes.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import {
  largestStructs,
  pendingUpdates,
  structsIn,
  structsOfKind,
  unfinishedTransactions,
} from '../src/ydoc-sizes.ts';

/** A doc with `n` map writes, each a struct of its own. */
function docWith(docId: string, n: number) {
  const ydoc = new Y.Doc();
  for (let i = 0; i < n; i++) ydoc.getMap('m').set(`k${i}`, { i });
  return { docId, ydoc };
}

describe('Yjs sizes', () => {
  it('count structs per kind of doc, and the largest doc', () => {
    const a = docWith('harborlight', 3);
    const b = docWith('riverbend', 5);
    const task = docWith('task:t-1', 2);
    const docs = [a, b, task];
    expect(structsIn(a.ydoc)).toBeGreaterThan(0);
    expect(structsOfKind(docs, 'doc')).toBe(structsIn(a.ydoc) + structsIn(b.ydoc));
    expect(structsOfKind(docs, 'body')).toBe(structsIn(task.ydoc));
    expect(largestStructs(docs)).toBe(structsIn(b.ydoc));
  });

  it('count the bytes of an update whose predecessor never came', () => {
    const from = new Y.Doc();
    const updates: Uint8Array[] = [];
    from.on('update', (u: Uint8Array) => updates.push(u));
    from.getMap('m').set('a', 1);
    from.getMap('m').set('b', 2);
    const to = new Y.Doc();
    const docs = [{ docId: 'harborlight', ydoc: to }];
    expect(pendingUpdates(docs)).toEqual({ n: 0, bytes: 0 });
    Y.applyUpdate(to, updates[1] as Uint8Array);
    const waiting = pendingUpdates(docs);
    expect(waiting.n).toBe(1);
    expect(waiting.bytes).toBeGreaterThan(0);
    Y.applyUpdate(to, updates[0] as Uint8Array);
    expect(pendingUpdates(docs)).toEqual({ n: 0, bytes: 0 });
  });

  it('count no unfinished transaction on a doc at rest, and one while it runs', () => {
    const doc = docWith('harborlight', 1);
    expect(unfinishedTransactions([doc])).toBe(0);
    let during = 0;
    doc.ydoc.on('afterTransaction', () => {
      during = unfinishedTransactions([doc]);
    });
    doc.ydoc.getMap('m').set('again', 1);
    expect(during).toBe(1);
    expect(unfinishedTransactions([doc])).toBe(0);
  });
});

describe('a doc store', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'ydoc-sizes-'));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('counts its resident docs under the registry', () => {
    const store = new DocStore({
      dataDir,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
    });
    try {
      const before = heldSizes.read();
      const doc = store.getOrCreate('saltmarsh');
      doc.ydoc.getMap('probe').set('a', 1);
      const after = heldSizes.read();
      const grew = (label: string) => (after.get(label)?.n ?? 0) - (before.get(label)?.n ?? 0);
      expect(grew('doc-store.docs')).toBe(1);
      expect(grew('yjs.structs.doc')).toBeGreaterThan(0);
      expect([...after.keys()].join(' ')).not.toContain('saltmarsh');
    } finally {
      store.stop();
    }
  });
});
