/**
 * One changed line in a bound file: the text of the file is built once to
 * compare with, and once more only for the block that changed. Anchors,
 * suggestions and the untouched blocks stay as they were.
 *
 * Each extra build of a 600 KB file costs the server about a hundred
 * megabytes for a moment, and a reload used to make four.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose, suggestOps } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { DocStore } from '../src/doc-store.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';

const BLOCKS = 60;
const lines = Array.from({ length: BLOCKS }, (_, i) => `Alice reads tide chart ${i} at noon.`);
const changed = lines.map((l, i) => (i === 30 ? 'Bob reads tide chart 30 at dusk.' : l));
const file = (l: string[]) => `${l.join('\n\n')}\n`;

let store: DocStore | undefined;
afterEach(() => store?.bindings.stopPolling());

/** How many texts `run` builds from markdown: each one is filled once. */
function textsBuilt(run: () => void): number {
  const own = Object.getOwnPropertyDescriptor(Y.XmlText.prototype, 'applyDelta');
  const fill = Y.XmlText.prototype.applyDelta;
  const filled = new Set<Y.XmlText>();
  Y.XmlText.prototype.applyDelta = function (this: Y.XmlText, ...args) {
    filled.add(this);
    return fill.apply(this, args);
  };
  try {
    run();
  } finally {
    // The method is inherited: put back what was there, not a copy of it.
    if (own) Object.defineProperty(Y.XmlText.prototype, 'applyDelta', own);
    else Reflect.deleteProperty(Y.XmlText.prototype, 'applyDelta');
  }
  return filled.size;
}

function bind(docId: string) {
  const path = join(mkdtempSync(join(tmpdir(), 'reload-src-')), 'doc.md');
  writeFileSync(path, file(lines));
  const docStore = new DocStore({
    dataDir: mkdtempSync(join(tmpdir(), 'reload-data-')),
    sse: new SseBus(),
    webhooks: createWebhookDispatcher({ onLog: () => {} }),
    decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
  });
  store = docStore;
  docStore.getOrCreate(docId, { type: 'markdown', sourceUrl: path });
  expect(docStore.attachFile(docId, path).ok).toBe(true);
  const ydoc = docStore.get(docId)!.ydoc;
  return { docStore, path, ydoc, fragment: prose.getProseFragment(ydoc) };
}

describe('a one-line change to a bound file', () => {
  for (const [name, reload] of [
    ['the poll', (s: DocStore, id: string) => s.bindings.reconcileNow(id) === 'apply'],
    ['reparse from disk', (s: DocStore, id: string) => s.bindings.reparseFromDisk(id).ok],
  ] as Array<[string, (s: DocStore, id: string) => boolean]>) {
    it(`${name} builds the file's text once and keeps everything else`, () => {
      const id = `d-reload-${name.length}`;
      const { docStore, path, ydoc, fragment } = bind(id);
      const suggested = docStore.createSuggestion(id, {
        find: 'chart 10 at noon',
        replace: 'chart 10 at dawn',
        author: { id: 'agent:riverbend', name: 'Riverbend', color: '#3366cc' },
      });
      expect(suggested.ok).toBe(true);
      const anchor = prose.resolveTextRangeFromFind(ydoc, { find: 'chart 50' });
      if (!anchor.ok) throw new Error(anchor.error);
      const at = prose.resolveRelativePositionRaw(ydoc, anchor.startRel);
      expect(at).not.toBeNull();
      const before = fragment.toArray();
      const proposals = [...suggestOps.scanSuggestions(fragment).keys()];
      expect(proposals).toHaveLength(1);

      writeFileSync(path, file(changed));
      let reloaded = false;
      const built = textsBuilt(() => {
        reloaded = reload(docStore, id);
      });
      expect(reloaded).toBe(true);

      expect(prose.serializeFragmentToMarkdown(fragment)).toBe(file(changed));
      const after = fragment.toArray();
      expect(before.flatMap((b, i) => (after[i] === b ? [] : [i]))).toEqual([30]);
      expect([...suggestOps.scanSuggestions(fragment).keys()]).toEqual(proposals);
      const still = prose.resolveRelativePositionRaw(ydoc, anchor.startRel);
      expect(still?.node === at?.node && still?.offset === at?.offset).toBe(true);
      expect(docStore.getSyncError(id)).toBeUndefined();
      // Last, so a failure above says what the reload lost.
      expect(built).toBe(BLOCKS + 1);
    });
  }
});
