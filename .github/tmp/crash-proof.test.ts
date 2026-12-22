import { afterEach, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocStore } from '../../packages/server/src/doc-store.ts';
import { boundFiles } from '../../packages/server/src/slow-fs.ts';
import { SseBus } from '../../packages/server/src/sse.ts';
import { createWebhookDispatcher } from '../../packages/server/src/webhooks.ts';
import { pastWriteBack, waitFor } from '../../packages/server/test/wait-for.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const real = boundFiles.guards.write;
afterEach(() => {
  boundFiles.guards.write = real;
});
const OLD = '# Ferry\n\nLeaves at dawn.\n';
const NEW = '# Ferry\n\nLeaves at dawn.\n\nWinter: nine.\n';

for (const lateFrom of ['first', 'nobody'] as const) {
  it(`the month-old claim case, with a late write from ${lateFrom}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'crash-proof-'));
    const path = join(root, 'ferry.md');
    writeFileSync(path, OLD);
    const make = () =>
      new DocStore({
        dataDir: join(root, 'data'),
        sse: new SseBus(),
        webhooks: createWebhookDispatcher({ onLog: () => {} }),
        decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/${m.docId}` }),
      });
    const first = make();
    first.getOrCreate('ferry', { type: 'markdown', sourceUrl: path });
    expect((await first.attachFileAsync('ferry', path)).ok).toBe(true);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const writes: string[] = [];
    let crashed = false;
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
      writes.push(
        `${crashed ? 'after' : 'before'} the crash: ${text.includes('first light') ? 'old' : 'other'}`,
      );
      if (!crashed) await gate;
      return real.call(this, p, text, onStamp);
    };
    first.docEdits.findAndReplace('ferry', { find: 'at dawn', replace: 'at first light' });
    const ydoc = join(root, 'data', 'ferry.ydoc');
    await waitFor(
      () => (existsSync(ydoc) && readFileSync(ydoc).includes('first light')) || undefined,
    );
    if (lateFrom === 'first')
      await waitFor(() => first.bindings.writeInFlight('ferry') || undefined);
    first.simulateCrash();
    crashed = true;
    writeFileSync(path, NEW);
    const month = Date.now() / 1000 - 30 * 86400;
    utimesSync(ydoc, month, month);
    utimesSync(path, month + 60, month + 60);
    const second = make();
    second.get('ferry');
    await waitFor(() => second.boundPathOf('ferry') === path || undefined);
    const before = readFileSync(path, 'utf8') === NEW;
    release();
    await sleep(pastWriteBack() * 4);
    console.log(
      `PROOF late write from ${lateFrom}: newer text before release=${before}, after=${readFileSync(path, 'utf8') === NEW}; writes=${JSON.stringify(writes)}; mtime moved=${statSync(path).mtimeMs / 1000 > month + 61}; second doc has winter=${second.getDoc('ferry')?.plainText.includes('Winter')}`,
    );
    second.simulateCrash();
  });
}
