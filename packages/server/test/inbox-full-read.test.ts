/**
 * The order needs a full read behind it (`inbox/full-read.ts`): what counts
 * as reading the whole list, how long that lasts, and when a full recheck is
 * due. The second half drives the two inbox routes over the real store with
 * one clock the test moves. Who may call them is `inbox-posters.test.ts` and
 * `inbox-readback-routes.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InboxBodies } from '../src/inbox/bodies.ts';
import { parseInboxConfig } from '../src/inbox/config.ts';
import { FullReads } from '../src/inbox/full-read.ts';
import { type InboxReadback, inboxReadback } from '../src/inbox/readback.ts';
import { InboxStore } from '../src/inbox/store.ts';
import { type InboxRoutesContext, handleInboxRoutes } from '../src/routes/inbox.ts';
import { TaskStore } from '../src/tasks.ts';
import { NOW, row } from './inbox-fixtures.ts';

const MINUTE = 60_000;
const READER = 'agent-reader';
const POSTER = 'agent-saltmarsh';

let clock: number;
beforeEach(() => {
  clock = NOW;
});

describe('what counts as a full read', () => {
  const reads = () => new FullReads(() => clock);

  it('is every page from the first to the one with no next', () => {
    const r = reads();
    r.page(READER, 0, 20);
    expect(r.isFresh(READER)).toBe(false);
    r.page(READER, 20, 38);
    expect(r.isFresh(READER)).toBe(false);
    r.page(READER, 38, undefined);
    expect(r.isFresh(READER)).toBe(true);
  });

  it('is one page when the list fits on it', () => {
    const r = reads();
    r.page(READER, 0, undefined);
    expect(r.isFresh(READER)).toBe(true);
  });

  it('is not the last page alone, nor a chain with a page skipped', () => {
    const r = reads();
    r.page(READER, 40, undefined);
    expect(r.isFresh(READER)).toBe(false);
    r.page(READER, 0, 20);
    r.page(READER, 40, undefined);
    expect(r.isFresh(READER)).toBe(false);
    // The skipped page, and then the one after it, finish the same chain.
    r.page(READER, 20, 40);
    r.page(READER, 40, undefined);
    expect(r.isFresh(READER)).toBe(true);
  });

  it('follows the new answer when the last page is read again', () => {
    const r = reads();
    r.page(READER, 0, 20);
    r.page(READER, 20, 38);
    // The same page again, with longer rows, so one fewer fits.
    r.page(READER, 20, 37);
    r.page(READER, 37, undefined);
    expect(r.isFresh(READER)).toBe(true);
  });

  it('is not a chain left for ten minutes between pages', () => {
    const r = reads();
    r.page(READER, 0, 20);
    clock += 10 * MINUTE;
    r.page(READER, 20, undefined);
    expect(r.isFresh(READER)).toBe(false);
    // CONTROL: a slow chain with no gap that long counts.
    r.page(READER, 0, 20);
    clock += 9 * MINUTE;
    r.page(READER, 20, 40);
    clock += 9 * MINUTE;
    r.page(READER, 40, undefined);
    expect(r.isFresh(READER)).toBe(true);
  });

  it('lasts thirty minutes, and a new chain does not end it early', () => {
    const r = reads();
    r.page(READER, 0, undefined);
    clock += 30 * MINUTE;
    r.page(READER, 0, 20);
    expect(r.isFresh(READER)).toBe(true);
    clock += 1;
    expect(r.isFresh(READER)).toBe(false);
  });

  it('belongs to the agent that read', () => {
    const r = reads();
    r.page(READER, 0, undefined);
    expect(r.isFresh(POSTER)).toBe(false);
    expect(r.recheckDue(POSTER)).toBeDefined();
  });
});

describe('when a full recheck is due', () => {
  /** Whether one is due at `at`, after a full read that finished at `read`. */
  const dueAfter = (read: string | undefined, at: string): string | undefined => {
    const r = new FullReads(() => clock);
    if (read !== undefined) {
      clock = Date.parse(read);
      r.page(READER, 0, undefined);
    }
    clock = Date.parse(at);
    return r.recheckDue(READER);
  };

  it('is from 07:00 and from 13:00 Pacific until a full read finishes', () => {
    // 2 October 2026 is daylight time: 07:00 is 14:00Z and 13:00 is 20:00Z.
    expect(dueAfter('2026-10-02T13:59:00Z', '2026-10-02T13:59:30Z')).toBeUndefined();
    expect(dueAfter('2026-10-02T13:59:00Z', '2026-10-02T14:00:00Z')).toContain('07:00 Pacific');
    expect(dueAfter('2026-10-02T14:00:00Z', '2026-10-02T19:59:00Z')).toBeUndefined();
    expect(dueAfter('2026-10-02T19:59:00Z', '2026-10-02T20:00:00Z')).toContain('13:00 Pacific');
    // Past midnight the last boundary is still yesterday's 13:00.
    expect(dueAfter('2026-10-02T20:05:00Z', '2026-10-03T13:59:00Z')).toBeUndefined();
    expect(dueAfter('2026-10-02T19:59:00Z', '2026-10-03T13:59:00Z')).toContain('13:00 Pacific');
  });

  it('keeps to the Pacific clock in standard time', () => {
    expect(dueAfter('2026-12-02T14:59:00Z', '2026-12-02T14:59:30Z')).toBeUndefined();
    expect(dueAfter('2026-12-02T14:59:00Z', '2026-12-02T15:00:00Z')).toContain('07:00 Pacific');
  });

  it('is due when no full read is known, as after a restart', () => {
    expect(dueAfter(undefined, '2026-10-02T15:00:00Z')).toContain('07:00 Pacific');
  });
});

