/**
 * `machine:move-board` between two real servers on loopback, each on a
 * throwaway data dir. The source holds the board being moved (Harborlight)
 * and one that stays (Riverbend); the target already holds its own board
 * (Saltmarsh). The move goes through `moveBoard` with a loopback target in
 * place of the project machine: stop the target's server, import, boot it
 * again. Nothing leaves loopback; no Fly, Cloudflare or prod.
 *
 * The docs' files are moved away before the target boots, so what the target
 * answers can only have come from the bundle, as on a machine that never had
 * the Mac's repos.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MoveRefused,
  exportBoard,
  importBoard,
} from '../../../infra/project-machine/board-bundle.ts';
import { boardPrint, loopbackGet } from '../../../infra/project-machine/board-print.ts';
import {
  readImportRecord,
  replaceBoard,
  writeImportRecord,
} from '../../../infra/project-machine/board-replace.ts';
import { type MoveTarget, moveBoard } from '../../../infra/project-machine/move-board.ts';
import { type BootedBin, bootBin, stopBin as stop } from './boot-bin.ts';
import { waitFor } from './wait-for.ts';

const scratch = mkdtempSync(join(tmpdir(), 'cw-move-board-'));
const children: ChildProcess[] = [];

afterAll(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  rmSync(scratch, { recursive: true, force: true });
});

type Server = BootedBin;

/** A real server on the data dir, on a port it picks itself (see boot-bin.ts). */
function boot(dataDir: string): Promise<Server> {
  return bootBin({ dataDir, children, env: { HOME: join(scratch, 'home') } });
}

