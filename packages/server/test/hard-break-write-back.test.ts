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
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { DocStore } from '../src/doc-store.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { waitFor, waitForFile } from './wait-for.ts';

const NOTES = `# Harborlight notes

- Riverbend
`;
const DOC = 'd-hbreak';

/** Generous: the polls cost nothing on a quiet machine and survive a shard
 *  that holds several server-starting files. */
const SETTLE_MS = 15_000;

const stores: DocStore[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of stores.splice(0)) {
    await s.flush();
    s.stop();
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function storeOver(dataDir: string): DocStore {
  const s = new DocStore({
    dataDir,
    sse: new SseBus(),
    webhooks: createWebhookDispatcher({ onLog: () => {} }),
    decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
  });
  stores.push(s);
  return s;
}

function itemParagraph(docStore: DocStore): Y.XmlElement {
  const doc = docStore.get(DOC);
  if (!doc) throw new Error('no live doc');
  const list = prose
    .getProseFragment(doc.ydoc)
    .toArray()
    .find((n): n is Y.XmlElement => n instanceof Y.XmlElement && n.nodeName === 'bulletList');
  const para = (list?.get(0) as Y.XmlElement | undefined)?.get(0) as Y.XmlElement | undefined;
  if (!para) throw new Error('no list item paragraph');
  return para;
}

/** A bound doc whose list item has had Shift+Enter and a word typed after it. */
async function boundWithBreak(): Promise<{ dataDir: string; path: string; docStore: DocStore }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'cw-hard-break-'));
  dirs.push(dataDir);
  const path = join(dataDir, 'notes.md');
  writeFileSync(path, NOTES);
  const docStore = storeOver(dataDir);
  docStore.getOrCreate(DOC, { type: 'markdown', sourceUrl: path });
  expect(docStore.attachFile(DOC, path).ok).toBe(true);
  const para = itemParagraph(docStore);
  docStore.get(DOC)?.ydoc.transact(() => {
    para.insert(para.length, [new Y.XmlElement('hardBreak'), new Y.XmlText('Saltmarsh')]);
  });
  return { dataDir, path, docStore };
}

describe('a hard line break in a bound doc', () => {
  it('is written to the file as backslash + newline inside the list item', async () => {
    const { path } = await boundWithBreak();
    const text = await waitForFile(path, (t) => t.includes('Saltmarsh'), { timeout: SETTLE_MS });
    expect(text).toContain('- Riverbend\\\n  Saltmarsh\n');
  });

  it('survives a restart over a file the old serializer wrote with the break dropped', async () => {
    const { dataDir, path, docStore } = await boundWithBreak();
    await waitForFile(path, (t) => t.includes('Saltmarsh'), { timeout: SETTLE_MS });
    await docStore.flush();
    docStore.stop();
    stores.splice(stores.indexOf(docStore), 1);
    // What the server before this fix left on disk: the break dropped, the
    // words joined. Written after the .ydoc's last save, as that flush was.
    writeFileSync(path, '# Harborlight notes\n\n- RiverbendSaltmarsh\n');

    const restarted = storeOver(dataDir);
    expect(restarted.get(DOC)).toBeDefined();
    const text = await waitForFile(path, (t) => t.includes('Riverbend\\\n'), {
      timeout: SETTLE_MS,
    });
    expect(text).toContain('- Riverbend\\\n  Saltmarsh\n');
    expect(itemParagraph(restarted).toString()).toContain('<hardbreak></hardbreak>');
  }, 40_000);

  it('CONTROL: a file edited on disk while the server was down is still read in', async () => {
    const { dataDir, path, docStore } = await boundWithBreak();
    await waitForFile(path, (t) => t.includes('Saltmarsh'), { timeout: SETTLE_MS });
    await docStore.flush();
    docStore.stop();
    stores.splice(stores.indexOf(docStore), 1);
    writeFileSync(path, '# Harborlight notes\n\n- Riverbend, edited on disk\n');

    const restarted = storeOver(dataDir);
    expect(restarted.get(DOC)).toBeDefined();
    await waitFor(() => itemParagraph(restarted).toString().includes('edited on disk'), {
      describe: 'the disk edit read into the restarted doc',
      timeout: SETTLE_MS,
    });
    expect(itemParagraph(restarted).toString()).not.toContain('<hardbreak>');
  }, 40_000);
});
