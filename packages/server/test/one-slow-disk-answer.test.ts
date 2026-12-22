/**
 * One slow answer from a healthy disk does not cost a test its write-back.
 *
 * A loaded CI runner takes 430-815ms over an ordinary stat or write now and
 * then. Under a read deadline scaled to 300ms that parked the file for 6s,
 * longer than any default `waitFor`, and failed whichever test was running.
 * This runs on the suite's own deadline: pinning one here would prove nothing.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocStore } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { waitFor, waitForFile } from './wait-for.ts';

/** One runner stall, as CI has logged them. */
const DISK_STALL_MS = 450;

const realWrite = boundFiles.guards.write;
let dir: string;
let path: string;
let store: DocStore;

beforeEach(() => {
  boundFiles.reset();
  dir = mkdtempSync(join(tmpdir(), 'one-slow-answer-'));
  path = join(dir, 'harborlight.md');
  writeFileSync(path, '# Harborlight\n\nThe ferry leaves at dawn from the pier.\n');
  store = new DocStore({
    dataDir: join(dir, 'data'),
    sse: new SseBus(),
    webhooks: createWebhookDispatcher({ onLog: () => {} }),
  });
  store.getOrCreate('d1', { type: 'markdown', sourceUrl: path });
  expect(store.attachFile('d1', path).ok).toBe(true);
});

afterEach(() => {
  boundFiles.guards.write = realWrite;
  store.stop();
  boundFiles.reset();
  rmSync(dir, { recursive: true, force: true });
});

it('writes an edit made during one slow write within a default wait', async () => {
  let writes = 0;
  boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
    // timed: the stall under test, on the first write and no other.
    if (p === path && ++writes === 1) await new Promise((r) => setTimeout(r, DISK_STALL_MS));
    return realWrite.call(this, p, text, onStamp);
  };
  const edit = (find: string, replace: string) =>
    expect(store.docEdits.findAndReplace('d1', { find, replace }).ok).toBe(true);

  edit('at dawn', 'at noon');
  await waitFor(() => writes === 1, { describe: 'the first write-back to stall' });
  edit('the pier', 'the north pier');

  await waitForFile(path, (t) => t.includes('at noon from the north pier'), {
    describe: 'the edit made during the stall on disk',
  });
  expect(boundFiles.quarantined(path)).toBe(false);
});
