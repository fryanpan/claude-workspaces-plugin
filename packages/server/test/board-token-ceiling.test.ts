/**
 * A board token that is not the board's lead can do no more than it could
 * before the lead's own routes were widened.
 *
 * Two callers are held to that: an `at2` whose agent does not hold the lead
 * seat, and an `at3`, the token a member's connected agent carries, at each
 * level its member can have. `fixtures/board-token-ceiling.json` is what the
 * door allowed each of them before, over every route's address at that commit.
 *
 * The record judges the door's rule alone. The last block asks a real server
 * the same question for each address the lead gained, with the seat's own
 * token as the control: the same request, let through.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leadScopeAllows } from '../src/middleware/lead-scope.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { BOARD, CALLERS, METHODS, allowedSet, workspacesOf } from './board-token-probes.ts';
import { signedInPerson } from './signed-in-person.ts';

const RECORD = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures', 'board-token-ceiling.json'), 'utf8'),
) as { paths: string[]; allowed: Record<string, string[]> };

/** The requests opened to the lead, as the route table's own examples. */
const OPENED = [
  'GET /workspaces/w-shared/next',
  'GET /workspaces/w-shared/related-work',
  'POST /workspaces/w-shared/agents/a-1/heartbeat',
  'DELETE /workspaces/w-shared/agents/a-1',
  'PUT /workspaces/w-shared/goals',
  'GET /workspaces/w-shared/review-items/ri-1',
  'POST /workspaces/w-shared/refs:backlinks',
  'POST /workspaces/w-shared/point',
  'POST /workspaces/w-shared/whiteboards',
  'GET /workspaces/w-shared/docs/doc-1/whiteboard',
  'POST /workspaces/w-shared/docs/doc-1/whiteboard',
  'GET /workspaces/w-shared/library/folders',
  'POST /workspaces/w-shared/library/folders',
  'POST /workspaces/w-shared/library/folders/fo-1/rename',
  'POST /workspaces/w-shared/library/folders/fo-1/move',
  'POST /workspaces/w-shared/library/folders/fo-1/archive',
  'POST /workspaces/w-shared/library/folders/fo-1/unarchive',
  'PUT /workspaces/w-shared/library/docs/doc-1/folder',
  'PUT /workspaces/w-shared/docs/doc-1/title',
  'GET /workspaces/w-shared/docs/doc-1/metadata',
  'PUT /workspaces/w-shared/docs/doc-1/metadata',
  'GET /workspaces/w-shared/docs/doc-1/agent-components',
  'GET /workspaces/w-shared/attachments',
  'POST /workspaces/w-shared/docs/doc-1/archive',
  'POST /workspaces/w-shared/docs/doc-1/unarchive',
  'POST /workspaces/w-shared/attachments/rev-1/archive',
  'POST /workspaces/w-shared/attachments/rev-1/unarchive',
  'POST /workspaces/w-shared/attachments/rev-1/groups',
  'GET /workspaces/w-shared/dispatches/t-1/report',
  'POST /workspaces/w-shared/dispatches/t-1/report',
  'POST /workspaces/w-shared/dispatches',
  'DELETE /workspaces/w-shared/dispatches/t-1',
] as const;

const split = (key: string): [string, string] => {
  const at = key.indexOf(' ');
  return [key.slice(0, at), key.slice(at + 1)];
};

describe('a board token that is not the lead’s', () => {
  for (const [caller, access] of Object.entries(CALLERS)) {
    it(`${caller}: is allowed exactly what it was before`, () => {
      const before = RECORD.allowed[caller] ?? [];
      // The record is not empty, so an equal answer is not two nothings.
      expect(before.length).toBeGreaterThan(50);
      expect(allowedSet(access, RECORD.paths)).toEqual(before);
    });

    it(`${caller}: has none of what the lead gained`, () => {
      const paths = OPENED.map((key) => split(key)[1]);
      const allowed = new Set(allowedSet(access, paths));
      expect(OPENED.filter((key) => allowed.has(key))).toEqual([]);
    });
  }

  it('the control: the lead has every one of them, and the record covers each', () => {
    const missing = OPENED.filter((key) => {
      const [method, path] = split(key);
      return (
        !leadScopeAllows(path, method, BOARD, workspacesOf, false) || !RECORD.paths.includes(path)
      );
    });
    expect(missing).toEqual([]);
  });

  it('the lead gained nothing on another board', () => {
    const reached = RECORD.paths
      .filter((path) => path.includes('w-other'))
      .flatMap((path) =>
        METHODS.filter((m) => leadScopeAllows(path, m, BOARD, workspacesOf, false)).map(
          (m) => `${m} ${path}`,
        ),
      );
    expect(reached).toEqual([]);
  });
});

