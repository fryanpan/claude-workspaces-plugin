/**
 * A board's own lead ranks that board's open review items through
 * `POST /api/review-queue/rank`, and only those. The rank reorders the
 * board's own queue (`GET /workspaces/:ws/review-items` ships it per row) and
 * the board's items inside its place on Home; Team Lead's rank on the same
 * item wins on Home. Another board's lead is refused with the same answer a
 * key naming nothing gets.
 *
 * Fixtures are invented; the repo is public.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewPayload } from '@claude-workspaces/core';
import type { CrossReviewQueue } from '../src/cross-review-queue.ts';
import { type ServerHandle, createServer } from '../src/server.ts';

const TEAM_LEAD = 'agent-team-lead';
const HARBOR_LEAD = 'agent-harborlight-lead';
const RIVER_LEAD = 'agent-riverbend-lead';
const NOBODY = 'agent-saltmarsh-helper';
const FILER = { id: 'agent-riverbend', name: 'Riverbend Agent', kind: 'agent' };
const ASK: ReviewPayload = { shape: 'review', headline: 'Does the timetable read right?' };

let handle: ServerHandle;
let dataDir: string;
let base: string;
let callerIs: string | null = null;

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

async function jj<T>(res: Response): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as T;
}

async function tokenFor(agentId: string): Promise<string> {
  callerIs = agentId;
  const res = await fetch(`${base}/api/agents/${agentId}/token`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function board(name: string, lead: string): Promise<string> {
  const { workspace } = await jj<{ workspace: { id: string } }>(
    await post('/workspaces', { name, author: FILER }),
  );
  await jj(
    await fetch(`${base}/workspaces/${workspace.id}/lead`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leadAgentId: lead, author: { id: lead, name: lead, kind: 'agent' } }),
    }),
  );
  return workspace.id;
}

/** One task with one review item; returns its queue key and its `r-` id. */
async function ticketItem(ws: string, title: string): Promise<{ key: string; id: string }> {
  const { task } = await jj<{ task: { id: string } }>(
    await post(`/workspaces/${ws}/tasks`, {
      title,
      body: 'Agent can publish the timetable so that sailors plan.',
      author: FILER,
    }),
  );
  const { item } = await jj<{ item: { id: string } }>(
    await post(`/workspaces/${ws}/tasks/${task.id}/review-items`, { review: ASK, author: FILER }),
  );
  return { key: `${ws}:task-review:${task.id}:${item.id}`, id: item.id };
}

const homeKeys = async () =>
  (await jj<CrossReviewQueue>(await fetch(`${base}/api/review-queue`))).items.map((i) => i.key);

/** The board's own read: each row's queue key and the board rank it carries. */
async function boardRows(ws: string): Promise<Array<{ key: string; boardRank?: number }>> {
  const { items } = await jj<{
    items: Array<{ kind: string; taskId?: string; reviewItemId?: string; boardRank?: number }>;
  }>(await fetch(`${base}/workspaces/${ws}/review-items`));
  return items
    .filter((i) => i.kind === 'task-review')
    .map((i) => ({
      key: `${ws}:task-review:${i.taskId}:${i.reviewItemId}`,
      ...(i.boardRank !== undefined ? { boardRank: i.boardRank } : {}),
    }));
}

const rank = async (agentId: string, key: string, body: Record<string, unknown>) =>
  post(
    '/api/review-queue/rank',
    { agentId, key, ...body },
    { authorization: `Bearer ${await tokenFor(agentId)}` },
  );

const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

let plan = '';
let harbor = '';
let river = '';
let harborA = { key: '', id: '' };
let harborB = { key: '', id: '' };
let riverC = { key: '', id: '' };

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'board-lead-rank-'));
  handle = createServer({
    port: 0,
    dataDir,
    spawnerAgentId: null,
    identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
  });
  base = `http://127.0.0.1:${handle.port}`;
  plan = await board('Saltmarsh plan', TEAM_LEAD);
  writeFileSync(join(dataDir, 'review-plan.json'), JSON.stringify({ planWorkspaceId: plan }));
  harbor = await board('Harborlight', HARBOR_LEAD);
  harborA = await ticketItem(harbor, 'Harbour timetable');
  harborB = await ticketItem(harbor, 'Harbour tide chart');
  river = await board('Riverbend', RIVER_LEAD);
  riverC = await ticketItem(river, 'Ferry timetable');
});

