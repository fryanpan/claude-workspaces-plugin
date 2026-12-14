/**
 * A hard line break typed into a bound doc reaches the file on disk.
 *
 * Shift+Enter in the editor puts a `hardBreak` element between two text runs.
 * Write-back used to drop it, so a list item read "**Lead-in**⏎Text" in the
 * editor and "**Lead-in**Text" in the file. It is now written as CommonMark's
 * backslash break, with the continuation indented under the item.
 *
 * The doc, the path and the words are invented.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { DocStore } from '../src/doc-store.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { waitForFile } from './wait-for.ts';

const NOTES = `# Harborlight notes

- Riverbend
`;

/** Generous: the polls cost nothing on a quiet machine and survive a shard
 *  that holds several server-starting files. */
const SETTLE_MS = 15_000;

describe('a hard line break in a bound doc', () => {
  it('is written to the file as backslash + newline inside the list item', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-hard-break-'));
    const path = join(dataDir, 'notes.md');
    writeFileSync(path, NOTES);
    const docStore = new DocStore({
      dataDir,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
      decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
    });
    docStore.getOrCreate('d-hbreak', { type: 'markdown', sourceUrl: path });
    expect(docStore.attachFile('d-hbreak', path).ok).toBe(true);

    const doc = docStore.get('d-hbreak');
    if (!doc) throw new Error('no live doc');
    const fragment = prose.getProseFragment(doc.ydoc);
    const list = fragment
      .toArray()
      .find((n): n is Y.XmlElement => n instanceof Y.XmlElement && n.nodeName === 'bulletList');
    const para = (list?.get(0) as Y.XmlElement | undefined)?.get(0) as Y.XmlElement | undefined;
    if (!para) throw new Error('no list item paragraph');
    doc.ydoc.transact(() => {
      para.insert(para.length, [new Y.XmlElement('hardBreak'), new Y.XmlText('Saltmarsh')]);
    });

    const text = await waitForFile(path, (t) => t.includes('Saltmarsh'), { timeout: SETTLE_MS });
    expect(text).toContain('- Riverbend\\\n  Saltmarsh\n');
  });
});