describe('the same question, asked of a real server', () => {
  const LEAD = 'agent-harborlight-lead';
  const json = { 'content-type': 'application/json' };
  let handle: ServerHandle;
  let dataDir = '';
  let base = '';
  let board = '';
  let seat = '';
  const others: Record<string, string> = {};

  const send = (key: string, token: string): Promise<Response> => {
    const [method, example] = split(key);
    const path = example.replace('w-shared', board).replace('/a-1', `/${LEAD}`);
    return fetch(`${base}${path}`, {
      method,
      headers: { ...json, authorization: `Bearer ${token}` },
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
  };
  const codeOf = async (res: Response) =>
    ((await res.json().catch(() => null)) as { error?: string } | null)?.error;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-token-ceiling-'));
    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    const post = async <T>(path: string, body: unknown, headers = {}): Promise<T> => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { ...json, ...headers },
        body: JSON.stringify(body),
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBeLessThan(300);
      return (await res.json()) as T;
    };
    board = (
      await post<{ workspace: { id: string } }>('/workspaces', {
        name: 'Harborlight',
        leadAgentId: LEAD,
      })
    ).workspace.id;
    const mint = async (agentId: string) =>
      (await post<{ token: string }>('/api/board-tokens', { agentId, boardId: board, label: 't' }))
        .token;
    seat = await mint(LEAD);
    others['at2, no seat'] = await mint('agent-riverbend');
    // A member with edit access connects an agent: the widest `at3` there is.
    const email = 'alice@harborlight.example';
    const link = handle.shareLinks.create({ workspaceId: board, createdBy: 'known-owner' });
    handle.shareLinks.addToAudience(board, [email], 'Saltmarsh');
    expect(handle.shareLinks.redeem(link.linkId, email)).toMatchObject({ ok: true });
    const person = signedInPerson(handle, dataDir, base, { email, name: 'Alice' });
    const { url } = await post<{ url: string }>(
      `/workspaces/${board}/me/agent-connect`,
      {},
      person.headers,
    );
    const redeemed = await fetch(url, { method: 'POST' });
    expect(redeemed.status).toBe(201);
    others['at3, edit'] = ((await redeemed.json()) as { token: string }).token;
  }, 30_000);

  afterAll(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('refuses both callers every address the lead gained', async () => {
    const wrong: string[] = [];
    for (const [caller, token] of Object.entries(others)) {
      for (const key of OPENED) {
        const res = await send(key, token);
        const code = await codeOf(res);
        if (res.status !== 403 || code !== 'out_of_board_token_scope')
          wrong.push(`${caller}: ${key} -> ${res.status} ${code}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 30_000);

  it('the control: both tokens work, and the seat’s reaches the addresses that name no row', async () => {
    for (const token of Object.values(others)) {
      const res = await fetch(`${base}/workspaces/${board}/tasks`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
    }
    // The rows in the other examples do not exist on this board.
    const real = OPENED.filter((key) => !/\/(?:doc-1|rev-1|t-1|ri-1)(?:\/|$)/.test(key));
    expect(real.length).toBeGreaterThan(8);
    const refused: string[] = [];
    for (const key of real) {
      const res = await send(key, seat);
      const code = await codeOf(res);
      // `point` is for an agent attached to the board, and this body names none.
      if (res.status === 403) refused.push(`${key} -> ${code}`);
    }
    expect(refused).toEqual([]);
  }, 30_000);
});
