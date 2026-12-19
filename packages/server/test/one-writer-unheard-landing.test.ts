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
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
  /** Answers every stat and read a test held. One left out for good counts as a leaked
   *  pool thread for the rest of the process, and four of those refuse every
   *  later file's reads. */
  const answers: Array<() => void> = [];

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
    for (const answer of answers.splice(0)) answer();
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

  /** A stat that stays out until teardown. */
  const heldStat = () =>
    new Promise<BigIntStats>((resolve, reject) => {
      answers.push(() => void stat(tmpdir(), { bigint: true }).then(resolve, reject));
    });
  /** The poll never learns anything. */
  const blindPoll = () => boundFiles.useStatForTests(heldStat);
  const backups = () => {
    const dir = join(dataDir, 'clobber-backups');
    return existsSync(dir) ? readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')) : [];
  };

  /**
   * A poll read of the file, held twice: before it looks, until `look`, and
   * with what it saw in hand, until `answer`. `looked` says it has seen.
   */
  async function heldPollRead() {
    const look = gate();
    const answer = gate();
    let out = 0;
    let looked = false;
    let answered = false;
    boundFiles.guards.read = async function (this: typeof boundFiles.guards, p) {
      if (p !== path) return realRead.call(this, p);
      // Only the first read is to see the file. A stat already out can still
      // ask for another, and that one waits for teardown.
      if (out++ > 0) {
        await new Promise<void>((r) => answers.push(r));
        return realRead.call(this, p);
      }
      blindPoll();
      await look.opened;
      const res = await realRead.call(this, p);
      looked = true;
      await answer.opened;
      answered = true;
      return res;
    };
    const later = new Date(Date.now() + 5_000);
    utimesSync(path, later, later);
    await waitFor(() => out > 0, { describe: 'the poll to read the touched file' });
    return {
      look: look.open,
      looked: () => looked,
      answer: async () => {
        answer.open();
        await waitFor(() => answered, { describe: 'the held read to come back' });
        // Its callbacks run before the next timer does.
        await new Promise((r) => setTimeout(r, 0));
      },
    };
  }

  /**
   * An older doc's write is on disk, over the file of the newer doc that took
   * the path, and the server has not been told: `heard` lets it hear.
   */
  async function landedUnheard(): Promise<{ heard: () => void }> {
    const go = gate();
    const heard = gate();
    let landed = false;
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, body, onStamp) {
      if (!(p === path && body.includes(OLD))) return realWrite.call(this, p, body, onStamp);
      await go.opened;
      const res = await realWrite.call(this, p, body, onStamp);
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
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, body, onStamp) {
      if (p === path && body.includes('leaves at noon')) {
        out = true;
        await go.opened;
      }
      return realWrite.call(this, p, body, onStamp);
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
      if (statOpen) return heldStat();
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

  it("is not what a person's own save of the same text is taken for", async () => {
    // The older doc's write never gets as far as the disk. Somebody puts that
    // version back by hand, and theirs is an edit like any other.
    const go = gate();
    let held = '';
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, body, onStamp) {
      if (p === path && body.includes(OLD)) {
        held = body;
        await go.opened;
      }
      return realWrite.call(this, p, body, onStamp);
    };
    await bind('ferry-august', Date.now() - 14 * 24 * 60 * 60 * 1000);
    edit('ferry-august', 'leaves at dawn', OLD);
    await waitFor(() => held !== '', { describe: "the older doc's write to reach the pool" });
    await bind('ferry-today', Date.now());
    edit('ferry-today', 'leaves at dawn', 'leaves at ten');
    await waitFor(() => disk().includes('leaves at ten'), { describe: "the newer doc's save" });
    await settled('ferry-today');

    writeFileSync(path, held);
    await waitFor(() => text('ferry-today').includes(OLD), {
      describe: 'the restored version to be read in',
    });
    expect(disk()).toBe(held);
    go.open();
    await settled('ferry-august');
  });

  it('keeps a copy of an outside edit that only a dropped read ever saw', async () => {
    await bind('ferry', Date.now());
    const read = await heldPollRead();
    const go = gate();
    let out = false;
    boundFiles.guards.write = async function (this: typeof boundFiles.guards, p, body, onStamp) {
      // Only this save: the case before can leave a write of its own behind.
      if (p === path && body.includes('leaves at ten')) {
        out = true;
        await go.opened;
      }
      return realWrite.call(this, p, body, onStamp);
    };
    edit('ferry', 'leaves at dawn', 'leaves at ten');
    await waitFor(() => out, { describe: 'the save to reach the pool' });
    // Past the save's own look at the file, and before its rename.
    const outside = DOC.replace('leaves at dawn', 'leaves from Saltmarsh');
    writeFileSync(path, outside);
    read.look();
    await waitFor(read.looked, { describe: 'the read to pick up the outside edit' });
    go.open();
    await waitFor(() => disk().includes('leaves at ten'), { describe: 'the save to land' });
    await settled('ferry');
    // CONTROL: the outside edit is gone from the file and nobody has a copy.
    expect(backups()).toEqual([]);

    await read.answer();
    expect(backups()).toEqual([outside]);
    expect(store.getSyncError('ferry')?.message).toContain('clobber-backups');
    expect(text('ferry')).toContain('leaves at ten');
  });

  for (const stopped of [false, true]) {
    const name = stopped
      ? 'keeps a copy without looking at a file that has stopped answering'
      : 'leaves an outside edit still in the file to the next poll';
    it(name, async () => {
      await bind('ferry', Date.now());
      const read = await heldPollRead();
      edit('ferry', 'leaves at dawn', 'leaves at ten');
      await waitFor(() => disk().includes('leaves at ten'), { describe: 'the save to land' });
      await settled('ferry');
      const outside = DOC.replace('leaves at dawn', 'leaves from Saltmarsh');
      writeFileSync(path, outside);
      read.look();
      await waitFor(read.looked, { describe: 'the read to pick up the outside edit' });
      const asked = boundFiles.quarantined;
      if (stopped) boundFiles.quarantined = () => true;
      try {
        await read.answer();
      } finally {
        boundFiles.quarantined = asked;
      }
      expect(disk()).toBe(outside);
      expect(backups()).toEqual(stopped ? [outside] : []);
    });
  }

  it("does not report the doc's own earlier save as an outside edit", async () => {
    await bind('ferry', Date.now());
    const read = await heldPollRead();
    edit('ferry', 'leaves at dawn', 'leaves at nine');
    await waitFor(() => disk().includes('leaves at nine'), { describe: 'the first save' });
    await settled('ferry');
    read.look();
    await waitFor(read.looked, { describe: 'the read to pick up the first save' });
    edit('ferry', 'leaves at nine', 'leaves at ten');
    await waitFor(() => disk().includes('leaves at ten'), { describe: 'the second save' });
    await settled('ferry');
    await read.answer();
    expect(backups()).toEqual([]);
    expect(store.getSyncError('ferry')).toBeUndefined();
    expect(disk()).toContain('leaves at ten');
  });
});
