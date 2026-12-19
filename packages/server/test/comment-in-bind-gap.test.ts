/**
 * A comment posted before a doc has read its file does not cost an edit made
 * to that file while the server was down.
 *
 * A doc comes back from its `.ydoc` at once and reads its bound file after.
 * The gap is milliseconds for an ordinary file and lasts as long as the fault
 * for one that is not answering (a cloud folder, a network mount). When the
 * read lands, the side saved last wins. Comments are saved in the `.ydoc` too,
 * so one posted in the gap made the doc's old text look newer than the edit,
 * and the server wrote that text over the file.
 *
 * A FIFO with no writer is the file that does not answer: `stat` works, `open`
 * never returns. The mtimes are placed rather than raced: text saved a minute
 * ago, the file edited half a minute ago, the comment posted now.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createThread } from '@claude-workspaces/core';
import * as Y from 'yjs';
import { applyMarkdownToFragment, getProseFragment } from '../../core/src/prose.ts';
import { SHORT_KEEP_MS } from '../src/doc-residency.ts';
import { DocStore, type FeedbackWs } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { makeFifo, releaseFifosIn } from './fifo.ts';
import { waitFor, waitForFile } from './wait-for.ts';

const DOC_ID = 'riverbend-survey';
const FIRST = '# Survey\n\nHarborlight pier.\n\nSaltmarsh dyke.\n';
const OFFLINE = FIRST.replace('Saltmarsh dyke.', 'Saltmarsh dyke, raised in spring.');
const NEWER = FIRST.replace('Harborlight pier.', 'Harborlight pier, reopened.');
const BOB = { id: 'bob', name: 'Bob', color: '#3aa675', kind: 'known' as const };

describe('a comment posted before the bound file has been read', () => {
  let dataDir: string;
  let boundPath: string;
  let ydocPath: string;
  let store: DocStore;
  let storeNow: number;

  const newStore = () =>
    new DocStore({
      dataDir,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
      decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
      now: () => storeNow,
    });

  const secondsAgo = (n: number) => new Date(Date.now() - n * 1000);

  /** Open the doc while its file does not answer, and wait for the park. */
  const openParked = async (): Promise<DocStore> => {
    const live = newStore();
    store = live;
    live.get(DOC_ID);
    await waitFor(() => live.getDocStatus(DOC_ID)?.sourceParked?.reason.includes('quarantined'), {
      describe: 'the doc to park on the file that does not answer',
    });
    return live;
  };

  /** The file answers again, holding `text` last changed at `at`. */
  const fileComesBack = async (text: string, at: Date): Promise<void> => {
    await releaseFifosIn(dataDir);
    unlinkSync(boundPath);
    writeFileSync(boundPath, text);
    utimesSync(boundPath, at, at);
    boundFiles.reset();
  };

  const bind = async (live: DocStore): Promise<void> => {
    live.get(DOC_ID);
    await waitFor(() => live.boundPathOf(DOC_ID) === boundPath, { describe: 'the doc to bind' });
  };

  /** Save what is owed now, and prove the save moved the `.ydoc` past the
   *  half-minute-old edit: without that the case below tests nothing. */
  const saveNow = (live: DocStore): void => {
    live.flush();
    expect(statSync(ydocPath).mtimeMs).toBeGreaterThan(secondsAgo(20).getTime());
  };

  const commentOn = (live: DocStore): void => {
    const doc = live.get(DOC_ID);
    if (!doc) throw new Error('the doc is not loaded');
    createThread(doc.ydoc, {
      threadId: 'gap-comment',
      anchor: { kind: 'subject' },
      createdBy: BOB,
      firstComment: { id: 'c1', text: 'Is the pier open?' },
    });
  };

  /** Bob's own comment, arriving on a socket the doc holds. */
  const commentFromBrowser = (live: DocStore): void => {
    const doc = live.get(DOC_ID);
    if (!doc) throw new Error('the doc is not loaded');
    const ws = { close() {}, send() {}, data: {} } as unknown as FeedbackWs;
    doc.conns.add(ws);
    doc.ydoc.transact(() => commentOn(live), ws);
    doc.conns.delete(ws);
  };

  /** New text from no author, so only the time it was saved speaks for it. */
  const serverWrites = (live: DocStore): void => {
    const doc = live.get(DOC_ID);
    if (!doc) throw new Error('the doc is not loaded');
    doc.ydoc.transact(() => {
      applyMarkdownToFragment(getProseFragment(doc.ydoc), NEWER);
    }, 'server-text');
  };

  const evict = async (live: DocStore): Promise<void> => {
    storeNow += SHORT_KEEP_MS + 1;
    expect(await live.evictIdleDocs()).toContain(DOC_ID);
  };

  const backups = (): string[] => {
    const dir = join(dataDir, 'clobber-backups');
    return existsSync(dir) ? readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')) : [];
  };

  beforeEach(() => {
    boundFiles.reset();
    storeNow = Date.now();
    dataDir = mkdtempSync(join(tmpdir(), 'comment-gap-'));
    boundPath = join(dataDir, 'survey.md');
    ydocPath = join(dataDir, `${DOC_ID}.ydoc`);
    writeFileSync(boundPath, FIRST);
    const first = newStore();
    first.getOrCreate(DOC_ID, { type: 'markdown', sourceUrl: boundPath });
    expect(first.attachFile(DOC_ID, boundPath).ok).toBe(true);
    first.flush();
    first.stop();
    utimesSync(ydocPath, secondsAgo(60), secondsAgo(60));
    unlinkSync(boundPath);
    makeFifo(boundPath);
  });

  afterEach(async () => {
    store?.stop();
    await releaseFifosIn(dataDir);
    boundFiles.reset();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** The edit is in the doc, and nothing was written over the file. */
  const expectOfflineEditKept = async (live: DocStore): Promise<void> => {
    await waitFor(() => live.readMarkdownBody(DOC_ID)?.includes('raised in spring'), {
      describe: 'the edit made while the server was down to reach the doc',
    });
    live.flush();
    expect(readFileSync(boundPath, 'utf8')).toBe(OFFLINE);
    expect(live.docThreads.listThreads(DOC_ID)).toHaveLength(1);
  };

  it('reads the offline edit in after a comment the server saved', async () => {
    const live = await openParked();
    commentOn(live);
    saveNow(live);
    await fileComesBack(OFFLINE, secondsAgo(30));
    await bind(live);
    await expectOfflineEditKept(live);
  });

  it('reads the offline edit in after a comment from a person’s browser', async () => {
    const live = await openParked();
    commentFromBrowser(live);
    saveNow(live);
    await fileComesBack(OFFLINE, secondsAgo(30));
    await bind(live);
    await expectOfflineEditKept(live);
  });

  it('still does when the doc left memory in between', async () => {
    const live = await openParked();
    commentFromBrowser(live);
    saveNow(live);
    await evict(live);
    await fileComesBack(OFFLINE, secondsAgo(30));
    await bind(live);
    await expectOfflineEditKept(live);
  });

  it('still does after a second comment on a restarted server', async () => {
    const before = await openParked();
    commentOn(before);
    saveNow(before);
    before.stop();
    const live = await openParked();
    live.get(DOC_ID)?.ydoc.getMap('meta').set('note', 'a second save with no text in it');
    saveNow(live);
    await fileComesBack(OFFLINE, secondsAgo(30));
    await bind(live);
    await expectOfflineEditKept(live);
  });

  it('keeps text the server wrote in the gap, with the file’s version backed up', async () => {
    const live = await openParked();
    commentOn(live);
    saveNow(live);
    serverWrites(live);
    saveNow(live);
    await fileComesBack(OFFLINE, secondsAgo(30));
    await bind(live);
    await waitForFile(boundPath, (text) => text.includes('reopened'));
    expect(backups()).toContain(OFFLINE);
  });

  it('reads in an edit made after that text, though a comment came later still', async () => {
    const live = await openParked();
    serverWrites(live);
    saveNow(live);
    utimesSync(ydocPath, secondsAgo(40), secondsAgo(40));
    commentOn(live);
    saveNow(live);
    await fileComesBack(OFFLINE, secondsAgo(30));
    await bind(live);
    await expectOfflineEditKept(live);
    // And the text it replaced is kept.
    expect(backups()).toContain(NEWER);
  });

  it('keeps newer text something else put in the .ydoc after the comment', async () => {
    const before = await openParked();
    commentOn(before);
    saveNow(before);
    before.stop();
    // A restore or a migration rewrites the `.ydoc` and not the listing row.
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, readFileSync(ydocPath));
    ydoc.transact(() => {
      applyMarkdownToFragment(getProseFragment(ydoc), NEWER);
    });
    writeFileSync(ydocPath, Y.encodeStateAsUpdate(ydoc));
    utimesSync(ydocPath, secondsAgo(10), secondsAgo(10));

    await fileComesBack(OFFLINE, secondsAgo(30));
    const live = newStore();
    store = live;
    await bind(live);
    await waitForFile(boundPath, (text) => text.includes('reopened'));
    expect(backups()).toContain(OFFLINE);
  });
});
