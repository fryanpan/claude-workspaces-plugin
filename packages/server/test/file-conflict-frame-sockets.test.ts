/**
 * `file-conflict-frame.ts` over stand-in sockets: which of a doc's sockets a
 * conflict reaches, what it says when the backup failed, and that it is no
 * event, so an agent watching the doc is told once. Over the real server:
 * `file-conflict-frame.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as decoding from 'lib0/decoding';
import { DocStore, type FeedbackWs } from '../src/doc-store.ts';
import { MSG_FILE_CONFLICT, sendFileConflict } from '../src/file-conflict-frame.ts';
import type { AccessRole } from '../src/share/board-access.ts';
import { SseBus } from '../src/sse.ts';
import { createWebhookDispatcher } from '../src/webhooks.ts';
import { pastExternalRead, pastWriteBack, waitFor } from './wait-for.ts';

/** A socket stamped with `data`, and the conflicts it was sent. */
function socket(data: Partial<FeedbackWs['data']>) {
  const heard: unknown[] = [];
  const ws = {
    data: { docId: 'd1', ...data },
    sendBinary: (bytes: Uint8Array) => {
      const dec = decoding.createDecoder(bytes);
      if (decoding.readVarUint(dec) !== MSG_FILE_CONFLICT) return;
      heard.push(JSON.parse(decoding.readVarString(dec)));
    },
  } as unknown as FeedbackWs;
  return { ws, heard };
}

const access = (role: AccessRole) => ({
  access: { role, workspaceId: 'w-harbor', mode: () => 'enforce' as const },
});

describe('which sockets a conflict reaches', () => {
  it('reaches only the pages of people who may edit', () => {
    const sockets = {
      owner: socket(access('owner')),
      editor: socket({ ...access('edit'), core: true }),
      commenter: socket(access('comment')),
      viewer: socket(access('view')),
      readOnly: socket({ ...access('owner'), readOnly: true }),
      presenceOnly: socket({ ...access('owner'), presenceOnly: true }),
      agent: socket({ ...access('edit'), agent: true }),
      noLevel: socket({}),
    };
    sendFileConflict(
      Object.values(sockets).map((s) => s.ws),
      true,
    );
    const heard = Object.entries(sockets).filter(([, s]) => s.heard.length > 0);
    expect(heard.map(([who]) => who)).toEqual(['owner', 'editor']);
  });

  it('goes on past a socket that throws', () => {
    const broken = socket(access('edit'));
    broken.ws.sendBinary = () => {
      throw new Error('closed');
    };
    const next = socket(access('edit'));
    sendFileConflict([broken.ws, next.ws], true);
    expect(next.heard).toEqual([{ backup: true }]);
  });
});

describe('a conflict in a doc store', () => {
  let dataDir: string;
  let path: string;
  let sse: SseBus;
  let docStore: DocStore;
  const page = () => {
    const s = socket(access('edit'));
    docStore.get('d1')?.conns.add(s.ws);
    return s;
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-file-conflict-'));
    path = join(dataDir, 'ferry.md');
    writeFileSync(path, '# Riverbend\n\nThe ferry runs hourly.\n');
    sse = new SseBus();
    docStore = new DocStore({
      dataDir,
      sse,
      webhooks: createWebhookDispatcher({ onLog: () => {} }),
    });
    docStore.getOrCreate('d1', { type: 'markdown', sourceUrl: path });
    expect(docStore.attachFile('d1', path).ok).toBe(true);
  });

  afterEach(() => {
    docStore.simulateCrash();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const edit = () =>
    expect(
      docStore.docEdits.findAndReplace('d1', { find: 'hourly', replace: 'twice a day' }).ok,
    ).toBe(true);
  const changeFile = () => writeFileSync(path, '# Riverbend\n\nThe ferry is out of service.\n');

  it('tells the open page once, and the event stream only what it was told before', () => {
    const { heard } = page();
    edit();
    changeFile();
    const before = sse.eventsOn('d1').length;
    expect(docStore.bindings.reconcileNow('d1')).toBe('conflict');
    expect(heard).toEqual([{ backup: true }]);
    const events = sse.eventsOn('d1').slice(before);
    expect(events.map((e) => (e.payload as { event: string }).event)).toEqual(['doc.sync_error']);
  });

  it('says when the file’s version could not be saved', () => {
    const { heard } = page();
    // A file where the backups' folder goes, so no backup can be written.
    writeFileSync(join(dataDir, 'clobber-backups'), '');
    edit();
    changeFile();
    expect(docStore.bindings.reconcileNow('d1')).toBe('conflict');
    expect(heard).toEqual([{ backup: false }]);
  });

  it('says nothing to the page of a doc whose file belongs to a newer doc', () => {
    // Bound second, so this one writes the file and `d1` does not.
    const newer = docStore.getOrCreate('d2', { type: 'markdown', sourceUrl: path });
    newer.meta.createdAt = Date.now() + 60_000;
    expect(docStore.attachFile('d2', path).ok).toBe(true);
    const { heard } = page();
    edit();
    changeFile();
    expect(docStore.bindings.reconcileNow('d1')).toBe('conflict');
    expect(heard).toEqual([]);
  });

  it('says it once: the write-back that follows adds nothing', async () => {
    const { heard } = page();
    edit();
    changeFile();
    // Found by the server's own write-back or poll, not by this test.
    await waitFor(() => heard.length > 0, { describe: 'the page to hear' });
    await waitFor(() => readFileSync(path, 'utf8').includes('twice a day'), {
      describe: 'the edit in the file',
    });
    // timed: past the next look at the file, where a second report would come.
    await new Promise((r) => setTimeout(r, pastExternalRead() + pastWriteBack()));
    expect(heard).toEqual([{ backup: true }]);
  });

  it('says nothing for a change the doc takes in', () => {
    const { heard } = page();
    changeFile();
    expect(docStore.bindings.reconcileNow('d1')).toBe('apply');
    expect(heard).toEqual([]);
  });
});
