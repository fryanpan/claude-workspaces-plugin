/**
 * A stopped store's file poll stays stopped.
 *
 * Stopping right after a write-back landed, before its callback ran, used to
 * start the file poll again: the shutdown flush met the store's own bytes and
 * re-armed the write, and arming a write starts the poll. The stopped store
 * then read the next store's writes in as outside edits and saved its own,
 * older doc over the `.ydoc` the two share. A page synced with the next store
 * found history missing after the store after that one started, and dropped
 * the copy holding what its reader had typed offline.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { DocStore } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { pastExternalRead, waitFor, waitForFile } from './wait-for.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const realWrite = boundFiles.guards.write;
const realRead = boundFiles.guards.read;
const realDeadline = boundFiles.deadlineMs;
const DOC = '# Harborlight ferry\n\nThe first crossing leaves at dawn.\n';

let root = '';
let path = '';
let ydoc = '';
let release = (): void => {};
const stores: DocStore[] = [];

function makeStore(): DocStore {
  const store = new DocStore({
    dataDir: join(root, 'data'),
    sse: new SseBus(),
    webhooks: createWebhookDispatcher({ onLog: () => {} }),
    decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
  });
  stores.push(store);
  return store;
}

beforeEach(() => {
  boundFiles.deadlineMs = 60_000;
  root = mkdtempSync(join(tmpdir(), 'cw-stays-stopped-'));
  path = join(root, 'ferry.md');
  ydoc = join(root, 'data', 'ferry.ydoc');
  writeFileSync(path, DOC);
});

afterEach(() => {
  release();
  boundFiles.guards.write = realWrite;
  boundFiles.guards.read = realRead;
  boundFiles.useStatForTests();
  boundFiles.deadlineMs = realDeadline;
  for (const store of stores.splice(0)) store.simulateCrash();
  rmSync(root, { recursive: true, force: true });
});

it('does not poll again, so the next store’s saved doc keeps its history', async () => {
  const first = makeStore();
  first.getOrCreate('ferry', { type: 'markdown', sourceUrl: path });
  expect((await first.attachFileAsync('ferry', path)).ok).toBe(true);

  // The write lands at once, and its callback only when released.
  const unheard = new Promise<void>((r) => {
    release = r;
  });
  boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
    const st = await realWrite.call(this, p, text, onStamp);
    await unheard;
    return st;
  };
  const toFirstLight = { find: 'leaves at dawn', replace: 'leaves at first light' };
  expect(first.docEdits.findAndReplace('ferry', toFirstLight).ok).toBe(true);
  await waitForFile(path, (t) => t.includes('first light'));
  expect(first.bindings.writeInFlight('ferry')).toBe(true);
  first.stop();
  first.flush();
  boundFiles.guards.write = realWrite;
  release();
  const { tickers } = first.bindings.stats(Date.now());
  expect(tickers).toBe(0);

  const second = makeStore();
  expect(second.get('ferry')).toBeDefined();
  await waitFor(() => second.boundPathOf('ferry') === path, {
    describe: 'the second store to bind the file',
  });
  const toNine = { find: 'leaves at first light', replace: 'leaves at nine' };
  expect(second.docEdits.findAndReplace('ferry', toNine).ok).toBe(true);
  await waitForFile(path, (t) => t.includes('leaves at nine'));
  const held = second.peek('ferry');
  if (!held) throw new Error('the second store let go of the doc');
  const history = Y.decodeStateVector(Y.encodeStateVector(held.ydoc));
  // timed: a first store still polling would have read the file and saved.
  await sleep(pastExternalRead());

  const saved = new Y.Doc();
  Y.applyUpdate(saved, readFileSync(ydoc));
  const have = Y.decodeStateVector(Y.encodeStateVector(saved));
  const lost = [...history].filter(([client, clock]) => (have.get(client) ?? 0) < clock);
  expect(lost).toEqual([]);
  expect(first.getDoc('ferry')?.plainText).not.toContain('leaves at nine');
});

for (const out of ['stat', 'read'] as const) {
  it(`ignores the poll's ${out} that was out when it stopped`, async () => {
    const store = makeStore();
    store.getOrCreate('ferry', { type: 'markdown', sourceUrl: path });
    expect((await store.attachFileAsync('ferry', path)).ok).toBe(true);

    const gate = new Promise<void>((r) => {
      release = r;
    });
    let edited = false;
    let waiting = false;
    /** Ask now, answer when released; calls from before the edit go through. */
    const hold = async <T>(p: string, ask: () => Promise<T>): Promise<T> => {
      const after = edited && p === path;
      const answer = await ask();
      if (after) {
        waiting = true;
        await gate;
      }
      return answer;
    };
    if (out === 'stat') boundFiles.useStatForTests((p) => hold(p, () => boundFiles.guards.stat(p)));
    else
      boundFiles.guards.read = function (this: typeof boundFiles.guards, p) {
        return hold(p, () => realRead.call(this, p));
      };
    writeFileSync(path, DOC.replace('at dawn', 'at noon, by hand'));
    edited = true;
    await waitFor(() => waiting, { describe: `the poll's ${out} of the edited file` });
    store.stop();
    release();
    // timed: an answer the store took would reach the doc in here.
    await sleep(pastExternalRead());
    expect(store.getDoc('ferry')?.plainText).toContain('at dawn');
  });
}
