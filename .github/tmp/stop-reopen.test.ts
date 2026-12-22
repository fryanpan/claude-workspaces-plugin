import { afterEach, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../packages/server/src/server.ts';
import { boundFiles } from '../../packages/server/src/slow-fs.ts';
import { pastWriteBack, waitFor } from '../../packages/server/test/wait-for.ts';
import { seedBoard } from '../../packages/server/test/workspace-seed.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const real = boundFiles.guards.write;
afterEach(() => {
  boundFiles.guards.write = real;
});
for (const where of ['before its bytes are written', 'at the rename'] as const) {
  it(`stop, then start again: the older write held ${where}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'stop-reopen-'));
    const path = join(root, 'ferry.md');
    writeFileSync(path, '# Ferry\n\nLeaves at dawn.\n');
    let handle = createServer({ port: 0, dataDir: join(root, 'data') });
    const base = `http://127.0.0.1:${handle.port}`;
    const ws = await seedBoard(base);
    const made = await fetch(`${base}/workspaces/${ws}/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docId: 'ferry', sourceUrl: path, title: 'Ferry' }),
    });
    const { docId } = (await made.json()) as { docId: string };
    await waitFor(() => handle.docStore.boundPathOf(docId) === path || undefined);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held: Promise<unknown> | undefined;
    boundFiles.guards.write = function (this: typeof boundFiles.guards, p, text, onStamp) {
      if (p !== path || held) return real.call(this, p, text, onStamp);
      const { utimesSync } = require('node:fs') as typeof import('node:fs');
      const at = Date.now() / 1000;
      held = gate.then(async () => {
        const st = await real.call(this, p, text, onStamp);
        // A write held at the rename carries the stamp its bytes got earlier.
        if (where === 'at the rename') utimesSync(p, at, at);
        return st;
      });
      return held as ReturnType<typeof real>;
    };
    const edit = (find: string, replace: string) =>
      expect(handle.docStore.docEdits.findAndReplace(docId, { find, replace }).ok).toBe(true);
    edit('at dawn', 'at first light');
    await waitFor(() => handle.docStore.bindings.writeInFlight(docId) || undefined);
    edit('at first light', 'at nine');
    const stopped = handle.stop();
    await sleep(100);
    release();
    await stopped;
    await held;
    const afterStop = readFileSync(path, 'utf8').includes('at nine');
    handle = createServer({ port: 0, dataDir: join(root, 'data') });
    handle.docStore.get(docId);
    await waitFor(() => handle.docStore.boundPathOf(docId) === path || undefined);
    await sleep(pastWriteBack() * 4);
    const doc = handle.docStore.getDoc(docId)?.plainText.includes('at nine');
    const file = readFileSync(path, 'utf8').includes('at nine');
    let backups: string[] = [];
    try {
      const dir = join(root, 'data', 'clobber-backups');
      backups = readdirSync(dir).filter((f) =>
        readFileSync(join(dir, f), 'utf8').includes('at nine'),
      );
    } catch {}
    console.log(
      `PROOF stop, ${where}: newest in file after stop=${afterStop}; after next start doc=${doc} file=${file} backups=${backups.length}`,
    );
    await handle.stop();
  });
}
