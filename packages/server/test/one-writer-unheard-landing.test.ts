/**
 * A pool write lands on disk before this thread hears of it. Anything that
 * looks at the file in that gap, or that finishes a look begun before it,
 * must not take the server's own bytes for an outside edit: the doc that owns
 * the path would lose its content to the doc it replaced.
 *
 * CI met these by chance in `one-writer-retired-write.test.ts` ("applied
 * external edit", then the superseded text in the owner's doc). Here each
 * order is built on purpose, by holding the one syscall whose timing decides
 * it. The fixtures are fictional and live under temp dirs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  type BigIntStats,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocStore } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { waitFor } from './wait-for.ts';

const realWrite = boundFiles.guards.write;
const realRead = boundFiles.guards.read;
const realDeadline = boundFiles.deadlineMs;

const DOC = `# Harborlight ferry

The first crossing leaves at dawn.
`;
const OLD = 'was cancelled';

/** A promise and the call that resolves it. */
function gate(): { open: () => void; opened: Promise<void> } {
  let open = () => {};
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}

describe('a write that landed and has not been heard of', () => {
  let store: DocStore;
  let root = '';
  let dataDir = '';
  let path = '';

  beforeEach(() => {
    boundFiles.deadlineMs = 60_000;
    root = mkdtempSync(join(tmpdir(), 'cw-unheard-'));
    dataDir = mkdtempSync(join(tmpdir(), 'cw-unheard-data-'));
    path = join(root, 'ferry.md');
    writeFileSync(path, DOC);
    store = new DocStore({
      dataDir,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
      decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
    });
  });

  afterEach(() => {
    boundFiles.guards.write = realWrite;
    boundFiles.guards.read = realRead;
    boundFiles.useStatForTests();
    boundFiles.deadlineMs = realDeadline;
    boundFiles.reset();
    store.simulateCrash();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  const disk = () => readFileSync(path, 'utf8');
  const text = (id: string) => store.getDoc(id)?.plainText ?? '';
  const edit = (id: string, find: string, replace: string) =>
    expect(store.docEdits.findAndReplace(id, { find, replace }).ok).toBe(true);
  const settled = (id: string) =>
    waitFor(() => !store.bindings.writeInFlight(id) && !store.bindings.hasPendingWrite(id), {
      describe: `no write in flight or armed for ${id}`,
    });
  async function bind(id: string, createdAt: number): Promise<void> {
    store.getOrCreate(id, { type: 'markdown', sourceUrl: path }).meta.createdAt = createdAt;
    expect((await store.attachFileAsync(id, path)).ok).toBe(true);
  }

  /** The poll never learns anything: every stat stays out until teardown. */
  const blindPoll = () => boundFiles.useStatForTests(() => new Promise<BigIntStats>(() => {}));

  /**
   * An older doc's write is on disk, over the file of the newer doc that took
   * the path, and the server has not been told: `heard` lets it hear.
   */
  async function landedUnheard(): Promise<{ heard: () => void }> {
    const go = gate();
    const heard = gate();
    let landed = false;
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, body) {
      if (!(p === path && body.includes(OLD))) return realWrite.call(this, p, body);
      await go.opened;
      const res = await realWrite.call(this, p, body);
      landed = true;
      await heard.opened;
      return res;
    };
    await bind('ferry-august', Date.now() - 14 * 24 * 60 * 60 * 1000);
    edit('ferry-august', 'leaves at dawn', OLD);
    await waitFor(() => store.bindings.writeInFlight('ferry-august'), {
      describe: "the older doc's write to reach the pool",
    });
    await bind('ferry-today', Date.now());
    await settled('ferry-today');
    go.open();
    await waitFor(() => landed, { describe: "the older doc's write to land" });
    return { heard: heard.open };
  }

  it('is written over by a flush whose own look at the file finds it', async () => {
    blindPoll();
    const { heard } = await landedUnheard();
    // CONTROL: the superseded bytes are on disk, and nothing has answered yet.
    expect(disk()).toContain(OLD);
    expect(store.bindings.writeInFlight('ferry-august')).toBe(true);
    edit('ferry-today', 'first crossing', 'early crossing');
    await settled('ferry-today');
    expect(text('ferry-today')).toContain('early crossing leaves at dawn');
    expect(disk()).toContain('early crossing leaves at dawn');
    expect(store.getSyncError('ferry-today')).toBeUndefined();
    heard();
    await settled('ferry-august');
    await settled('ferry-today');
    expect(text('ferry-today')).not.toContain(OLD);
    expect(disk()).toContain('early crossing leaves at dawn');
  });

  it('is written over when the poll finds it', async () => {
    const { heard } = await landedUnheard();
    // Nobody edits the newer doc: only the poll can have looked.
    await waitFor(() => disk().includes('leaves at dawn'), {
      describe: "the newer doc's content written back over the superseded bytes",
    });
    expect(text('ferry-today')).not.toContain(OLD);
    heard();
    await settled('ferry-august');
    await settled('ferry-today');
    expect(text('ferry-today')).not.toContain(OLD);
    expect(disk()).toContain('leaves at dawn');
  });

  it('is written over when a read begun before it comes back after it', async () => {
    // The resumed owner's order in CI. A slow stat made the poll read the
    // owner's own bytes again; the held write landed while that read was out,
    // and the read then put the older stamp back over the one just adopted.
    const elsewhere = join(root, 'moved.md');
    writeFileSync(elsewhere, DOC);
    await bind('mov-older', Date.now() - 14 * 24 * 60 * 60 * 1000);
    await bind('mov-newer', Date.now());
    const go = gate();
    let out = false;
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, body) {
      if (p === path && body.includes('leaves at noon')) {
        out = true;
        await go.opened;
      }
      return realWrite.call(this, p, body);
    };
    edit('mov-newer', 'leaves at dawn', 'leaves at noon');
    await waitFor(() => out, { describe: "the newer doc's write to reach the pool" });
    expect((await store.attachFileAsync('mov-newer', elsewhere)).ok).toBe(true);

    // The poll's next stat of the path keeps the stamp from before the
    // owner's write, and answers after it.
    const statAnswers = gate();
    let statsHeld = 0;
    let statOpen = false;
    boundFiles.useStatForTests(async (p) => {
      const st = await stat(p, { bigint: true });
      if (p !== path) return st;
      if (statOpen) return new Promise<BigIntStats>(() => {});
      statsHeld++;
      await statAnswers.opened;
      return st;
    });
    await waitFor(() => statsHeld > 0, { describe: 'a stat from before the write' });
    edit('mov-older', 'leaves at dawn', 'leaves at ten');
    await waitFor(() => disk().includes('leaves at ten'), {
      describe: "the owner's write to land",
    });
    await settled('mov-older');

    const readAnswers = gate();
    let readOut = false;
    boundFiles.guards.read = async function (this: typeof boundFiles.guards, p) {
      const res = await realRead.call(this, p);
      if (p === path) {
        readOut = true;
        await readAnswers.opened;
      }
      return res;
    };
    statOpen = true;
    statAnswers.open();
    await waitFor(() => readOut, { describe: 'the read the late stat asked for' });
    go.open();
    await waitFor(() => store.bindings.hasPendingWrite('mov-older'), {
      describe: 'the held write to land and the owner to owe a rewrite',
    });
    // CONTROL: the superseded bytes are on disk with the read still out.
    expect(disk()).toContain('leaves at noon');
    readAnswers.open();

    await settled('mov-older');
    expect(text('mov-older')).toContain('leaves at ten');
    expect(disk()).toContain('leaves at ten');
  });

  it('does not stop an edit from being saved when the file was only touched', async () => {
    // The same stat-before-write look, finding a new stamp on bytes it knows.
    blindPoll();
    await bind('ferry', Date.now());
    edit('ferry', 'leaves at dawn', 'leaves at ten');
    // In the edit's own turn, so the flush is what meets the touch.
    const later = new Date(Date.now() + 5_000);
    utimesSync(path, later, later);
    expect(disk()).toContain('leaves at dawn');
    await waitFor(() => disk().includes('leaves at ten'), {
      describe: 'the edit to reach the touched file',
    });
    expect(store.getSyncError('ferry')).toBeUndefined();
  });
});
