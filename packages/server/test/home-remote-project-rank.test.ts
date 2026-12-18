/**
 * A board on another server takes the place the plan's goals give it, in
 * Home's project list, in the review queue's project order and in the box of
 * items on other servers, and an open Home is told when the goals move.
 *
 * Driven through a real server with a fake remote behind its pull. Which
 * links name which board is `review-plan.test.ts`; which rows the list holds
 * is `home-remote-projects.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CrossReviewQueue } from '../src/cross-review-queue.ts';
import { type FetchLike, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { seedGoals } from './goal-seed.ts';
import { landingFrames } from './landing-frames.ts';
import { waitFor } from './wait-for.ts';

const ACTOR = { id: 'agent-team-lead', name: 'Team Lead', kind: 'agent' };
const RIVER_ORIGIN = 'riverbend-origin.harborlight.test';
const SALT_ORIGIN = 'saltmarsh-origin.harborlight.test';
const RIVER_HOST = 'https://riverbend-workspaces.harborlight.test';
const RIVER = 'w-riverbend';
const SALT = 'w-saltmarsh';
const HOUR = 3_600_000;

describe('a board on another server in the project order', () => {
  let dataDir: string;
  let mac: ServerHandle;
  let base: string;
  let plan: string;
  let first: string;
  let last: string;
  let goals: Record<string, string>;
  let streams: Map<string, ReadableStreamDefaultController<Uint8Array>>;
  let answer: 'feed' | 'refuse' | 'never';

  const remote: FetchLike = async (input) => {
    const url = new URL(input);
    const boardId = url.pathname.split('/')[2] ?? '';
    if (answer === 'never') return new Promise<Response>(() => {});
    if (answer === 'refuse') return new Response('', { status: 502 });
    if (url.pathname.endsWith('/events:stream')) {
      return new Response(
        new ReadableStream<Uint8Array>({ start: (c) => void streams.set(boardId, c) }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return Response.json({
      v: 1,
      boardId,
      boardName: boardId === RIVER ? 'Riverbend' : 'Saltmarsh',
      rows: [
        {
          key: `${boardId}:doc-thread:d-1:th-1`,
          kind: 'doc-thread',
          title: `Waiting on ${boardId}`,
          ask: 'Look at this',
          askedBy: 'Alice',
          since: Date.UTC(2026, 10, 1),
        },
      ],
      lastActivity: Date.now() - (boardId === RIVER ? 1 : 2) * HOUR,
    });
  };

  const boot = () => {
    const token = { clientId: 'test-client.access', clientSecret: 'test-secret' };
    const config = parseHomeRemotesConfig(
      JSON.stringify({
        address: 'https://workspaces.harborlight.test',
        self: '',
        // Saltmarsh first, so the table's order is not the plan's.
        boardOrigins: { [SALT_ORIGIN]: [SALT], [RIVER_ORIGIN]: [RIVER] },
        serviceTokens: { [RIVER_ORIGIN]: token, [SALT_ORIGIN]: token },
        addresses: { [RIVER_ORIGIN]: RIVER_HOST },
      }),
    );
    if ('error' in config) throw new Error(config.error);
    mac = createServer({
      port: 0,
      dataDir,
      spawnerAgentId: null,
      homeRemotes: { config, fetch: remote, retryMs: 20 },
    });
    base = `http://127.0.0.1:${mac.port}`;
    plan = mac.tasks.createWorkspace('Plan').id;
    first = mac.tasks.createWorkspace('Harborlight').id;
    last = mac.tasks.createWorkspace('Ferry').id;
    writeFileSync(join(dataDir, 'review-plan.json'), JSON.stringify({ planWorkspaceId: plan }));
    goals = seedGoals(
      mac.tasks,
      plan,
      [
        { key: 'first', title: 'Open the harbour' },
        { key: 'river', title: 'Open the river' },
        { key: 'last', title: 'Run the ferry' },
      ],
      ACTOR,
    );
    link('first', `${base}/workspaces/${first}`);
    link('last', `${base}/workspaces/${last}`);
  };
  const link = (goal: string, url: string) => {
    const res = mac.tasks.linkGoalRef(goals[goal] ?? '', { kind: 'url', url });
    if (!res.ok) throw new Error(res.error);
  };
  const local = (path: string) =>
    fetch(`${base}${path}`, { headers: { host: `localhost:${mac.port}` } });

  /** The board ids of Home's numbered rows, and the names of the boxes of
   *  items on other servers, each in page order. */
  const home = async () => {
    const rows: string[] = [];
    const boxes: string[] = [];
    await new HTMLRewriter()
      .on('#landing-boards .grp-name', {
        element() {
          rows.push('');
        },
        text(t) {
          rows[rows.length - 1] += t.text;
        },
      })
      .on('.remote-review .rr-title', {
        element() {
          boxes.push('');
        },
        text(t) {
          boxes[boxes.length - 1] += t.text;
        },
      })
      .transform(new Response(await (await local('/')).text()))
      .text();
    return { rows: rows.map((r) => r.trim()), boxes: boxes.map((b) => b.trim()) };
  };
  const queueOrder = async () =>
    ((await (await local('/api/review-queue')).json()) as CrossReviewQueue).projects.map(
      (p) => p.workspaceId,
    );
  const bothRead = () =>
    waitFor(
      async () => {
        const h = await home();
        return h.boxes.length === 2 ? h : undefined;
      },
      { describe: 'both remote boards read' },
    );

  beforeEach(() => {
    streams = new Map();
    answer = 'feed';
    dataDir = mkdtempSync(join(tmpdir(), 'home-remote-project-rank-'));
  });
  afterEach(async () => {
    await mac.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('ranks the linked one by its goal everywhere, and the unlinked one after the named', async () => {
    boot();
    link('river', `${RIVER_HOST}/workspaces/${RIVER}/home`);
    const { rows, boxes } = await bothRead();
    expect(rows).toEqual(['Harborlight', 'Riverbend', 'Ferry', 'Plan', 'Saltmarsh']);
    expect(await queueOrder()).toEqual([first, RIVER, last, plan, SALT]);
    expect(boxes).toEqual([`Waiting on ${RIVER}`, `Waiting on ${SALT}`]);
  });

  it('is not ranked by a link to its id on a host that is not its server', async () => {
    boot();
    link('river', `https://elsewhere.test/workspaces/${RIVER}/home`);
    expect((await bothRead()).rows).toEqual([
      'Harborlight',
      'Ferry',
      'Plan',
      'Riverbend',
      'Saltmarsh',
    ]);
  });

  for (const fault of ['refuse', 'never'] as const) {
    it(`keeps its rank when its server ${fault === 'never' ? 'never answers' : 'refuses'}`, async () => {
      answer = fault;
      boot();
      link('river', `https://${RIVER_ORIGIN}/workspaces/${RIVER}`);
      expect(await queueOrder()).toEqual([first, RIVER, last, plan, SALT]);
      // Nothing was read, so the list has only its id to show.
      expect((await home()).rows.slice(0, 3)).toEqual(['Harborlight', RIVER, 'Ferry']);
    });
  }

  it('tells an open Home when the goals move, and the next read has the new order', async () => {
    boot();
    link('river', `${RIVER_HOST}/workspaces/${RIVER}`);
    await bothRead();
    const open = landingFrames(await local('/landing/events:stream'));
    try {
      const before = open.count();
      const moved = mac.tasks.reorderGoals(
        plan,
        [goals.river ?? '', goals.first ?? '', goals.last ?? ''],
        { actor: ACTOR },
      );
      expect(moved.ok).toBe(true);
      await waitFor(() => open.count() > before, { describe: 'a frame on the open Home' });
      expect(open.parts()).toContain('boards');
      expect((await home()).rows.slice(0, 3)).toEqual(['Riverbend', 'Harborlight', 'Ferry']);
      expect((await queueOrder()).slice(0, 3)).toEqual([RIVER, first, last]);
    } finally {
      open.stop();
    }
  });
});
