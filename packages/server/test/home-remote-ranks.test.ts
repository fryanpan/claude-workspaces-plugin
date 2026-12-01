/**
 * Team Lead ranks a review item on a board another server holds, and Bryan's
 * Home draws it in the Top 10 in rank order, opening on that server.
 *
 * The board moved: it still sits on this server as a retired copy, and the
 * feed `home-remotes.ts` pulls from its new server lists the same item under
 * the same key. Before this, the rank route answered `board-retired` from the
 * copy, so every board that moved dropped out of the ranked list.
 *
 * Driven through two boots of one data dir (the first builds and retires
 * the local copy, the second holds the remote config), the real rank route
 * and the rendered `/`, read with an HTML parser. Fixtures are invented; the
 * repo is public.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewPayload } from '@claude-workspaces/core';
import { type FetchLike, parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { landingFrames } from './landing-frames.ts';
import { waitFor } from './wait-for.ts';

const LEAD = { id: 'agent-team-lead', name: 'Team Lead', kind: 'agent' };
const FILER = { id: 'agent-riverbend', name: 'Riverbend Agent', kind: 'agent' };
const ASK: ReviewPayload = { shape: 'review', headline: 'Local ask' };

const ONE = 'https://workspaces.harborlight.example.test';
const MAC = 'mac-origin.harborlight.example.test';
const MOVED = 'riverbend-origin.harborlight.example.test';
const MOVED_HOST = 'https://riverbend-workspaces.example.test';

let dataDir = '';
let base = '';
let mac: ServerHandle;
let token = '';
let moved = '';
let movedKey = '';
let movedHref = '';
let firstKey = '';
let thirdKey = '';
/** What the moved board's server lists; a test empties it to drop the row. */
let feedRows: Record<string, unknown>[] = [];
const streams: ReadableStreamDefaultController<Uint8Array>[] = [];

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

async function board(name: string): Promise<string> {
  const { workspace } = await jj<{ workspace: { id: string } }>(
    await post('/workspaces', { name, author: FILER }),
  );
  return workspace.id;
}

async function ticketItem(ws: string, title: string, headline: string) {
  const { task } = await jj<{ task: { id: string } }>(
    await post(`/workspaces/${ws}/tasks`, {
      title,
      body: 'Agent can publish the timetable so that sailors plan.',
      author: FILER,
    }),
  );
  const { item } = await jj<{ item: { id: string } }>(
    await post(`/workspaces/${ws}/tasks/${task.id}/review-items`, {
      review: { ...ASK, headline },
      author: FILER,
    }),
  );
  return { taskId: task.id, itemId: item.id, key: `${ws}:task-review:${task.id}:${item.id}` };
}

const rank = (key: string, value: number | null, goal?: string) =>
  post(
    '/api/review-queue/rank',
    { agentId: LEAD.id, key, rank: value, ...(goal ? { goal } : {}) },
    { authorization: `Bearer ${token}` },
  );

const page = async () =>
  (await fetch(`${base}/`, { headers: { host: `localhost:${mac.port}` } })).text();

interface TopRow {
  title: string;
  href: string | null;
}

/** The Top 10 rows in order, and the remote box's row titles and board links. */
async function readHome(html: string) {
  const top: TopRow[] = [];
  const box: string[] = [];
  const boardLinks: (string | null)[] = [];
  let cur: TopRow | null = null;
  let boxTitle: { text: string } | null = null;
  await new HTMLRewriter()
    .on('ol.goal-top .goal-row', {
      element(el) {
        const row = { title: '', href: el.getAttribute('href') };
        cur = row;
        top.push(row);
      },
    })
    .on('ol.goal-top .goal-row-title', {
      text(t) {
        if (cur) cur.title += t.text;
      },
    })
    .on('.remote-review .rr-title', {
      element(el) {
        const t = { text: '' };
        boxTitle = t;
        el.onEndTag(() => {
          box.push(t.text);
          boxTitle = null;
        });
      },
      text(t) {
        if (boxTitle) boxTitle.text += t.text;
      },
    })
    .on('.remote-review a.rb-link', {
      element(el) {
        boardLinks.push(el.getAttribute('href'));
      },
    })
    .transform(new Response(html))
    .text();
  return { top, box, boardLinks };
}

/** Tell the Mac the moved board's feed changed, as its server would. */
const frame = () => {
  for (const s of streams) {
    s.enqueue(new TextEncoder().encode('event: landing.changed\ndata: {"parts":["boards"]}\n\n'));
  }
};

