/**
 * The synchronous write-back (shutdown and eviction) records the stamp of its
 * OWN bytes, not whatever the file holds when it gets round to a stat.
 *
 * It used to stat the target after the rename. An outside write landing
 * between the rename and that stat was then recorded as the server's own, so
 * the poll never read it in and the next flush wrote over it. The write is
 * synchronous, so nothing can land in between on its own; the test puts the
 * outside write exactly there by wrapping the guard's `writeSync`, which runs
 * the real write and then writes the file as an editor would.
 *
 * Fixtures synthetic (Harborlight notes).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDocIndex } from '../src/doc-index.ts';
import { DocStore } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { pastWriteBack, waitFor, waitForFile } from './wait-for.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DOC = '# Harborlight notes\n\nThe pier needs lamps.\n';
// Longer than anything the flush writes, so the stamp's size half differs
// even where the kernel gives both writes one mtime tick.
const OUTSIDE =
  '# Harborlight notes\n\nThe pier needs lamps.\n\nAn editor saved this paragraph right after the flush.\n';

describe('the synchronous write-back and an outside write after its rename', () => {
  let dataDir: string;
  let path: string;
  let store: DocStore;
  const realWriteSync = boundFiles.guards.writeSync;
  const realWrite = boundFiles.guards.write;
  const realDeadline = boundFiles.deadlineMs;

  beforeEach(() => {
    // Writes are held on the pool here for as long as a case needs; on a
    // loaded runner that outlasts the suite's scaled deadline (300ms).
    boundFiles.deadlineMs = 60_000;
    dataDir = mkdtempSync(join(tmpdir(), 'cw-sync-stamp-'));
    path = join(dataDir, 'notes.md');
    writeFileSync(path, DOC);
    store = new DocStore({
      dataDir,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
    });
    store.getOrCreate('d1', { type: 'markdown', sourceUrl: path });
    expect(store.attachFile('d1', path).ok).toBe(true);
  });

  afterEach(() => {
    boundFiles.guards.writeSync = realWriteSync;
    boundFiles.guards.write = realWrite;
    boundFiles.deadlineMs = realDeadline;
    boundFiles.reset();
    store.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reads the outside write in, and the next flush keeps it', async () => {
    expect(
      store.docEdits.findAndReplace('d1', { find: 'needs lamps', replace: 'needs amber lamps' }).ok,
    ).toBe(true);
    let injected = false;
    boundFiles.guards.writeSync = function (this: typeof boundFiles.guards, p, text, lane) {
      const st = realWriteSync.call(this, p, text, lane);
      if (p === path && lane === 'flush') {
        writeFileSync(path, OUTSIDE.replace('needs lamps', 'needs amber lamps'));
        injected = true;
      }
      return st;
    };
    store.bindings.flushWrite('d1', store.get('d1'));
    boundFiles.guards.writeSync = realWriteSync;
    // CONTROL: the sync path ran, and the outside write went in after its rename.
    expect(injected).toBe(true);

    await waitFor(() => store.getDoc('d1')?.plainText.includes('An editor saved this paragraph'), {
      describe: 'the poll to read the outside write into the doc',
    });
    // A later edit's flush carries the outside paragraph instead of erasing it.
    expect(
      store.docEdits.findAndReplace('d1', { find: 'amber lamps', replace: 'sodium lamps' }).ok,
    ).toBe(true);
    const onDisk = await waitForFile(path, (t) => t.includes('sodium lamps'));
    expect(onDisk).toContain('An editor saved this paragraph');
  });

  // A sync flush while a pool write of the same doc is still on the pool. The
  // pool's older bytes can land AFTER the flush's newer ones; read back as an
  // outside edit, they reverted the live doc to the older content.
  it('a pool write landing after the sync flush is written over, not read back in', async () => {
    expect(
      store.docEdits.findAndReplace('d1', { find: 'needs lamps', replace: 'needs amber lamps' }).ok,
    ).toBe(true);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text) {
      if (p === path) await gate;
      return realWrite.call(this, p, text);
    };
    await waitFor(() => store.bindings.writeInFlight('d1') || undefined, {
      describe: 'the pool write to be held on the pool',
    });
    expect(
      store.docEdits.findAndReplace('d1', { find: 'amber lamps', replace: 'sodium lamps' }).ok,
    ).toBe(true);
    // The edit's own `.ydoc` save runs first, so after the flush nothing but
    // the repair writes the index row again before the rewrite lands.
    await waitFor(
      () => readFileSync(join(dataDir, 'd1.ydoc')).includes(Buffer.from('sodium')) || undefined,
      { describe: "the edit's .ydoc save" },
    );
    store.bindings.flushWrite('d1', store.get('d1'));
    await waitForFile(path, (t) => t.includes('sodium lamps'));
    boundFiles.guards.write = realWrite;
    // CONTROL: the sync flush cleared the owed-write flag on the index row.
    expect(readDocIndex(dataDir, 'd1')?.pendingFileWrite).toBeUndefined();
    // The older pool write lands last. The moment it does, the rewrite is
    // owed on the row again, so a restart before it still carries it out.
    release();
    const atLanding = await waitFor(
      () =>
        store.bindings.writeInFlight('d1')
          ? undefined
          : { owed: readDocIndex(dataDir, 'd1')?.pendingFileWrite === true },
      { describe: 'the held pool write to land' },
    );
    expect(atLanding.owed).toBe(true);
    const onDisk = await waitForFile(path, (t) => t.includes('sodium lamps'));
    expect(onDisk).not.toContain('amber lamps');
    // timed: a read-back of the older bytes would land inside this window.
    await sleep(pastWriteBack());
    expect(store.getDoc('d1')?.plainText).toContain('sodium lamps');
    expect(readFileSync(path, 'utf8')).toContain('sodium lamps');
  });

  // The same overlap on the way out: eviction runs the sync flush and drops
  // the binding, and the older pool write lands after both.
  it('a pool write landing after an eviction flush is written over', async () => {
    expect(
      store.docEdits.findAndReplace('d1', { find: 'needs lamps', replace: 'needs amber lamps' }).ok,
    ).toBe(true);
    let olderLanded = false;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text) {
      if (!(p === path && text.includes('amber'))) return realWrite.call(this, p, text);
      await gate;
      const res = await realWrite.call(this, p, text);
      olderLanded = true;
      return res;
    };
    await waitFor(() => store.bindings.writeInFlight('d1') || undefined, {
      describe: 'the pool write to be held on the pool',
    });
    expect(
      store.docEdits.findAndReplace('d1', { find: 'amber lamps', replace: 'sodium lamps' }).ok,
    ).toBe(true);
    expect(store.evictDoc('d1')).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('sodium lamps');
    release();
    await waitFor(() => olderLanded || undefined, { describe: 'the older pool write to land' });
    await waitForFile(path, (t) => t.includes('sodium lamps'));
    // timed: a late landing of the older bytes would show inside this window.
    await sleep(pastWriteBack());
    expect(readFileSync(path, 'utf8')).toContain('sodium lamps');
  });

  it('a pool write that misses its deadline and lands after an eviction flush is written over', async () => {
    // The flush ran inside the held write's deadline; the write then missed
    // it, quarantining the path, and landed. No doc owns the path any more,
    // so nothing polls it: the restore waits out the quarantine itself.
    expect(
      store.docEdits.findAndReplace('d1', { find: 'needs lamps', replace: 'needs amber lamps' }).ok,
    ).toBe(true);
    let entered = false;
    let olderLanded = false;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text) {
      if (!(p === path && text.includes('amber'))) return realWrite.call(this, p, text);
      entered = true;
      // `race` reads the deadline right after this call returns.
      boundFiles.deadlineMs = 1_000;
      queueMicrotask(() => {
        boundFiles.deadlineMs = 60_000;
      });
      await gate;
      const res = await realWrite.call(this, p, text);
      olderLanded = true;
      return res;
    };
    await waitFor(() => entered || undefined, { describe: 'the pool write to be held' });
    expect(
      store.docEdits.findAndReplace('d1', { find: 'amber lamps', replace: 'sodium lamps' }).ok,
    ).toBe(true);
    expect(store.evictDoc('d1')).toBe(true);
    // CONTROL: the flush ran before the deadline, so there is a flush to restore.
    expect(readFileSync(path, 'utf8')).toContain('sodium lamps');
    await waitFor(() => boundFiles.quarantined(path) || undefined, {
      describe: 'the held write to miss its deadline',
    });
    release();
    await waitFor(() => olderLanded || undefined, { describe: 'the older pool write to land' });
    expect(readFileSync(path, 'utf8')).toContain('amber lamps');
    boundFiles.reset();
    await waitForFile(path, (t) => t.includes('sodium lamps'));
  });
});