afterAll(async () => {
  await handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('a board lead ranks its own board’s review items', () => {
  it('ranks an item on its own board, and its board’s read carries the rank', async () => {
    // Positive control: unranked, the board keeps its own order, A then B.
    expect((await boardRows(harbor)).map((r) => r.key)).toEqual([harborA.key, harborB.key]);

    const res = await jj<{ key: string; rank: number; board: string }>(
      await rank(HARBOR_LEAD, harborB.key, { rank: 1 }),
    );
    expect(res).toEqual({ key: harborB.key, rank: 1, board: harbor });
    expect(await boardRows(harbor)).toEqual([
      { key: harborA.key },
      { key: harborB.key, boardRank: 1 },
    ]);
    // The `r-` id names the same item.
    await jj(await rank(HARBOR_LEAD, harborA.id, { rank: 2 }));
    expect((await boardRows(harbor)).find((r) => r.key === harborA.key)?.boardRank).toBe(2);
  });

  it('refuses another board’s lead, and the rank stays as its own lead set it', async () => {
    const before = readFileSync(join(dataDir, 'review-ranks.json'), 'utf8');
    for (const key of [harborB.key, harborB.id]) {
      const res = await rank(RIVER_LEAD, key, { rank: 9 });
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toBe('not-your-board');
    }
    // A key naming nothing gets the same answer: a refusal reveals nothing.
    const none = await rank(RIVER_LEAD, `${harbor}:task-review:t-none:r-none`, { rank: 1 });
    expect(none.status).toBe(403);
    expect(await errorOf(none)).toBe('not-your-board');
    expect(readFileSync(join(dataDir, 'review-ranks.json'), 'utf8')).toBe(before);
    // Its own board still takes its rank (positive control for the refusal).
    await jj(await rank(RIVER_LEAD, riverC.key, { rank: 1 }));
  });

  it('refuses an agent that leads no board, and a board lead’s goal tag', async () => {
    const nobody = await rank(NOBODY, harborA.key, { rank: 1 });
    expect(nobody.status).toBe(403);
    expect(await errorOf(nobody)).toBe('not-a-lead');
    const goal = await rank(HARBOR_LEAD, harborA.key, { rank: 1, goal: 'urgent' });
    expect(goal.status).toBe(403);
    expect(await errorOf(goal)).toBe('goal-is-plan-lead-only');
  });
});

describe('on Home, the board lead’s rank orders its board and Team Lead’s wins', () => {
  it('orders the board’s items inside its place, and never ahead of another board', async () => {
    await jj(await rank(HARBOR_LEAD, harborA.key, { rank: 2 }));
    await jj(await rank(HARBOR_LEAD, harborB.key, { rank: 1 }));
    const keys = await homeKeys();
    expect(keys.indexOf(harborB.key)).toBeLessThan(keys.indexOf(harborA.key));
    // Riverbend was ahead of Harborlight before any rank, and still is: a
    // board lead's rank 1 does not lift its item over another board's.
    await jj(await rank(HARBOR_LEAD, harborB.key, { rank: null }));
    await jj(await rank(HARBOR_LEAD, harborA.key, { rank: null }));
    const unranked = await homeKeys();
    // Control: with nothing ranked Riverbend sits ahead of Harborlight, so a
    // rank that leaked across boards would move Harborlight's item over it.
    expect(unranked.indexOf(riverC.key)).toBeLessThan(unranked.indexOf(harborA.key));
    await jj(await rank(HARBOR_LEAD, harborB.key, { rank: 1 }));
    const ranked = await homeKeys();
    const boardsOf = (ks: string[]) => [...new Set(ks.map((k) => k.split(':')[0]))];
    expect(boardsOf(ranked)).toEqual(boardsOf(unranked));
    expect(ranked.indexOf(riverC.key)).toBeLessThan(ranked.indexOf(harborB.key));
    const queue = await jj<CrossReviewQueue>(await fetch(`${base}/api/review-queue`));
    const b = queue.items.find((i) => i.key === harborB.key);
    expect(b?.boardRank).toBe(1);
    expect(b?.leadRank).toBeUndefined();
  });

  it('a rank Team Lead sets overrides the board lead’s on Home', async () => {
    await jj(await rank(HARBOR_LEAD, harborA.key, { rank: 1 }));
    await jj(await rank(HARBOR_LEAD, harborB.key, { rank: 2 }));
    let keys = await homeKeys();
    expect(keys.indexOf(harborA.key)).toBeLessThan(keys.indexOf(harborB.key));

    await jj(await rank(TEAM_LEAD, harborB.key, { rank: 1 }));
    keys = await homeKeys();
    expect(keys[0]).toBe(harborB.key);
    expect(keys.indexOf(harborB.key)).toBeLessThan(keys.indexOf(harborA.key));
    const queue = await jj<CrossReviewQueue>(await fetch(`${base}/api/review-queue`));
    expect(queue.items.find((i) => i.key === harborB.key)?.leadRank).toBe(1);
    // The board's own queue still reads its own lead's ranks.
    expect(await boardRows(harbor)).toEqual([
      { key: harborA.key, boardRank: 1 },
      { key: harborB.key, boardRank: 2 },
    ]);
    // Cleared, Home falls back to the board lead's order.
    await jj(await rank(TEAM_LEAD, harborB.key, { rank: null }));
    keys = await homeKeys();
    expect(keys.indexOf(harborA.key)).toBeLessThan(keys.indexOf(harborB.key));
  });
});
