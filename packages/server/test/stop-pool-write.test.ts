/**
 * A server stopping while a write-back is on the thread pool.
 *
 * The shutdown flush writes the doc's newest text on the main thread. A write
 * the pool started earlier holds older text, cannot be called back, and its
 * rename may run after the flush, while the server is still closing. The file
 * must still end with the newest text.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { pastSave, waitFor, waitForFile } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const realWrite = boundFiles.guards.write;
const realDeadline = boundFiles.deadlineMs;
const realQuarantined = boundFiles.quarantined;

const DOC = '# Harborlight ferry\n\nThe first crossing leaves at dawn.\n';

describe('a server stopped with a write-back on the pool', () => {
  let root = '';
  let path = '';
  let docId = '';
  let handle: ServerHandle;
  let release = (): void => {};
  /** Settles once the held write has landed. */
  let held: Promise<unknown> | undefined;

  beforeEach(async () => {
    boundFiles.deadlineMs = 60_000;
    root = mkdtempSync(join(tmpdir(), 'cw-stop-pool-'));
    path = join(root, 'ferry.md');
    writeFileSync(path, DOC);
    handle = createServer({ port: 0, dataDir: join(root, 'data') });
    const base = `http://127.0.0.1:${handle.port}`;
    const ws = await seedBoard(base);
    const made = await fetch(`${base}/workspaces/${ws}/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docId: 'ferry', sourceUrl: path, title: 'Ferry' }),
    });
    docId = ((await made.json()) as { docId: string }).docId;
    await waitFor(() => handle.docStore.boundPathOf(docId) === path || undefined, {
      describe: 'the doc to bind its file',
    });

    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = function (this: typeof boundFiles.guards, p, text, onStamp) {
      if (p !== path || held) return realWrite.call(this, p, text, onStamp);
      const landed = gate.then(() => realWrite.call(this, p, text, onStamp));
      held = landed;
      return landed;
    };
    edit('leaves at dawn', 'leaves at first light');
    await waitFor(() => handle.docStore.bindings.writeInFlight(docId) || undefined, {
      describe: 'the first edit to reach the pool',
    });
    edit('leaves at first light', 'leaves at nine');
  });

  afterEach(async () => {
    release();
    await held;
    held = undefined;
    boundFiles.guards.write = realWrite;
    boundFiles.deadlineMs = realDeadline;
    boundFiles.reset();
    rmSync(root, { recursive: true, force: true });
  });

  const edit = (find: string, replace: string): void => {
    expect(handle.docStore.docEdits.findAndReplace(docId, { find, replace }).ok).toBe(true);
  };

  it('leaves the newest text in the file when the older write lands during the stop', async () => {
    handle.docStore.bindings.landWaitMs = 60_000;
    const stopped = handle.stop();
    // timed: a stop that does not wait for the write flushes in here.
    await sleep(100);
    release();
    await stopped;
    await held;
    expect(readFileSync(path, 'utf8')).toContain('leaves at nine');
  });

  it('still stops, with the newest text written, when the older write never answers', async () => {
    handle.docStore.bindings.landWaitMs = 50;
    await handle.stop();
    expect(readFileSync(path, 'utf8')).toContain('leaves at nine');
  });

  it('puts the newest text back at the next start when the file was paused at the flush', async () => {
    handle.docStore.bindings.landWaitMs = 60_000;
    // With every save done, only the flush is left to mark the file as owed.
    await waitFor(() => handle.docStore.peek(docId)?.pendingRevisionBump === false, {
      describe: 'the revision bump to settle',
    });
    // timed: the bump's own save.
    await sleep(pastSave());
    const stopped = handle.stop();
    // As after a write that met its deadline and then landed.
    boundFiles.quarantined = () => true;
    try {
      release();
      await stopped;
    } finally {
      boundFiles.quarantined = realQuarantined;
    }
    expect(readFileSync(path, 'utf8')).toContain('leaves at first light');

    handle = createServer({ port: 0, dataDir: join(root, 'data') });
    try {
      expect(handle.docStore.get(docId)).toBeDefined();
      await waitForFile(path, (t) => t.includes('leaves at nine'));
      expect(handle.docStore.getDoc(docId)?.plainText).toContain('leaves at nine');
    } finally {
      await handle.stop();
    }
  });
});
