/**
 * The doc history's limit on disk (`doc-history/space.ts`): it stops at each
 * of its two limits, starts again by itself, and never touches an edit or a
 * file it already wrote. The volume is one the test shapes; the docs and the
 * recorder are real.
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statfsSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskHistoryStore, historyDir } from '../src/doc-history/log.ts';
import { DocHistory } from '../src/doc-history/recorder.ts';
import {
  FREE_MOST,
  FREE_SHARE,
  HISTORY_SHARE,
  HistorySpace,
  type Volume,
  pastLimit,
} from '../src/doc-history/space.ts';
import { MemoryDocStateStore } from '../src/doc-state/memory.ts';
import { DocStore, type LiveDoc } from '../src/doc-store.ts';
import { createServer } from '../src/server.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { appendParagraph, openPage } from './collab-core-page.ts';
import { DOC_KINDS } from './doc-state-docs.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const MB = 1024 ** 2;
const dirs: string[] = [];
const stores: DocStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AUTHOR = { kind: 'person', id: 'person-alice', name: 'Alice' } as const;

/** A live markdown doc recorded onto a volume the test can reshape. */
function setup(volume: Volume, dataDir = mkdtempSync(join(tmpdir(), 'cw-history-space-'))) {
  dirs.push(dataDir);
  const disk = { read: async (): Promise<Volume> => ({ ...volume }) };
  const space = new HistorySpace({
    dataDir,
    store: new DiskHistoryStore(dataDir),
    readVolume: () => disk.read(),
  });
  const history = new DocHistory({
    store: space.store,
    paused: () => space.pausedFor !== null,
    inScope: () => true,
    scopeTtlMs: 0,
  });
  const store = new DocStore({
    dataDir,
    docState: new MemoryDocStateStore(),
    sse: new SseBus(),
    webhooks: createWebhookDispatcher({ onLog: () => {} }),
    onDocWired: (doc) => history.attach(doc),
  });
  stores.push(store);
  const kind = DOC_KINDS.find((k) => k.kind === 'markdown doc');
  if (!kind) throw new Error('no markdown doc fixture');
  kind.build(store);
  const doc = store.get(kind.docId) as LiveDoc;
  const text = doc.ydoc.getText('content');
  const type = (words: string) => text.insert(0, `${words}. `);
  const kinds = () => history.versions(doc.docId).map((v) => v.kind);
  return { volume, disk, dataDir, space, history, doc, text, type, kinds };
}

const roomy = (): Volume => ({ total: 1000 * MB, free: 900 * MB });

describe('pastLimit', () => {
  it('stops at a share of the volume, and at too little free space', () => {
    const machine = { total: 974 * MB, free: 900 * MB };
    expect(pastLimit(machine, 146 * MB)).toBe(null);
    expect(pastLimit(machine, 147 * MB)).toBe('history-size');
    // A third of the volume, about 321 MB, with no history to back up.
    expect(pastLimit({ ...machine, free: 322 * MB }, 0)).toBe(null);
    expect(pastLimit({ ...machine, free: 321 * MB }, 0)).toBe('free-space');
    // The backup stages the history twice, so 50 MB of it needs 100 MB more.
    expect(pastLimit({ ...machine, free: 422 * MB }, 50 * MB)).toBe(null);
    expect(pastLimit({ ...machine, free: 421 * MB }, 50 * MB)).toBe('free-space');
  });

  it('keeps recording on a big volume that is 90% full', () => {
    const big = { total: 233_752 * MB, free: 23_482 * MB };
    expect(pastLimit(big, 1000 * MB)).toBe(null);
    // The same volume does stop once 2 GB and the backup's copies are at risk.
    expect(pastLimit({ ...big, free: 4_000 * MB }, 1000 * MB)).toBe('free-space');
  });
});