const remote: FetchLike = async (input) => {
  const url = new URL(input);
  const boardId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  if (url.pathname.endsWith('/events:stream')) {
    return new Response(new ReadableStream<Uint8Array>({ start: (c) => void streams.push(c) }), {
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  return Response.json({ v: 1, boardId, boardName: 'Riverbend board', rows: feedRows });
};

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'home-remote-ranks-'));
  let callerIs: string | null = null;
  const boot = (extra: Parameters<typeof createServer>[0] = {}) => {
    const h = createServer({
      port: 0,
      dataDir,
      spawnerAgentId: null,
      identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
      keepMovingCadenceMs: 0,
      ...extra,
    });
    base = `http://127.0.0.1:${h.port}`;
    return h;
  };

  // First boot: the boards, and the moved board's local copy, retired.
  const first = boot();
  const plan = await board('Saltmarsh plan');
  writeFileSync(join(dataDir, 'review-plan.json'), JSON.stringify({ planWorkspaceId: plan }));
  await jj(
    await fetch(`${base}/workspaces/${plan}/lead`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leadAgentId: LEAD.id, author: LEAD }),
    }),
  );
  const harbor = await board('Harborlight');
  firstKey = (await ticketItem(harbor, 'Harbour timetable', 'Local first')).key;
  thirdKey = (await ticketItem(harbor, 'Harbour tides', 'Local third')).key;
  moved = await board('Riverbend');
  const copy = await ticketItem(moved, 'Ferry timetable', 'Remote second');
  movedKey = copy.key;
  movedHref = `/workspaces/${moved}?task=${copy.taskId}`;
  await jj(
    await fetch(`${base}/workspaces/${moved}/retired`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ retired: true, author: FILER }),
    }),
  );
  await first.stop();

  // Second boot: the moved board is on another server now.
  feedRows = [
    {
      key: movedKey,
      kind: 'task-review',
      title: 'Ferry timetable',
      ask: 'Remote second',
      askedBy: 'Alice',
      since: Date.UTC(2026, 10, 1),
      href: movedHref,
    },
  ];
  const config = parseHomeRemotesConfig(
    JSON.stringify({
      address: ONE,
      self: MAC,
      boardOrigins: { [MAC]: [plan, harbor], [MOVED]: [moved] },
      serviceTokens: {
        [MOVED]: { clientId: 'test-moved.access', clientSecret: 'test-moved-secret' },
      },
      addresses: { [MOVED]: MOVED_HOST },
    }),
  );
  if ('error' in config) throw new Error(config.error);
  mac = boot({ homeRemotes: { config, fetch: remote, retryMs: 50 } });
  callerIs = LEAD.id;
  token = ((await (await fetch(`${base}/api/agents/${LEAD.id}/token`)).json()) as { token: string })
    .token;
  await waitFor(async () => (await page()).includes('Remote second'), {
    describe: 'the moved board read off its server',
  });
});

afterAll(async () => {
  await mac.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Team Lead ranks a review item another server holds', () => {
  it('tells a key nobody holds not-found, exactly as before', async () => {
    const res = await rank(`${moved}:task-review:t-none:r-none`, 1);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('not-found');
    expect(body.message).toContain('No review item has that key.');
  });

  it('accepts the remote key, by its queue key and its board-relative key', async () => {
    expect(await jj<Record<string, unknown>>(await rank(movedKey, 2, 'urgent'))).toEqual({
      key: movedKey,
      rank: 2,
      goal: 'urgent',
    });
    const relative = movedKey.slice(moved.length + 1);
    expect(await jj<Record<string, unknown>>(await rank(relative, 2))).toEqual({
      key: movedKey,
      rank: 2,
    });
  });

  it('draws it in the Top 10 in rank order, opening on its own server, live', async () => {
    const frames = landingFrames(
      await fetch(`${base}/landing/events:stream`, { headers: { host: `localhost:${mac.port}` } }),
    );
    try {
      const before = frames.count();
      await jj(await rank(firstKey, 1, 'urgent'));
      await jj(await rank(thirdKey, 3, 'urgent'));
      await waitFor(() => frames.count() > before, { describe: 'an open Home told to redraw' });
      const home = await readHome(await page());
      expect(home.top.map((r) => r.title)).toEqual(['Local first', 'Remote second', 'Local third']);
      expect(home.top[1]?.href).toBe(`${MOVED_HOST}${movedHref}`);
      // Placed once: the ranked row left the "On other servers" box.
      expect(home.box).not.toContain('Ferry timetable');
    } finally {
      frames.stop();
    }
  });

  it('links the remote box’s board name to its Home on that server', async () => {
    feedRows = [
      ...feedRows,
      {
        key: `${moved}:doc-thread:d-plan:th-1`,
        kind: 'doc-thread',
        title: 'Riverbend plan',
        ask: 'Unranked',
        askedBy: 'Bob',
        since: Date.UTC(2026, 10, 2),
        href: `/workspaces/${moved}/docs/d-plan`,
      },
    ];
    frame();
    const home = await waitFor(
      async () => {
        const h = await readHome(await page());
        return h.box.includes('Riverbend plan') ? h : undefined;
      },
      { describe: 'the unranked row in the remote box' },
    );
    expect(home.boardLinks).toEqual([`${MOVED_HOST}/workspaces/${moved}/home`]);
  });

  it('drops the rank from Home when the feed stops listing the row', async () => {
    const frames = landingFrames(
      await fetch(`${base}/landing/events:stream`, { headers: { host: `localhost:${mac.port}` } }),
    );
    try {
      // The positive control: ranked and drawn before the feed drops it.
      expect((await readHome(await page())).top.map((r) => r.title)).toContain('Remote second');
      const before = frames.count();
      feedRows = feedRows.filter((r) => r.key !== movedKey);
      frame();
      await waitFor(() => frames.count() > before, { describe: 'an open Home told to redraw' });
      const home = await waitFor(
        async () => {
          const h = await readHome(await page());
          return h.top.some((r) => r.title === 'Remote second') ? undefined : h;
        },
        { describe: 'the dropped row gone from the Top 10' },
      );
      expect(home.top.map((r) => r.title)).toEqual(['Local first', 'Local third']);
      // And the key is the retired copy's again, as before the move was read.
      const res = await rank(movedKey, 2);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe('board-retired');
    } finally {
      frames.stop();
    }
  });
});
