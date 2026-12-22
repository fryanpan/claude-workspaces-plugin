/** The crash fixture itself: a write already on the pool dies with the store. */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocStore } from '../src/doc-store.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { holdWriteBacks } from './crash-before-write-back.ts';
import { pastWriteBack, waitFor, waitForFile } from './wait-for.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DOC = '# Harborlight ferry\n\nThe first crossing leaves at dawn.\n';

let root = '';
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
  root = mkdtempSync(join(tmpdir(), 'cw-crash-held-'));
});

afterEach(() => {
  for (const store of stores.splice(0)) store.simulateCrash();
  rmSync(root, { recursive: true, force: true });
});

it('a write on the pool at the crash never reaches the file, and the next store writes it', async () => {
  const path = join(root, 'ferry.md');
  writeFileSync(path, DOC);
  const first = makeStore();
  first.getOrCreate('ferry', { type: 'markdown', sourceUrl: path });
  expect((await first.attachFileAsync('ferry', path)).ok).toBe(true);

  const crash = holdWriteBacks(path);
  const edit = { find: 'leaves at dawn', replace: 'leaves at first light' };
  expect(first.docEdits.findAndReplace('ferry', edit).ok).toBe(true);
  // Both debounces have fired: the state a loaded machine builds by itself.
  await waitFor(() => first.bindings.writeInFlight('ferry'), {
    describe: 'the write-back to reach the pool',
  });
  crash(first);
  // timed: a write that outlived its store would have landed inside this window.
  await sleep(pastWriteBack());
  expect(readFileSync(path, 'utf8')).toBe(DOC);

  expect(makeStore().get('ferry')).toBeDefined();
  await waitForFile(path, (t) => t.includes('leaves at first light'));
});
