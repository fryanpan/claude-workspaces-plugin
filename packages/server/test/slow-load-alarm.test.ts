/**
 * The board says it was slow while somebody can still do something about it.
 *
 * The load-report log has recorded every board boot for weeks; a 3.7x
 * regression sat in it for eleven days and was found by a complaint. What
 * these drive is the judgement that turns a logged reading into a raised one:
 * the budget, the load that never synced at all, and the cooldown that keeps
 * one slow board from being one alarm per tab.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PageLoadLog } from '../src/page-loads.ts';
import { handleWorkspaceNext } from '../src/routes/workspace-next.ts';
import type {
  WorkspaceRouteRequest,
  WorkspaceRoutesContext,
} from '../src/routes/workspace-routes-context.ts';
import {
  ALARM_COOLDOWN_MS,
  PAGE_LOAD_BUDGET_MS,
  SlowLoadAlarm,
  frameExtra,
  slowLoadVerdict,
} from '../src/slow-load-alarm.ts';

const T0 = 1_800_000_000_000;

/** An alarm that records what it raised instead of reaching Sentry. */
function alarm(cooldownMs = ALARM_COOLDOWN_MS) {
  const raised: Array<{ message: string; extra: Record<string, string> }> = [];
  const it = new SlowLoadAlarm((message, extra) => raised.push({ message, extra }), cooldownMs);
  return { it, raised };
}

describe('reading one report', () => {
  it('says nothing about a load inside the budget', () => {
    expect(slowLoadVerdict({ msToBoot: 300, msToFirstProjection: PAGE_LOAD_BUDGET_MS })).toBeNull();
  });

  it('calls a load over the budget over-budget, and carries the reading', () => {
    const verdict = slowLoadVerdict({ msToBoot: 1_065, msToFirstProjection: 5_260 });
    expect(verdict).toEqual({
      page: 'board',
      reason: 'over-budget',
      msToContent: 5_260,
      budgetMs: PAGE_LOAD_BUDGET_MS,
    });
  });

  it('treats a missing projection stamp as the worst case, not as no reading', () => {
    // The client omits the field when the ydoc never landed before its
    // fallback deadline — two of eight loads on the live board the night the
    // regression was found. Reading that as "nothing to judge" would make the
    // loudest failure the silent one.
    const verdict = slowLoadVerdict({ msToBoot: 901 });
    expect(verdict?.reason).toBe('never-arrived');
    expect(verdict?.msToContent).toBeNull();
  });

  it('judges nothing from a page that was hidden before it reported', () => {
    expect(
      slowLoadVerdict({ page: 'home', msToBoot: 90, msToContent: 19_400, hidden: true }),
    ).toBeNull();
    expect(slowLoadVerdict({ page: 'home', msToBoot: 90, hidden: true })).toBeNull();
    // Only `true` counts: a stray value does not switch the budget off.
    expect(
      slowLoadVerdict({ page: 'home', msToBoot: 90, msToContent: 19_400, hidden: 'yes' }),
    ).toMatchObject({ reason: 'over-budget' });
  });

  it('judges nothing without a boot stamp', () => {
    expect(slowLoadVerdict({ msToFirstProjection: 9_000 })).toBeNull();
    expect(slowLoadVerdict({ msToBoot: 'soon' })).toBeNull();
  });
});

describe('raising it', () => {
  it('raises once and names the board, the reason and the reading', () => {
    const { it: a, raised } = alarm();
    a.consider('w-1', { msToBoot: 400, msToFirstProjection: 5_260 }, T0);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.message).toContain('w-1');
    expect(raised[0]?.message).toContain('5260');
    expect(raised[0]?.extra).toMatchObject({
      workspaceId: 'w-1',
      page: 'board',
      reason: 'over-budget',
      msToContent: '5260',
    });
  });

  it('stays quiet for the rest of the cooldown, then speaks again', () => {
    const { it: a, raised } = alarm();
    const slow = { msToBoot: 400, msToFirstProjection: 9_000 };
    a.consider('w-1', slow, T0);
    a.consider('w-1', slow, T0 + ALARM_COOLDOWN_MS - 1);
    expect(raised).toHaveLength(1);
    a.consider('w-1', slow, T0 + ALARM_COOLDOWN_MS);
    expect(raised).toHaveLength(2);
  });

  it('holds the cooldown per board, so one slow board never silences another', () => {
    const { it: a, raised } = alarm();
    const slow = { msToBoot: 400, msToFirstProjection: 9_000 };
    a.consider('w-1', slow, T0);
    a.consider('w-2', slow, T0);
    expect(raised.map((r) => r.extra.workspaceId)).toEqual(['w-1', 'w-2']);
  });

  it('never raises on a load that met the budget', () => {
    const { it: a, raised } = alarm();
    a.consider('w-1', { msToBoot: 200, msToFirstProjection: 480 }, T0);
    expect(raised).toHaveLength(0);
  });
});

