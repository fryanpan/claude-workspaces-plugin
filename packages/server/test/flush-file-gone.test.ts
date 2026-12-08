/**
 * A write-back that fires while the poll's read is pending, onto a file that
 * has gone.
 *
 * The write-back runs a pending reconcile first (the read-debounce guard in
 * `writeBoundFileNow`). When the file has gone by then, or a path guard now
 * refuses it, that reconcile reads nothing and answers `missing`. The write
 * used to return there, so the edit reached no disk, marked no failed write
 * and raised no syncError. Without a pending read the same write goes ahead.
 * On CI this left `board-socket-lead-binds` waiting 10s for a refusal that
 * was never raised: a late stat had armed the read just before the flush.
 *
 * Deterministic: an injected clock lets `get()` stat on demand, as in
 * `git-ops-vs-bound.test.ts`, and `flush()` runs the write-back synchronously
 * in the macrotask after that stat armed the read.
 */
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOC_STORE_TIMINGS } from '../src/doc-store-timings.ts';
import { DocStore } from '../src/doc-store.ts';
import { boundFiles } from '../src/slow-fs.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { waitFor } from './wait-for.ts';

const DOC = `# Saltmarsh tide table

High water is at six.
`;

let dataDir = '';
let path = '';
let clock = 0;
let store: DocStore;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-file-gone-'));
  path = join(dataDir, 'tides.md');
  writeFileSync(path, DOC);
  clock = Date.now();
  store = new DocStore({
    dataDir,
    sse: new SseBus(),
    webhooks: createWebhookDispatcher({ onLog: () => {} }),
    decorateDocMeta: (m) => ({ ...m, reviewUrl: `http://test/review/${m.docId}` }),
    now: () => clock,
  });
  store.getOrCreate('d-tides', { type: 'markdown', sourceUrl: path });
  expect(store.attachFile('d-tides', path).ok).toBe(true);
});

afterEach(() => {
  store.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

it('a flush onto a file that went while its read was pending still writes the edit', async () => {
  // An outside save the poll will see, which arms the read debounce. Right
  // after that stat answers, and before the debounce runs, the file goes, an
  // edit is made and the write-back flushes. The edit comes last so that no
  // write-back timer can fire first, however slow the stat.
  writeFileSync(path, `${DOC}\nLow water is at noon.\n`);
  const realStat = boundFiles.statMtime.bind(boundFiles);
  let flushed = () => {};
  const done = new Promise<void>((r) => {
    flushed = r;
  });
  let edited = false;
  let armed = false;
  const stat = spyOn(boundFiles, 'statMtime').mockImplementation(async (p: string) => {
    const res = await realStat(p);
    if (p === path && !armed) {
      armed = true;
      // A macrotask: after the poll's callback has armed the read, before
      // the read debounce fires.
      setTimeout(() => {
        unlinkSync(path);
        edited = store.docEdits.findAndReplace('d-tides', {
          find: 'at six',
          replace: 'at seven',
        }).ok;
        store.flush();
        flushed();
      }, 0);
    }
    return res;
  });
  try {
    clock += DOC_STORE_TIMINGS.filePollMs;
    expect(store.get('d-tides')).toBeDefined();
    await done;
  } finally {
    stat.mockRestore();
  }

  expect(edited).toBe(true);
  expect(existsSync(path)).toBe(true);
  expect(readFileSync(path, 'utf8')).toContain('High water is at seven.');
  expect(store.bindings.hasPendingWrite('d-tides')).toBe(false);
});

it('a flush onto a file that is there but cannot be read leaves the outside save pending', async () => {
  // The counter-case. The pending reconcile answers 'missing' for a file it
  // could not read as well as for one that went. The file is still there,
  // holding an outside save nobody has read, so the flush must not write over
  // it, nor mark it seen: the next poll has to read it and keep both sides.
  writeFileSync(path, `${DOC}\nLow water is at noon.\n`);
  const realStat = boundFiles.statMtime.bind(boundFiles);
  let flushed = () => {};
  const done = new Promise<void>((r) => {
    flushed = r;
  });
  let edited = false;
  let armed = false;
  const unreadable = spyOn(boundFiles.guards, 'readSync').mockImplementation(() => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  });
  const stat = spyOn(boundFiles, 'statMtime').mockImplementation(async (p: string) => {
    const res = await realStat(p);
    if (p === path && !armed) {
      armed = true;
      setTimeout(() => {
        edited = store.docEdits.findAndReplace('d-tides', {
          find: 'at six',
          replace: 'at seven',
        }).ok;
        store.flush();
        flushed();
      }, 0);
    }
    return res;
  });
  try {
    clock += DOC_STORE_TIMINGS.filePollMs;
    expect(store.get('d-tides')).toBeDefined();
    await done;
  } finally {
    stat.mockRestore();
    unreadable.mockRestore();
  }
  expect(edited).toBe(true);
  expect(readFileSync(path, 'utf8')).toContain('Low water is at noon.');

  // The file reads again. The next poll must see the save it has not read:
  // the live edit is reasserted and the outside version backed up, rather
  // than both sitting unnoticed until a later flush writes over noon.
  const backups = join(dataDir, 'clobber-backups');
  await waitFor(
    () => {
      clock += DOC_STORE_TIMINGS.filePollMs;
      store.get('d-tides');
      const keptNoon =
        (store.getDoc('d-tides')?.plainText ?? '').includes('noon') ||
        (existsSync(backups) &&
          readdirSync(backups).some((f) =>
            readFileSync(join(backups, f), 'utf8').includes('noon'),
          ));
      return keptNoon || undefined;
    },
    { describe: 'the outside save to be read once the file reads again' },
  );
});