function api(base: string) {
  const host = `localhost:${new URL(base).port}`;
  return async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { host, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
}

/**
 * A target on this machine: the move stops it, imports, and boots it again.
 * Its import records live in `<dataDir>-imports`, as `/data/board-imports` on a machine.
 */
function loopbackTarget(dataDir: string, start: Server): MoveTarget & { server: () => Server } {
  let server = start;
  const imports = `${dataDir}-imports`;
  return {
    describe: 'the loopback target',
    server: () => server,
    async holds(boardId) {
      const res = await fetch(`${server.base}/workspaces/${boardId}?format=json`, {
        headers: { host: `localhost:${new URL(server.base).port}` },
      });
      return res.status === 200;
    },
    async importBundle(bundleDir, boardId, supersede) {
      await stop(server.child);
      try {
        if (!supersede) return importBoard(bundleDir, dataDir);
        return replaceBoard(bundleDir, dataDir, imports, boardId, supersede.stamp).superseded.dir;
      } finally {
        server = await boot(dataDir);
      }
    },
    print(boardId, limits) {
      return boardPrint(loopbackGet(server.base), dataDir, boardId, limits);
    },
    async recordImport(boardId) {
      const print = await boardPrint(loopbackGet(server.base), dataDir, boardId);
      writeImportRecord(imports, boardId, print);
    },
    async recordedPrint(boardId) {
      return readImportRecord(imports, boardId);
    },
  };
}

const DOCS = [
  {
    docId: 'harborlight-plan',
    file: 'plan.md',
    markdown: '# Harborlight plan\n\nThe ferry moves to spring.\n',
  },
  {
    docId: 'harborlight-notes',
    file: 'notes.md',
    markdown: '# Notes\n\nSaltmarsh survey on Thursday.\n',
  },
];

describe('machine:move-board', () => {
  const sourceDir = join(scratch, 'source');
  const targetDir = join(scratch, 'target');
  const repo = join(scratch, 'repo');
  let source: Server;
  let target: ReturnType<typeof loopbackTarget>;
  let boardId = '';
  let stayId = '';
  let keepId = '';
  const docIds: string[] = [];
  // The board and target a failed move left behind: the copy is stale.
  let staleId = '';
  let stale: ReturnType<typeof loopbackTarget>;

  it('moves a board with its docs, threads, tasks and logs, and archives the source', async () => {
    mkdirSync(sourceDir);
    mkdirSync(targetDir);
    mkdirSync(repo);
    for (const d of DOCS) writeFileSync(join(repo, d.file), d.markdown);
    source = await boot(sourceDir);
    const src = api(source.base);
    boardId = (
      (await src('POST', '/workspaces', { name: 'Harborlight' })).workspace as { id: string }
    ).id;
    stayId = ((await src('POST', '/workspaces', { name: 'Riverbend' })).workspace as { id: string })
      .id;
    for (const d of DOCS) {
      const made = await src('POST', `/workspaces/${boardId}/docs`, {
        docId: d.docId,
        type: 'markdown',
        sourceUrl: join(repo, d.file),
        title: d.file,
      });
      docIds.push(String(made.docId));
    }
    const task = (
      await src('POST', `/workspaces/${boardId}/tasks`, {
        assignee: 'Alice',
        title: 'File the Saltmarsh survey',
      })
    ).task as { id: string };
    await src('PUT', `/workspaces/${boardId}/goals`, {
      author: 'Alice',
      goals: [{ title: 'Ship the ferry plan' }],
    });
    await src('POST', `/workspaces/${boardId}/docs/${docIds[0]}/threads/by_find`, {
      author: 'Alice',
      text: 'Is spring right?',
      find: 'The ferry moves',
    });
    await src('POST', `/workspaces/${boardId}/agents/harborlight-agent/notes`, {
      kind: 'status',
      text: 'Working on the Harborlight plan.',
    });
    await waitFor(
      () =>
        docIds.every((d) => existsSync(join(sourceDir, `${d}.ydoc`))) &&
        existsSync(join(sourceDir, 'workspaces', `${boardId}.events.jsonl`)) &&
        existsSync(join(sourceDir, 'workspaces', `${boardId}.agent-notes.jsonl`))
          ? true
          : null,
      { timeout: 15_000, describe: 'the docs and both logs on disk' },
    );

    const tgt = await boot(targetDir);
    keepId = (
      (await api(tgt.base)('POST', '/workspaces', { name: 'Saltmarsh' })).workspace as {
        id: string;
      }
    ).id;
    target = loopbackTarget(targetDir, tgt);

    // The target never had the Mac's repo.
    const lines: string[] = [];
    const moved = moveBoard({
      boardId,
      source: { dataDir: sourceDir, base: source.base },
      target: {
        ...target,
        importBundle: async (dir, id) => {
          renameSync(repo, `${repo}-away`);
          await target.importBundle(dir, id);
        },
      },
      log: (l) => lines.push(l),
    });
    const r = await moved;
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.archived).toBe(true);
    // Every bound file comes back as a binding, for the sync.
    expect(r.manifest.bindings.map((b) => b.docId).sort()).toEqual([...docIds].sort());

    const t = api(target.server().base);
    const ws = (await t('GET', `/workspaces/${boardId}?format=json`)).workspace as {
      name: string;
      docIds: string[];
      goals: { title: string }[];
    };
    expect(ws.name).toBe('Harborlight');
    expect(ws.docIds.sort()).toEqual([...docIds].sort());
    expect(ws.goals.map((g) => g.title)).toEqual(['Ship the ferry plan']);
    const plan = await t('GET', `/workspaces/${boardId}/docs/${docIds[0]}/content`);
    expect(String(plan.plainText)).toContain('The ferry moves to spring.');
    const threads = (await t('GET', `/workspaces/${boardId}/docs/${docIds[0]}/threads`))
      .threads as {
      comments: { text: string }[];
    }[];
    expect(threads.map((th) => th.comments[0]?.text)).toEqual(['Is spring right?']);
    const tasks = (await t('GET', `/workspaces/${boardId}/tasks?format=json`)).tasks as {
      id: string;
    }[];
    expect(tasks.map((x) => x.id)).toEqual([task.id]);

    // No Mac path reached the target's data dir.
    const leaked = readdirSync(targetDir, { recursive: true, encoding: 'utf8' }).filter((p) => {
      const full = join(targetDir, p);
      try {
        return readFileSync(full, 'latin1').includes(repo);
      } catch {
        return false;
      }
    });
    expect(leaked).toEqual([]);
    // The target's own board is untouched.
    expect(
      ((await t('GET', `/workspaces/${keepId}?format=json`)).workspace as { name: string }).name,
    ).toBe('Saltmarsh');

    // The source board is archived, never removed, and the other board stays.
    const s = api(source.base);
    const archived = (await s('GET', `/workspaces/${boardId}?format=json`)).workspace as {
      retiredAt?: number;
    };
    expect(typeof archived.retiredAt).toBe('number');
    expect(existsSync(join(sourceDir, `${docIds[0]}.ydoc`))).toBe(true);
    const stay = (await s('GET', `/workspaces/${stayId}?format=json`)).workspace as {
      retiredAt?: number;
    };
    expect(stay.retiredAt).toBeUndefined();
  }, 120_000);

  it('refuses a target that already holds the board, and changes nothing', async () => {
    const before = readdirSync(targetDir).sort();
    await expect(
      moveBoard({
        boardId,
        source: { dataDir: sourceDir, base: source.base },
        target,
        log: () => {},
      }),
    ).rejects.toThrow(/already holds board/);
    expect(readdirSync(targetDir).sort()).toEqual(before);
    // The import itself refuses too, server or no server.
    const bundle = join(scratch, 'again');
    exportBoard(sourceDir, boardId, bundle);
    expect(() => importBoard(bundle, targetDir)).toThrow(MoveRefused);
  }, 60_000);

  it('does not archive the source when the target answers differently', async () => {
    const src = api(source.base);
    const id = (
      (await src('POST', '/workspaces', { name: 'Riverbend drift' })).workspace as {
        id: string;
      }
    ).id;
    await src('POST', `/workspaces/${id}/tasks`, {
      assignee: 'Bob',
      title: 'Chart the Riverbend tide',
    });
    const other = join(scratch, 'target-drift');
    mkdirSync(other);
    const drift = loopbackTarget(other, await boot(other));
    const lines: string[] = [];
    const r = await moveBoard({
      boardId: id,
      source: { dataDir: sourceDir, base: source.base },
      target: {
        ...drift,
        // A target that lost a task on the way.
        importBundle: async (dir, b) => {
          const rec = join(dir, 'files', 'workspaces', `${b}.tasks.json`);
          const parsed = JSON.parse(readFileSync(rec, 'utf8')) as { tasks: unknown[] };
          parsed.tasks = [];
          const copy = join(scratch, 'drift-bundle');
          cpSync(dir, copy, { recursive: true });
          writeFileSync(
            join(copy, 'files', 'workspaces', `${b}.tasks.json`),
            JSON.stringify(parsed),
          );
          // The altered file no longer matches its hash, so the import refuses it.
          await expect(drift.importBundle(copy, b)).rejects.toThrow(/altered/);
          await drift.importBundle(dir, b);
          // A task the source never had.
          await api(drift.server().base)('POST', `/workspaces/${b}/tasks`, {
            assignee: 'Bob',
            title: 'A Saltmarsh task the source never had',
          });
        },
      },
      log: (l) => lines.push(l),
    });
    expect(r.ok).toBe(false);
    expect(r.archived).toBe(false);
    const ws = (await src('GET', `/workspaces/${id}?format=json`)).workspace as {
      retiredAt?: number;
    };
    expect(ws.retiredAt).toBeUndefined();
  }, 120_000);
  it('does not archive the source when it changes while the target imports', async () => {
    const src = api(source.base);
    const id = (
      (await src('POST', '/workspaces', { name: 'Riverbend late edit' })).workspace as {
        id: string;
      }
    ).id;
    const taskId = (
      (await src('POST', `/workspaces/${id}/tasks`, { assignee: 'Bob', title: 'Sound the bar' }))
        .task as { id: string }
    ).id;
    const other = join(scratch, 'target-late');
    mkdirSync(other);
    const late = loopbackTarget(other, await boot(other));
    staleId = id;
    stale = late;
    const lines: string[] = [];
    const r = await moveBoard({
      boardId: id,
      source: { dataDir: sourceDir, base: source.base },
      target: {
        ...late,
        importBundle: async (dir, b) => {
          await late.importBundle(dir, b);
          // A review item filed on the Mac after the export: no doc, thread or
          // task title changes, so only exporting again can see it.
          await src('POST', `/workspaces/${b}/tasks/${taskId}/review-items`, {
            review: {
              shape: 'decision',
              headline: 'Which Riverbend channel do we sound first?',
              options: [
                { id: 'o-1', label: 'The north channel' },
                { id: 'o-2', label: 'The south channel' },
              ],
            },
            author: { id: 'agent-riverbend', name: 'Riverbend', kind: 'agent' },
          });
          // The record is written on a debounce; a real import takes minutes.
          const record = join(sourceDir, 'workspaces', `${b}.tasks.json`);
          await waitFor(() => readFileSync(record, 'utf8').includes('Riverbend channel'));
        },
      },
      log: (l) => lines.push(l),
    });
    expect(r.archived).toBe(false);
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/source changed during import: the board record/);
    const ws = (await src('GET', `/workspaces/${id}?format=json`)).workspace as {
      retiredAt?: number;
    };
    expect(ws.retiredAt).toBeUndefined();
  }, 120_000);
  it('replaces the copy a failed move left, saving it, when nobody used it', async () => {
    const lines: string[] = [];
    const r = await moveBoard({
      boardId: staleId,
      source: { dataDir: sourceDir, base: source.base },
      target: stale,
      replaceStale: true,
      stamp: '20261201T090000Z',
      log: (l) => lines.push(l),
    });
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(lines).toContain('target copy: unchanged since its import, so it can be replaced');
    expect(r.archived).toBe(true);
    const saved = join(scratch, 'target-late-imports', staleId, 'superseded-20261201T090000Z');
    expect(r.superseded).toBe(saved);
    // The earlier copy is moved aside whole, with the record it was judged by.
    expect(existsSync(join(saved, 'files', 'workspaces', `${staleId}.tasks.json`))).toBe(true);
    expect(existsSync(join(saved, 'imported-print.json'))).toBe(true);
    // The new copy carries the review item the old one lacked, and a new record.
    const record = readFileSync(
      join(scratch, 'target-late', 'workspaces', `${staleId}.tasks.json`),
      'utf8',
    );
    expect(record).toContain('Riverbend channel');
    expect(readImportRecord(join(scratch, 'target-late-imports'), staleId)).not.toBeNull();
  }, 120_000);

  it('refuses to replace a copy somebody used since its import, and moves nothing', async () => {
    const src = api(source.base);
    const id = (
      (await src('POST', '/workspaces', { name: 'Riverbend in use' })).workspace as { id: string }
    ).id;
    await src('POST', `/workspaces/${id}/tasks`, { assignee: 'Bob', title: 'Buoy the bar' });
    const other = join(scratch, 'target-used');
    mkdirSync(other);
    const used = loopbackTarget(other, await boot(other));
    // A failed move: imported and recorded, then the source changed, so not archived.
    const first = await moveBoard({
      boardId: id,
      source: { dataDir: sourceDir, base: source.base },
      target: {
        ...used,
        importBundle: async (dir, b, sup) => {
          const out = await used.importBundle(dir, b, sup);
          await src('POST', `/workspaces/${b}/tasks`, { assignee: 'Bob', title: 'A late edit' });
          await waitFor(() =>
            readFileSync(join(sourceDir, 'workspaces', `${b}.tasks.json`), 'utf8').includes(
              'A late edit',
            )
              ? true
              : null,
          );
          return out;
        },
      },
      log: () => {},
    });
    expect(first.archived).toBe(false);
    // Somebody works on the machine's copy.
    await api(used.server().base)('POST', `/workspaces/${id}/tasks`, {
      assignee: 'Alice',
      title: 'Saltmarsh work done on the machine',
    });
    // The task's own doc is written on a debounce; wait for it, so the listing is settled.
    const record = join(other, 'workspaces', `${id}.tasks.json`);
    await waitFor(() => (readFileSync(record, 'utf8').includes('Saltmarsh work') ? true : null));
    const before = readdirSync(other)
      .filter((n) => !n.startsWith('task:'))
      .sort();
    const lines: string[] = [];
    await expect(
      moveBoard({
        boardId: id,
        source: { dataDir: sourceDir, base: source.base },
        target: used,
        replaceStale: true,
        stamp: '20261201T091500Z',
        log: (l) => lines.push(l),
      }),
    ).rejects.toThrow(/changed since it was imported/);
    expect(lines.join('\n')).toMatch(/target copy since its import: FAIL tasks: 1 -> 2/);
    expect(
      readdirSync(other)
        .filter((n) => !n.startsWith('task:'))
        .sort(),
    ).toEqual(before);
    // The used copy stays in place, with the work done on it.
    expect(readFileSync(record, 'utf8')).toContain('Saltmarsh work done on the machine');
    expect(existsSync(join(`${other}-imports`, id, 'superseded-20261201T091500Z'))).toBe(false);
    const ws = (await api(source.base)('GET', `/workspaces/${id}?format=json`)).workspace as {
      retiredAt?: number;
    };
    expect(ws.retiredAt).toBeUndefined();
  }, 120_000);
});
