/**
 * One writer per path, when the superseded writer's write is already on the
 * pool: it lands after the newer doc owns the path, or after its own binding
 * has gone. Those bytes are this server's, never an outside edit, and are
 * never owed: the doc that owns the path writes over them.
 *
 * Each case holds the write on the pool through a wrapped `guards.write` and
 * releases it at the point under test. Split out of
 * `one-writer-per-path.test.ts`; the fixtures are fictional and live under
 * temp dirs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDocIndex } from '../src/doc-index.ts';
import { DOC_STORE_TIMINGS } from '../src/doc-store-timings.ts';
import { DocStore } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { pastWriteBack, waitFor } from './wait-for.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const realWrite = boundFiles.guards.write;
const realDeadline = boundFiles.deadlineMs;

/** No write on the pool for either doc, and none armed. */
async function waitForSettled(store: DocStore, ...docIds: string[]): Promise<void> {
  await waitFor(
    () =>
      docIds.every(
        (id) => !store.bindings.writeInFlight(id) && !store.bindings.hasPendingWrite(id),
      ) || undefined,
    { describe: `no write in flight or armed for ${docIds.join(', ')}` },
  );
}

const DOC = `# Harborlight ferry

The first crossing leaves at dawn.
`;

describe('a superseded write that lands late', () => {
  const stores: DocStore[] = [];
  let root = '';
  let dataDir = '';

  function makeStore(): DocStore {
    const store = new DocStore({
      dataDir,
      sse: new SseBus(),
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
      decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
    });
    stores.push(store);
    return store;
  }

  beforeEach(() => {
    // Every case holds a write on the pool for as long as it needs, which on
    // a loaded runner outlasts the suite's scaled deadline (300ms). A held
    // write that times out is a different case, built on purpose below.
    boundFiles.deadlineMs = 60_000;
    root = mkdtempSync(join(tmpdir(), 'cw-two-sets-'));
    dataDir = mkdtempSync(join(tmpdir(), 'cw-two-sets-data-'));
  });

  afterEach(() => {
    // `simulateCrash` rather than `stop`: a stopped store still holds its
    // debounced `.ydoc` persist, which fires into a data dir this teardown
    // has already removed and prints a failure nobody caused.
    boundFiles.guards.write = realWrite;
    boundFiles.useStatForTests();
    boundFiles.deadlineMs = realDeadline;
    boundFiles.reset();
    for (const store of stores.splice(0)) store.simulateCrash();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('retires a write already on the pool: no owed marker, and the newer content stays on disk', async () => {
    // The race the case above only meets on a slow runner, built on purpose:
    // the older set's write is held on the pool while the newer set binds.
    // Before the fix the retired write was marked failed when it landed, the
    // next `.ydoc` save put `pendingFileWrite` back on its row, and the newer
    // set read the landed bytes back in as an outside edit.
    const path = join(root, 'held.md');
    writeFileSync(path, DOC);
    const store = makeStore();
    const older = store.getOrCreate('held-august', { type: 'markdown', sourceUrl: path });
    older.meta.createdAt = Date.now() - 14 * 24 * 60 * 60 * 1000;
    expect((await store.attachFileAsync('held-august', path)).ok).toBe(true);

    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
      if (p === path && text.includes('was cancelled')) await gate;
      return realWrite.call(this, p, text, onStamp);
    };
    expect(
      store.docEdits.findAndReplace('held-august', {
        find: 'leaves at dawn',
        replace: 'was cancelled',
      }).ok,
    ).toBe(true);
    await waitFor(() => store.bindings.writeInFlight('held-august') || undefined, {
      describe: "the older set's write to reach the pool",
    });

    const newer = store.getOrCreate('held-today', { type: 'markdown', sourceUrl: path });
    newer.meta.createdAt = Date.now();
    expect((await store.attachFileAsync('held-today', path)).ok).toBe(true);
    expect(store.bindings.pendingFileWrites().map((p) => p.docId)).not.toContain('held-august');

    // The held write lands now, over the newer set's file.
    release();
    await waitFor(() => !store.bindings.writeInFlight('held-august') || undefined, {
      describe: 'the retired write to land',
    });
    // A later `.ydoc` save of the older doc must not mark it as owing a write.
    expect(
      store.docEdits.findAndReplace('held-august', { find: 'cancelled', replace: 'postponed' }).ok,
    ).toBe(true);
    const ydoc = join(dataDir, 'held-august.ydoc');
    await waitFor(() => readFileSync(ydoc).includes(Buffer.from('postponed')) || undefined, {
      describe: "the older doc's .ydoc save",
    });
    expect(readDocIndex(dataDir, 'held-august')?.pendingFileWrite).toBeUndefined();

    // And disk ends on the newer set's content, not the retired write's.
    await waitForSettled(store, 'held-august', 'held-today');
    const onDisk = await waitFor(
      () => {
        const t = readFileSync(path, 'utf8');
        return t.includes('leaves at dawn') ? t : undefined;
      },
      { describe: "the newer set's content to be written back over the retired write" },
    );
    expect(onDisk).not.toContain('was cancelled');
    expect(store.getDoc('held-today')?.plainText).toContain('leaves at dawn');
    // timed: a read-back of the retired bytes would land inside this window.
    await sleep(pastWriteBack());
    expect(readFileSync(path, 'utf8')).toContain('leaves at dawn');
    expect(store.getDoc('held-today')?.plainText).not.toContain('was cancelled');
  });

  /** The older set bound and edited, its write held on the pool, and the
   *  newer set bound over it. `release` lets the held write land. */
  async function heldContest(name: string): Promise<{
    path: string;
    store: DocStore;
    older: string;
    newer: string;
    release: () => void;
  }> {
    const path = join(root, `${name}.md`);
    writeFileSync(path, DOC);
    const store = makeStore();
    const older = `${name}-august`;
    const newer = `${name}-today`;
    store.getOrCreate(older, { type: 'markdown', sourceUrl: path }).meta.createdAt =
      Date.now() - 14 * 24 * 60 * 60 * 1000;
    expect((await store.attachFileAsync(older, path)).ok).toBe(true);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
      if (p === path && text.includes('was cancelled')) await gate;
      return realWrite.call(this, p, text, onStamp);
    };
    expect(
      store.docEdits.findAndReplace(older, { find: 'leaves at dawn', replace: 'was cancelled' }).ok,
    ).toBe(true);
    await waitFor(() => store.bindings.writeInFlight(older) || undefined, {
      describe: "the older set's write to reach the pool",
    });
    store.getOrCreate(newer, { type: 'markdown', sourceUrl: path }).meta.createdAt = Date.now();
    expect((await store.attachFileAsync(newer, path)).ok).toBe(true);
    return { path, store, older, newer, release };
  }

  it('an outside edit right after a retired write lands is applied, not a conflict', async () => {
    // No poll until the outside save is on disk. One that found the retired
    // bytes first would have the newer set writing already, not just armed.
    const polls: Array<() => void> = [];
    const statNow = (p: string) => stat(p, { bigint: true });
    boundFiles.useStatForTests(
      (p) => new Promise((resolve, reject) => polls.push(() => statNow(p).then(resolve, reject))),
    );
    const { path, store, older, newer, release } = await heldContest('edited');
    // Taking the path armed a write of the newer set's own. Out of the way
    // first, or a slow runner has it on the pool when the save below comes.
    await waitForSettled(store, newer);
    release();
    // The moment the newer set has armed its write over the retired bytes,
    // somebody saves the file.
    await waitFor(
      () => {
        if (store.bindings.writeInFlight(older) || !store.bindings.hasPendingWrite(newer)) {
          return undefined;
        }
        writeFileSync(path, `${DOC}\nThe Riverbend ferry runs at noon.\n`);
        return true;
      },
      { describe: 'the newer set to arm its write over the retired bytes' },
    );
    boundFiles.useStatForTests();
    for (const poll of polls) poll();
    await waitFor(() => store.getDoc(newer)?.plainText.includes('Riverbend ferry') || undefined, {
      describe: 'the outside edit to be read into the newer doc',
    });
    expect(store.getSyncError(newer)).toBeUndefined();
    await waitForSettled(store, older, newer);
    expect(readFileSync(path, 'utf8')).toContain('Riverbend ferry');
  });

  it('a retired write that lands after its doc was evicted is still written over', async () => {
    const { path, store, older, newer, release } = await heldContest('evicted');
    expect(store.evictDoc(older)).toBe(true);
    release();
    const onDisk = await waitFor(
      () => {
        const t = readFileSync(path, 'utf8');
        return t.includes('leaves at dawn') && !store.bindings.hasPendingWrite(newer)
          ? t
          : undefined;
      },
      { describe: "the newer set's content to be written over the evicted doc's write" },
    );
    expect(onDisk).not.toContain('was cancelled');
    expect(store.getDoc(newer)?.plainText).not.toContain('was cancelled');
  });

  /** The newer set's write held on the pool while that doc rebinds elsewhere,
   *  so the older set has the path back. Only the held write gets `heldDeadlineMs`. */
  async function heldRebind(heldDeadlineMs: number) {
    const path = join(root, 'moving.md');
    const elsewhere = join(root, 'moved.md');
    writeFileSync(path, DOC);
    writeFileSync(elsewhere, DOC);
    const store = makeStore();
    store.getOrCreate('mov-older', { type: 'markdown', sourceUrl: path }).meta.createdAt =
      Date.now() - 14 * 24 * 60 * 60 * 1000;
    expect((await store.attachFileAsync('mov-older', path)).ok).toBe(true);
    store.getOrCreate('mov-newer', { type: 'markdown', sourceUrl: path }).meta.createdAt =
      Date.now();
    expect((await store.attachFileAsync('mov-newer', path)).ok).toBe(true);

    // The newer set's write is held on the pool while it rebinds elsewhere.
    let entered = false;
    let landed = false;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
      if (!(p === path && text.includes('leaves at noon')))
        return realWrite.call(this, p, text, onStamp);
      entered = true;
      // `race` reads the deadline right after this call returns, so only
      // this write gets it; every other pool call keeps the long one.
      boundFiles.deadlineMs = heldDeadlineMs;
      queueMicrotask(() => {
        boundFiles.deadlineMs = 60_000;
      });
      await gate;
      const res = await realWrite.call(this, p, text, onStamp);
      landed = true;
      return res;
    };
    expect(
      store.docEdits.findAndReplace('mov-newer', {
        find: 'leaves at dawn',
        replace: 'leaves at noon',
      }).ok,
    ).toBe(true);
    await waitFor(() => entered || undefined, {
      describe: "the newer set's write to reach the pool",
    });
    expect((await store.attachFileAsync('mov-newer', elsewhere)).ok).toBe(true);
    return { path, store, release, landed: () => landed };
  }

  it('a write still on the pool when its doc rebinds elsewhere is written over by the resumed owner', async () => {
    const { path, store, release, landed } = await heldRebind(60_000);
    // The older set has the path back and writes to it first.
    expect(
      store.docEdits.findAndReplace('mov-older', {
        find: 'leaves at dawn',
        replace: 'leaves at ten',
      }).ok,
    ).toBe(true);
    await waitFor(() => readFileSync(path, 'utf8').includes('leaves at ten') || undefined, {
      describe: "the resumed owner's write to reach the file",
    });
    // Then the held write lands over it.
    release();
    await waitFor(() => landed() || undefined, { describe: 'the held write to land' });
    await waitFor(() => readFileSync(path, 'utf8').includes('leaves at ten') || undefined, {
      describe: "the resumed owner's content to be written back over the held write",
    });
    expect(store.getDoc('mov-older')?.plainText).toContain('leaves at ten');
    expect(store.getDoc('mov-older')?.plainText).not.toContain('leaves at noon');
  });

  it('the resumed owner still writes over a held write that lands while its own write is on the pool', async () => {
    // The CI shape of the case above: the owner's rename has landed but its
    // callback has not run when the held write lands over it and is adopted.
    // The callback then recorded its own stamp over the adopted one, and the
    // owed rewrite read the held bytes as an outside edit and took them.
    const { path, store, release, landed } = await heldRebind(60_000);
    const held = boundFiles.guards.write;
    let ownerOut = () => {};
    const ownerGate = new Promise<void>((r) => {
      ownerOut = r;
    });
    let ownerHeld = false;
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
      const res = await held.call(this, p, text, onStamp);
      if (p === path && text.includes('leaves at ten') && !ownerHeld) {
        ownerHeld = true;
        await ownerGate;
      }
      return res;
    };
    expect(
      store.docEdits.findAndReplace('mov-older', {
        find: 'leaves at dawn',
        replace: 'leaves at ten',
      }).ok,
    ).toBe(true);
    await waitFor(
      () => (ownerHeld && readFileSync(path, 'utf8').includes('leaves at ten')) || undefined,
      {
        describe: "the owner's rename to land with its callback held",
      },
    );
    release();
    await waitFor(() => landed() || undefined, { describe: 'the held write to land' });
    // CONTROL: the held bytes are on disk while the owner's write is still out.
    expect(readFileSync(path, 'utf8')).toContain('leaves at noon');
    expect(store.bindings.writeInFlight('mov-older')).toBe(true);
    ownerOut();
    await waitFor(() => readFileSync(path, 'utf8').includes('leaves at ten') || undefined, {
      describe: "the resumed owner's content written back over the held write",
    });
    await waitForSettled(store, 'mov-older');
    expect(readFileSync(path, 'utf8')).not.toContain('leaves at noon');
    expect(store.getDoc('mov-older')?.plainText).toContain('leaves at ten');
    expect(store.getDoc('mov-older')?.plainText).not.toContain('leaves at noon');
  });

  it('a held write that misses the deadline and lands late is still written over by the resumed owner', async () => {
    // The CI shape: the held write blew the pool deadline, which quarantines
    // the path, and landed afterwards. Before the fix nothing followed a
    // write past its deadline: its bytes stayed on disk, and once the
    // quarantine lifted the poll read them as an outside edit to the older
    // set.
    const { path, store, release, landed } = await heldRebind(50);
    await waitFor(() => boundFiles.quarantined(path) || undefined, {
      describe: 'the held write to miss its deadline',
    });
    expect(
      store.docEdits.findAndReplace('mov-older', {
        find: 'leaves at dawn',
        replace: 'leaves at ten',
      }).ok,
    ).toBe(true);
    release();
    await waitFor(() => landed() || undefined, { describe: 'the held write to land' });
    // CONTROL: the late bytes are on disk, so what follows is a repair.
    expect(readFileSync(path, 'utf8')).toContain('leaves at noon');
    // The owner's write over them is refused while the path is quarantined…
    await waitFor(
      () =>
        (!store.bindings.hasPendingWrite('mov-older') &&
          store.bindings.hasFailedWrite('mov-older')) ||
        undefined,
      { describe: "the owner's write to be refused by the quarantine" },
    );
    expect(readFileSync(path, 'utf8')).toContain('leaves at noon');
    // …and goes out on the first stat after the quarantine ends.
    boundFiles.reset();
    await waitFor(
      () => {
        const t = readFileSync(path, 'utf8');
        return t.includes('leaves at ten') && !store.bindings.hasPendingWrite('mov-older')
          ? t
          : undefined;
      },
      { describe: "the resumed owner's content written over the late write" },
    );
    expect(store.getDoc('mov-older')?.plainText).toContain('leaves at ten');
    expect(store.getDoc('mov-older')?.plainText).not.toContain('leaves at noon');
    // Our own bytes, so no conflict and no backup of them as somebody's edit.
    expect(store.bindings.getSyncError('mov-older')?.message ?? '').not.toContain('collided');
  });

  it('an owed rewrite that FAILS is retried once when the path answers, not on every poll', async () => {
    const { path, store, release, landed } = await heldRebind(50);
    await waitFor(() => boundFiles.quarantined(path) || undefined, {
      describe: 'the held write to miss its deadline',
    });
    expect(
      store.docEdits.findAndReplace('mov-older', {
        find: 'leaves at dawn',
        replace: 'leaves at ten',
      }).ok,
    ).toBe(true);
    release();
    await waitFor(() => landed() || undefined, { describe: 'the held write to land' });
    await waitFor(
      () =>
        (!store.bindings.hasPendingWrite('mov-older') &&
          store.bindings.hasFailedWrite('mov-older')) ||
        undefined,
      { describe: "the owner's write to be refused by the quarantine" },
    );
    // The path answers again, but writing it now fails outright.
    let attempts = 0;
    const heldWrite = boundFiles.guards.write;
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
      if (p === path && text.includes('leaves at ten')) {
        attempts++;
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return heldWrite.call(this, p, text, onStamp);
    };
    boundFiles.reset();
    await waitFor(() => attempts > 0 || undefined, { describe: 'the one retry' });
    // timed: several poll ticks and write-backs; a retry per poll shows here.
    await sleep(4 * pastWriteBack() + 4 * DOC_STORE_TIMINGS.filePollMs);
    expect(attempts).toBe(1);
    expect(store.bindings.hasFailedWrite('mov-older')).toBe(true);
  });

  it("a write that misses the deadline and lands while still the doc's newest is recorded as saved", async () => {
    const path = join(root, 'slow.md');
    writeFileSync(path, DOC);
    const store = makeStore();
    store.getOrCreate('slow', { type: 'markdown', sourceUrl: path });
    expect((await store.attachFileAsync('slow', path)).ok).toBe(true);
    let entered = false;
    let landed = false;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, text, onStamp) {
      if (!(p === path && text.includes('leaves at noon')))
        return realWrite.call(this, p, text, onStamp);
      entered = true;
      boundFiles.deadlineMs = 50;
      queueMicrotask(() => {
        boundFiles.deadlineMs = 60_000;
      });
      await gate;
      const res = await realWrite.call(this, p, text, onStamp);
      landed = true;
      return res;
    };
    expect(
      store.docEdits.findAndReplace('slow', { find: 'leaves at dawn', replace: 'leaves at noon' })
        .ok,
    ).toBe(true);
    await waitFor(() => entered || undefined, { describe: 'the write to reach the pool' });
    await waitFor(() => boundFiles.quarantined(path) || undefined, {
      describe: 'the write to miss its deadline',
    });
    // CONTROL: missing the deadline marks the write failed.
    expect(store.bindings.hasFailedWrite('slow')).toBe(true);
    release();
    await waitFor(() => landed || undefined, { describe: 'the write to land' });
    await waitFor(() => !store.bindings.hasFailedWrite('slow') || undefined, {
      describe: 'the landed write to be recorded as saved',
    });
    expect(readFileSync(path, 'utf8')).toContain('leaves at noon');
    boundFiles.reset();
    // timed: once the quarantine lifts, a stamp left unrecorded reads as an edit here.
    await sleep(pastWriteBack() + 2 * DOC_STORE_TIMINGS.filePollMs);
    expect(store.bindings.getSyncError('slow')).toBeUndefined();
    expect(store.bindings.hasPendingWrite('slow')).toBe(false);
  });
});