describe('through the routes', () => {
  let dir: string;
  let store: InboxStore;
  let taskStore: TaskStore;
  let ctx: InboxRoutesContext;
  let lines: string[];
  let closed: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-full-read-'));
    store = new InboxStore(dir, () => clock);
    taskStore = new TaskStore({ dataDir: dir });
    lines = [];
    closed = [];
    const { config } = parseInboxConfig({ readerAgentId: READER, posterAgentIds: [POSTER] });
    ctx = {
      store,
      bodies: new InboxBodies(dir),
      replies: {} as InboxRoutesContext['replies'],
      readback: (offset) =>
        inboxReadback({
          store,
          taskStore,
          projects: [],
          isPrivate: () => false,
          now: clock,
          offset,
        }),
      fullReads: new FullReads(() => clock),
      config: () => config,
      goalIsLive: () => true,
      runs: {
        getWorkspace: () => ({}),
        getTask: (id) =>
          ({ id, workspaceId: 'w-harbor', recurrenceOf: 't-rule', status: 'todo' }) as never,
        ownerIdOf: () => READER,
        transition: (id) => {
          closed.push(id);
          return { ok: true };
        },
      },
      agentName: (id) => id,
      refuseNonLocal: () => null,
      authorizeAgent: () => ({ ok: true }) as never,
      j: (status, body) => Response.json(body, { status }),
      safeJson: async (req) => (await req.json()) as Record<string, unknown>,
      now: () => clock,
      log: (line) => lines.push(line),
    };
  });
  afterEach(() => {
    taskStore.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const send = async (path: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(path, 'http://localhost');
    const res = await handleInboxRoutes(ctx, {
      req: new Request(url, init),
      pathname: url.pathname,
      visitor: undefined,
      ownerProven: () => false,
      requestOrigin: () => undefined,
    });
    if (!res) throw new Error('the inbox routes declined');
    return res;
  };
  type Answer = {
    order?: { placed: number; ignored?: number; reason?: string; message?: string };
    recheckDue?: string;
    run?: unknown;
    accepted: number;
  };
  const post = async (body: Record<string, unknown>, agentId = READER): Promise<Answer> => {
    const res = await send('/inbox/rows', {
      method: 'POST',
      body: JSON.stringify({ agentId, pass: 'p1', rows: [], ...body }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Answer;
  };
  const page = async (offset?: number, agentId = READER): Promise<InboxReadback> => {
    const at = offset === undefined ? '' : `&offset=${offset}`;
    return (await (await send(`/inbox/rows?agentId=${agentId}${at}`)).json()) as InboxReadback;
  };
  /** Every page, as the tool tells the reader to; answers how many. */
  const readAll = async (): Promise<number> => {
    let pages = 1;
    for (let p = await page(); p.nextOffset !== undefined; p = await page(p.nextOffset)) pages += 1;
    return pages;
  };
  const seed = async (count: number): Promise<string[]> => {
    const rows = Array.from({ length: count }, () => row());
    await post({ rows });
    return rows.map((r) => r.dedupeKey as string);
  };

  it('keeps the last order when the list was not read, and takes the rest of the post', async () => {
    const [a = '', b = ''] = await seed(2);
    await readAll();
    expect((await post({ order: [a, b] })).order).toEqual({ placed: 2, ignored: 0 });
    const before = store.order();

    clock += 31 * MINUTE;
    const fresh = row({ purpose: 'Asks for the Riverbend keys' });
    const out = await post({
      rows: [fresh],
      order: [fresh.dedupeKey, b, a],
      run: { workspaceId: 'w-harbor', taskId: 't-walk' },
    });
    expect(store.order()).toEqual(before);
    expect(out.accepted).toBe(1);
    expect(store.list().map((r) => r.dedupeKey)).toContain(fresh.dedupeKey as string);
    expect(closed).toEqual(['t-walk']);
    expect(out.order).toMatchObject({ placed: 0, reason: 'no-full-read' });
    expect(out.order?.message).toContain('read_inbox_rows');

    const told = lines.filter((l) => l.includes('order not used'));
    expect(told).toHaveLength(1);
    expect(told[0]).not.toContain('Riverbend');

    // It does what the answer says, and the same order is taken.
    await readAll();
    const again = await post({ order: [fresh.dedupeKey, b, a] });
    expect(again.order).toEqual({ placed: 3, ignored: 0 });
    expect(store.order()?.keys).toEqual([fresh.dedupeKey as string, b, a]);
  });

  it('needs every page of a long list, not the first', async () => {
    const keys = await seed(25);
    const first = await page();
    expect(first.nextOffset).toBe(20);
    expect((await post({ order: keys.slice(0, 2) })).order?.reason).toBe('no-full-read');
    expect(store.order()).toBeUndefined();
    await page(first.nextOffset);
    expect((await post({ order: keys.slice(0, 2) })).order).toEqual({ placed: 2, ignored: 0 });
  });

  it('does not count a read by another agent', async () => {
    const [a] = await seed(1);
    const refused = await send(`/inbox/rows?agentId=${POSTER}`);
    expect(refused.status).toBe(403);
    expect((await post({ order: [a] })).order?.reason).toBe('no-full-read');
  });

  it('tells the reader a recheck is due until it has read the whole list', async () => {
    await seed(25);
    // 08:00 Pacific, and nothing read since the server started.
    expect((await post({ rows: [row()] })).recheckDue).toContain('07:00 Pacific');
    await page();
    expect((await post({ rows: [row()] })).recheckDue).toContain('07:00 Pacific');
    expect(await readAll()).toBe(2);
    expect(await post({ rows: [row()] })).not.toHaveProperty('recheckDue');
    clock = Date.parse('2026-10-02T20:00:00Z');
    expect((await post({ rows: [row()] })).recheckDue).toContain('13:00 Pacific');
  });

  it('never tells another poster', async () => {
    expect(await post({ rows: [row()] }, POSTER)).not.toHaveProperty('recheckDue');
  });
});