describe('the room a stopped limit needs before recording starts again', () => {
  const machine = { total: 974 * MB, free: 834 * MB };

  it('holds the limit that stopped it, and only that one', () => {
    // Between the size limit (146 MB) and a tenth under it (131 MB).
    expect(pastLimit(machine, 140 * MB, 'history-size')).toBe('history-size');
    expect(pastLimit(machine, 131 * MB, 'history-size')).toBe(null);
    // A dip in free space must not leave the size limit holding instead.
    expect(pastLimit({ ...machine, free: 500 * MB }, 140 * MB)).toBe('free-space');
    expect(pastLimit(machine, 140 * MB, 'free-space')).toBe(null);
  });
});

describe('recording on a volume with a limit', () => {
  it('records while there is room (the control of the cases below)', async () => {
    const s = setup(roomy());
    await s.space.check();
    const before = s.kinds().length;
    s.type('Harborlight');
    s.type('Riverbend');
    expect(s.kinds().slice(before)).toEqual(['update', 'update']);
  });

  it('stops for low space, keeps the edits, and goes on from a full copy', async () => {
    const s = setup(roomy());
    await s.space.check();
    s.type('Harborlight');
    const kept = s.kinds();
    const size = s.history.sizeOf(s.doc.docId);

    s.volume.free = 100 * MB;
    await s.space.check();
    expect(s.space.pausedFor).toBe('free-space');
    s.type('Typed while paused');
    expect(s.text.toString()).toStartWith('Typed while paused. Harborlight. ');
    // Nothing added, and nothing taken away.
    expect(s.kinds()).toEqual(kept);
    expect(s.history.sizeOf(s.doc.docId)).toBe(size);

    s.volume.free = 900 * MB;
    await s.space.check();
    expect(s.space.pausedFor).toBe(null);
    s.type('Riverbend');
    expect(s.kinds().slice(kept.length)).toEqual(['base', 'update']);
    const read = (seq: number) => {
      const { doc } = s.history.read(s.doc.docId, { seq });
      const words = doc.getText('content').toString();
      doc.destroy();
      return words;
    };
    expect(read(kept.length - 1)).toStartWith('Harborlight. ');
    expect(read(kept.length)).toStartWith('Typed while paused. Harborlight. ');
    expect(read(kept.length + 1)).toBe(s.text.toString());
  });

  it('restores a version from before the gap, while stopped and after it', async () => {
    const s = setup(roomy());
    await s.space.check();
    s.type('Harborlight');
    const target = s.kinds().length - 1;
    const wanted = s.text.toString();

    s.volume.free = 100 * MB;
    await s.space.check();
    s.type('Typed while paused');
    // Restored, with no record of its own.
    expect(s.history.restore(s.doc, target, AUTHOR).seq).toBe(null);
    expect(s.text.toString()).toBe(wanted);
    s.type('Saltmarsh');

    s.volume.free = 900 * MB;
    await s.space.check();
    const { seq } = s.history.restore(s.doc, target, AUTHOR);
    expect(s.text.toString()).toBe(wanted);
    expect(s.kinds().slice(target + 1)).toEqual(['base', 'restore']);
    const now = s.history.read(s.doc.docId, { seq: seq ?? -1 });
    expect(now.doc.getText('content').toString()).toBe(wanted);
    now.doc.destroy();
  });

  it('stops at its share of the volume, by the bytes it appends', async () => {
    // Free space is ample throughout, so only the share can stop it.
    const s = setup({ total: 1_000_000, free: 900_000 });
    await s.space.check();
    expect(s.space.pausedFor).toBe(null);
    for (let i = 0; i < 100 && !s.space.pausedFor; i++) s.type('x'.repeat(5_000));
    // No reading of the volume in between: the running size stopped it.
    expect(s.space.pausedFor).toBe('history-size');
    const size = s.history.sizeOf(s.doc.docId);
    expect(size).toBeGreaterThan(1_000_000 * HISTORY_SHARE);
    s.type('One more');
    expect(s.history.sizeOf(s.doc.docId)).toBe(size);
    // A destroyed doc gives its room back.
    s.history.forget(s.doc.docId);
    expect(s.space.pausedFor).toBe(null);
  });

  it('counts the history an earlier run left on disk', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-space-'));
    mkdirSync(historyDir(dataDir), { recursive: true });
    const file = join(historyDir(dataDir), 'saltmarsh.yhist');
    writeFileSync(file, new Uint8Array(200_000));
    const s = setup({ total: 1_000_000, free: 1_000_000 }, dataDir);
    await s.space.check();
    expect(s.space.pausedFor).toBe('history-size');
  });

  it('counts a doc written before and during the walk at its size on disk', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-space-'));
    mkdirSync(historyDir(dataDir), { recursive: true });
    writeFileSync(join(historyDir(dataDir), 'saltmarsh.yhist'), new Uint8Array(300_000));
    const s = setup({ total: 1_000_000, free: 1_000_000 }, dataDir);
    // 100 KB before the walk starts, which twice would be over the limit.
    s.type('x'.repeat(100_000));
    const checked = s.space.check();
    // The older history goes while the walk runs: it must not take the new
    // doc's bytes off with it, nor stay counted.
    s.space.store.remove('saltmarsh');
    await checked;
    expect(s.space.pausedFor).toBe(null);
    s.type('x'.repeat(50_000));
    expect(s.space.pausedFor).toBe('history-size');
  });

  /** A folder read the test ends by hand, having found `found`. */
  function heldWalk(volume: Volume, found: Record<string, number>) {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-space-'));
    dirs.push(dataDir);
    let begin = () => {};
    const begun = new Promise<void>((res) => {
      begin = res;
    });
    let end = () => {};
    const held = new Promise<Map<string, number>>((res) => {
      end = () => res(new Map(Object.entries(found)));
    });
    let walks = 0;
    const space = new HistorySpace({
      dataDir,
      store: new DiskHistoryStore(dataDir),
      readVolume: async () => volume,
      readFolder: () => {
        walks += 1;
        begin();
        return held;
      },
    });
    return { space, begun, end, walks: () => walks };
  }

  it('counts bytes appended while the folder is being read', async () => {
    const w = heldWalk({ total: 1_000_000, free: 1_000_000 }, { saltmarsh: 100_000 });
    const checked = w.space.check();
    await w.begun;
    // The walk has passed this doc's place in the folder and never saw it.
    w.space.store.append('riverbend', 0, new Uint8Array(60_000));
    w.end();
    await checked;
    expect(w.space.pausedFor).toBe('history-size');
  });

  it('shares one folder read between checks that overlap', async () => {
    const w = heldWalk({ total: 1_000_000, free: 1_000_000 }, { saltmarsh: 100_000 });
    const first = w.space.check();
    await w.begun;
    const second = w.space.check();
    w.end();
    await Promise.all([first, second]);
    expect(w.walks()).toBe(1);
    expect(w.space.pausedFor).toBe(null);
  });

  it('stops for low space before the folder has been read', async () => {
    const w = heldWalk({ total: 1_000_000, free: 100_000 }, {});
    const checked = w.space.check();
    await w.begun;
    expect(w.space.pausedFor).toBe('free-space');
    w.end();
    await checked;
  });

  it('gives no seq for a restore whose full copy used up the room', async () => {
    const s = setup({ total: 1_000_000, free: 1_000_000 });
    await s.space.check();
    s.type('x'.repeat(60_000));
    const target = s.kinds().length - 1;
    // A gap, so the next change writes a full copy before it.
    s.volume.free = 0;
    await s.space.check();
    s.type('x'.repeat(40_000));
    s.volume.free = 1_000_000;
    await s.space.check();
    expect(s.space.pausedFor).toBe(null);
    const before = s.kinds().length;
    expect(s.history.restore(s.doc, target, AUTHOR).seq).toBe(null);
    // Control: the full copy is there, and is not the restore.
    expect(s.kinds().slice(before)).toEqual(['base']);
    expect(s.space.pausedFor).toBe('history-size');
  });

  it('counts the folder once when two checks overlap', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-space-'));
    mkdirSync(historyDir(dataDir), { recursive: true });
    // Under the limit counted once, over it counted twice.
    const file = join(historyDir(dataDir), 'saltmarsh.yhist');
    writeFileSync(file, new Uint8Array(100_000));
    const s = setup({ total: 1_000_000, free: 1_000_000 }, dataDir);
    await Promise.all([s.space.check(), s.space.check()]);
    expect(s.space.pausedFor).toBe(null);
  });

  it('says once that it stopped and once that it started, and does not flap', async () => {
    const said = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = setup({ total: 1000 * MB, free: 1000 * MB * FREE_SHARE - MB });
      const lines = () =>
        said.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[doc-history]'));
      await s.space.check();
      await s.space.check();
      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toContain('low on space');
      // Just over the line is not enough to start again; a tenth over is.
      s.volume.free += 10 * MB;
      await s.space.check();
      expect(s.space.pausedFor).toBe('free-space');
      s.volume.free += 40 * MB;
      await s.space.check();
      expect(s.space.pausedFor).toBe(null);
      expect(lines()).toHaveLength(2);
      expect(lines()[1]).toContain('recording again');
    } finally {
      said.mockRestore();
    }
  });

  it('keeps recording when the volume cannot be read, and says so once', async () => {
    const said = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = setup(roomy());
      s.disk.read = async () => {
        throw new Error('no statfs here');
      };
      await s.space.check();
      await s.space.check();
      const before = s.kinds().length;
      s.type('Harborlight');
      expect(s.kinds().length).toBeGreaterThan(before);
      expect(said.mock.calls.filter((c) => String(c[0]).includes('free space'))).toHaveLength(1);
    } finally {
      said.mockRestore();
    }
  });

  it('logs nothing for a check still running when the server stops', async () => {
    const said = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = setup(roomy());
      s.disk.read = async () => {
        throw new Error('the folder is gone');
      };
      const checked = s.space.check();
      s.space.stop();
      await checked;
      expect(said).not.toHaveBeenCalled();
    } finally {
      said.mockRestore();
    }
  });

  it('is what a running server records by', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-space-'));
    dirs.push(dataDir);
    mkdirSync(historyDir(dataDir), { recursive: true });
    // An empty file with a length past the limit of this test's own volume.
    const { blocks, bsize } = statfsSync(dataDir);
    const big = join(historyDir(dataDir), 'saltmarsh.yhist');
    writeFileSync(big, '');
    truncateSync(big, Math.ceil(blocks * bsize * HISTORY_SHARE) + MB);
    const handle = createServer({
      port: 0,
      dataDir,
      collabCore: true,
      collabCoreDefault: true,
      requireSignInToWrite: false,
    });
    try {
      await waitFor(() => handle.docHistory.paused, { describe: 'the server to stop recording' });
      const base = `http://127.0.0.1:${handle.port}`;
      const ws = await seedBoard(base, { name: 'Harborlight' });
      const path = join(dataDir, 'riverbend.md');
      writeFileSync(path, '# Riverbend\n\nIntro.\n');
      const r = await fetch(`${base}/workspaces/${ws}/docs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ docId: 'riverbend', type: 'markdown', sourceUrl: path }),
      });
      const { docId } = (await r.json()) as { docId: string };
      const page = openPage(`ws://127.0.0.1:${handle.port}/workspaces/${ws}/docs/${docId}/y`, base);
      await page.ready;
      appendParagraph(page.ydoc, 'Typed while paused');
      // The edit reaches the file; nothing reaches the history.
      await waitFor(() => readFileSync(path, 'utf8').includes('Typed while paused'), {
        describe: 'the edit in the file',
      });
      page.close();
      expect(handle.docHistory.versions(docId)).toEqual([]);
    } finally {
      await handle.stop();
    }
  });

  it("reads this machine's own volume when nobody hands it one", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cw-history-space-'));
    dirs.push(dataDir);
    const said = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await new HistorySpace({ dataDir, store: new DiskHistoryStore(dataDir) }).check();
      expect(said.mock.calls.filter((c) => String(c[0]).includes('cannot read'))).toEqual([]);
    } finally {
      said.mockRestore();
    }
    expect(FREE_MOST).toBe(2048 * MB);
  });
});
