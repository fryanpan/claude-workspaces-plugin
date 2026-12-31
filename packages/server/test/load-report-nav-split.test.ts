/**
 * A slow load names which half of the time before its first byte was slow:
 * the connection, or the wait on the request — and, inside that wait, how
 * much was this server building the shell.
 *
 * Two loads went over budget with 3.2-3.5s before the response started and
 * the report could not say where it went. These post a report carrying the
 * navigation split through the board's real route and read back what it
 * wrote to the board's log and what the alarm raised.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PageLoadLog } from '../src/page-loads.ts';
import { handleLoadReportRoutes } from '../src/routes/load-reports.ts';
import { handleWorkspaceNext } from '../src/routes/workspace-next.ts';
import type {
  WorkspaceRouteRequest,
  WorkspaceRoutesContext,
} from '../src/routes/workspace-routes-context.ts';
import { PAGE_LOAD_BUDGET_MS, SlowLoadAlarm } from '../src/slow-load-alarm.ts';
import { rowAt } from './route-row.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Raised = { message: string; extra: Record<string, string> };

function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'load-report-nav-split-'));
  dirs.push(dataDir);
  const raised: Raised[] = [];
  const slowLoadAlarm = new SlowLoadAlarm((message, extra) => raised.push({ message, extra }));
  const pageLoads = new PageLoadLog(dataDir);
  const j = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
  const logPath = join(dataDir, 'workspaces', 'w-1.load-reports.jsonl');

  async function postToBoard(body: unknown): Promise<number> {
    const ctx = {
      dataDir,
      slowLoadAlarm,
      pageLoads,
      j,
      safeJson: async () => body,
    } as unknown as WorkspaceRoutesContext;
    const pathname = '/workspaces/w-1/load-reports';
    const res = await handleWorkspaceNext(ctx, {
      req: new Request(`http://localhost${pathname}`, { method: 'POST' }),
      pathname,
      url: new URL(`http://localhost${pathname}`),
    } as unknown as WorkspaceRouteRequest);
    return res?.status ?? 0;
  }

  async function postBoardless(body: unknown): Promise<number> {
    const res = await handleLoadReportRoutes(
      {
        pageLoads,
        slowLoadAlarm,
        j,
        safeJson: async () => body as Record<string, unknown>,
        requestAddress: () => '127.0.0.1',
      },
      {
        req: new Request('http://localhost/api/load-reports', { method: 'POST' }),
        row: rowAt('load-reports.ts', '/api/load-reports'),
        visitor: null,
      },
    );
    return res?.status ?? 0;
  }

  const rows = (): Record<string, unknown>[] =>
    readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));

  return { raised, postToBoard, postBoardless, rows };
}

const SLOW = PAGE_LOAD_BUDGET_MS + 1_800;

/** A fresh connection: DNS, TCP and TLS all timed, then a long request wait
 *  of which the server's shell was a small part — the path was slow. */
const FRESH = {
  msToResponseStart: 3_420,
  msToResponseEnd: 3_440,
  connReused: false,
  msDns: 12,
  msConnect: 140,
  msTls: 95,
  msToRequestStart: 160,
  msRequestWait: 3_260,
  msServerShell: 4,
  nextHopProtocol: 'h2',
};

describe('the navigation split reaches the board log and the alarm', () => {
  it('a slow board load writes every split field and the alarm names them', async () => {
    const { raised, postToBoard, rows } = rig();
    const status = await postToBoard({
      page: 'board',
      msToBoot: 3_900,
      msToContent: SLOW,
      ...FRESH,
    });
    expect(status).toBe(200);
    expect(rows()[0]).toMatchObject(FRESH);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.extra).toMatchObject({
      msToResponseStart: '3420',
      msToResponseEnd: '3440',
      connReused: 'false',
      msDns: '12',
      msConnect: '140',
      msTls: '95',
      msToRequestStart: '160',
      msRequestWait: '3260',
      msServerShell: '4',
      nextHopProtocol: 'h2',
    });
  });

  it('a reused connection keeps its nulls as nulls, and the alarm says none', async () => {
    const { raised, postToBoard, rows } = rig();
    const reused = {
      ...FRESH,
      connReused: true,
      msDns: null,
      msConnect: null,
      msTls: null,
    };
    expect(await postToBoard({ page: 'doc', msToBoot: 3_900, msToContent: SLOW, ...reused })).toBe(
      200,
    );
    const row = rows()[0] ?? {};
    expect(row.msDns).toBeNull();
    expect(row.msConnect).toBeNull();
    expect(row.msTls).toBeNull();
    expect(row.connReused).toBe(true);
    expect(raised[0]?.extra).toMatchObject({
      connReused: 'true',
      msDns: 'none',
      msConnect: 'none',
      msTls: 'none',
      msRequestWait: '3260',
    });
  });

  it('a load the service worker answered keeps its flag and its unknown reuse', async () => {
    const { raised, postToBoard, rows } = rig();
    const viaWorker = {
      ...FRESH,
      viaServiceWorker: true,
      keptShell: true,
      connReused: null,
      msDns: null,
      msConnect: null,
      msTls: null,
      nextHopProtocol: 'http/2+quic/46',
    };
    expect(
      await postToBoard({ page: 'doc', msToBoot: 3_900, msToContent: SLOW, ...viaWorker }),
    ).toBe(200);
    expect(rows()[0]).toMatchObject({
      viaServiceWorker: true,
      keptShell: true,
      connReused: null,
    });
    expect(raised[0]?.extra).toMatchObject({
      viaServiceWorker: 'true',
      keptShell: 'true',
      connReused: 'none',
      nextHopProtocol: 'http/2+quic/46',
    });
  });

  it("an older client's report, with no split, raises without inventing one", async () => {
    const { raised, postToBoard } = rig();
    expect(await postToBoard({ page: 'board', msToBoot: 400, msToContent: SLOW })).toBe(200);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.extra.msDns).toBeUndefined();
    expect(raised[0]?.extra.msServerShell).toBeUndefined();
  });

  it('the boardless route carries the split into the alarm too', async () => {
    const { raised, postBoardless } = rig();
    expect(await postBoardless({ page: 'home', msToBoot: 300, msToContent: SLOW, ...FRESH })).toBe(
      200,
    );
    expect(raised[0]?.extra).toMatchObject({ msRequestWait: '3260', msServerShell: '4' });
  });
});

describe('a hostile split is refused before it is written or raised', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['a negative ms', { msDns: -1 }],
    ['a fractional ms', { msRequestWait: 12.5 }],
    ['an ms over an hour', { msServerShell: 3_600_001 }],
    ['an ms as a string', { msConnect: '140' }],
    ['connReused as a string', { connReused: 'yes' }],
    ['viaServiceWorker as a number', { viaServiceWorker: 1 }],
    ['keptShell as a word', { keptShell: 'yes' }],
    ['a protocol with spaces', { nextHopProtocol: 'h2 <script>' }],
    ['an empty protocol', { nextHopProtocol: '' }],
    ['a protocol as a number', { nextHopProtocol: 2 }],
  ];
  for (const [what, field] of cases) {
    it(what, async () => {
      const { raised, postToBoard, postBoardless } = rig();
      const body = { page: 'board', msToBoot: 400, msToContent: SLOW, ...FRESH, ...field };
      expect(await postToBoard(body)).toBe(400);
      expect(await postBoardless({ ...body, page: 'home' })).toBe(400);
      expect(raised).toHaveLength(0);
    });
  }
});