describe('the load-report route raises it', () => {
  /** The POST path, with the collaborators that block reaches and no others. */
  async function postReport(body: unknown, alarm: SlowLoadAlarm): Promise<number> {
    const dataDir = mkdtempSync(join(tmpdir(), 'slow-load-route-'));
    try {
      const ctx = {
        dataDir,
        slowLoadAlarm: alarm,
        pageLoads: new PageLoadLog(dataDir),
        j: (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status }),
        safeJson: async () => body,
      } as unknown as WorkspaceRoutesContext;
      const pathname = '/workspaces/w-1/load-reports';
      const res = await handleWorkspaceNext(ctx, {
        req: new Request(`http://localhost${pathname}`, { method: 'POST' }),
        pathname,
        url: new URL(`http://localhost${pathname}`),
      } as unknown as WorkspaceRouteRequest);
      return res?.status ?? 0;
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  it('raises on a slow report, and stays quiet on a fast one', async () => {
    const { it: a, raised } = alarm();
    // The fast one first, as the positive control on the wiring: if the route
    // never called the alarm at all, both halves would read the same.
    expect(await postReport({ msToBoot: 200, msToFirstProjection: 400 }, a)).toBe(200);
    expect(raised).toHaveLength(0);
    expect(await postReport({ msToBoot: 900, msToFirstProjection: 5_260 }, a)).toBe(200);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.extra.workspaceId).toBe('w-1');
  });

  it('never lets a refused report reach the alarm', async () => {
    const { it: a, raised } = alarm();
    // A nested value is what the report shape exists to refuse. Judging it
    // anyway would make the alarm reachable by a body the route would not
    // store.
    expect(await postReport({ msToBoot: 900, nested: { deep: 1 } }, a)).toBe(400);
    expect(raised).toHaveLength(0);
  });
});

describe('a slow mock says whose time it was', () => {
  const slow = {
    page: 'mock',
    msToBoot: 200,
    msToFrameStart: 1_460,
    msToWidgetStart: 7_900,
    msToWidgetEnd: 8_050,
    msToContent: 8_141,
    msToFrameParsed: 8_141,
    msToFrameLoad: 10_300,
    msBeforeClock: 350,
  };

  it('splits the wait after the frame started into the mock and the widget', () => {
    const { it: a, raised } = alarm();
    a.consider('w-harbor', slow, T0);
    expect(raised[0]?.extra).toMatchObject({
      msToFrameStart: '1460',
      msToWidgetStart: '7900',
      msToWidgetEnd: '8050',
      msToFrameParsed: '8141',
      msBeforeClock: '350',
      msWidget: '150',
      msMockOwn: '6531',
    });
  });

  it('gives no split when the widget never said it was done', () => {
    const { msToWidgetEnd: _, ...cut } = slow;
    const extra = frameExtra(cut);
    expect(extra.msToWidgetStart).toBe('7900');
    expect(extra).not.toHaveProperty('msWidget');
    expect(extra).not.toHaveProperty('msMockOwn');
  });
});

it("a slow board's alarm says what became of its early copy", () => {
  const { it: a, raised } = alarm();
  a.consider('w-harbor', { page: 'board', msToBoot: 200, msToContent: 2_400 }, T0);
  expect(raised[0]?.extra).not.toHaveProperty('earlyCopy');
  const said = { page: 'board', msToBoot: 200, msToContent: 2_400, earlyCopy: 'stalled' };
  a.consider('w-saltmarsh', said, T0);
  expect(raised[1]?.extra.earlyCopy).toBe('stalled');
});

it("a slow doc's alarm says how far each step before its words had got", () => {
  const { it: a, raised } = alarm();
  const steps = { msToIdentity: 1_200, msToDeviceRead: 1_210, msToMeta: 1_700 };
  a.consider('w-harbor', { page: 'doc', msToBoot: 900, msToContent: 5_400, ...steps }, T0);
  expect(raised[0]?.extra).toMatchObject({
    msToIdentity: '1200',
    msToDeviceRead: '1210',
    msToMeta: '1700',
  });
});

it('old rows from the device do not hide a load whose current list came late', () => {
  const { it: a, raised } = alarm();
  const drawn = { page: 'board', msToBoot: 200, earlyCopy: 'device', msToDeviceCopy: 350 };
  a.consider('w-harbor', { ...drawn, msToContent: 6_200, snapshot: 'stalled' }, T0);
  expect(raised[0]?.extra).toMatchObject({
    earlyCopy: 'device',
    snapshot: 'stalled',
    msToDeviceCopy: '350',
  });
  // The server's list never came, though the old rows were up.
  expect(slowLoadVerdict({ ...drawn, snapshot: 'failed' })?.reason).toBe('never-arrived');
  // Control: an on-time one raises nothing.
  a.consider('w-saltmarsh', { ...drawn, msToContent: 900, snapshot: 'used' }, T0);
  expect(raised).toHaveLength(1);
});
