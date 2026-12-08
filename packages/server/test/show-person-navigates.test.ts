/**
 * `show_person`, called through MCP, takes the owner's open page to a named
 * task, mock or doc: the lead can do what the owner would do by tapping, so
 * the owner can ask by voice.
 *
 * Real server, port 0; the lead's session is opened on the board's own
 * socket, as the node relay opens one for a walled lead, so the call passes
 * `middleware/lead-scope.ts`. The owner's tab is a real `/y` presence socket
 * running the app's own follower (`workspaces-app/src/presence/follower.ts`)
 * over the awareness it hears, with the page's `go` and `show` recorded:
 * those are the page's navigation. The real browser walk of the same move is
 * `person-navigate-browser.test.ts`.
 *
 * All fixtures synthetic; house fixture names only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ATTENDING_FIELD,
  PERSON_SPOT_FIELD,
  type PresenceSpot,
} from '@claude-workspaces/core/workspace-presence';
import { createFollower } from '../../workspaces-app/src/presence/follower.ts';
import { registerOwnerIdentity, resetOwnerIdentities } from '../src/actor-identity.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type ToolCall, leadSession } from './board-lead-session.ts';
import { type RoomPage, joinRoom } from './room-page.ts';
import { waitFor } from './wait-for.ts';

const OWNER = { id: 'known-riverbend', name: 'Riverbend' };
const AGENT = 'Harborlight Lead';
const AGENT_ID = 'agent-harborlight-lead';

let h: ServerHandle;
let dataDir: string;
let workDir: string;
let socketRoot: string;
let base = '';
let ws = '';
let docId = '';
let otherDocId = '';
let mockId = '';
let taskId = '';
let call: ToolCall;
let page: RoomPage;
/** What the owner's page did: each address it loaded, each place it showed. */
const went: string[] = [];
const shown: PresenceSpot[] = [];

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const idOf = async (res: Response) => ((await res.json()) as { docId: string }).docId;

beforeAll(async () => {
  registerOwnerIdentity(OWNER.id);
  dataDir = mkdtempSync(join(tmpdir(), 'show-person-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'show-person-work-')));
  socketRoot = mkdtempSync(
    process.platform === 'darwin' ? '/private/tmp/spn-' : join(tmpdir(), 'spn-'),
  );
  const socketDir = join(socketRoot, 'boards');
  h = createServer({
    port: 0,
    dataDir,
    boardSocketDir: socketDir,
    requireSignInToWrite: false,
  } as Parameters<typeof createServer>[0]);
  base = `http://127.0.0.1:${h.port}`;
  ws = (
    (await (await post('/workspaces', { name: 'Harborlight', leadAgentId: AGENT_ID })).json()) as {
      workspace: { id: string };
    }
  ).workspace.id;
  h.tasks.attachAgent(ws, { agentId: AGENT_ID, agentName: AGENT, runtime: 'claude-code-local' });
  const md = (name: string, text: string) => {
    const file = join(dataDir, name);
    writeFileSync(file, text);
    return file;
  };
  docId = await idOf(
    await post(`/workspaces/${ws}/docs`, {
      docId: 'quay',
      type: 'markdown',
      sourceUrl: md('quay.md', '# Quay\n\nThe quay opens at dawn.\n'),
    }),
  );
  otherDocId = await idOf(
    await post(`/workspaces/${ws}/docs`, {
      docId: 'tides',
      type: 'markdown',
      sourceUrl: md('tides.md', '# Tides\n\nHigh water at noon.\n'),
    }),
  );
  mockId = await idOf(
    await post(`/workspaces/${ws}/docs`, {
      docId: 'tide-mock',
      type: 'mockup',
      sourceUrl: md('tide-mock.html', '<!doctype html><title>Tides</title><p>High water</p>'),
    }),
  );
  taskId = (
    (await (
      await post(`/workspaces/${ws}/tasks`, { title: 'Harborlight tide table', author: OWNER })
    ).json()) as { task: { id: string } }
  ).task.id;

  // The owner reading the quay doc, in the tab in front of them.
  const address = `/workspaces/${ws}/docs/${docId}`;
  page = joinRoom(`ws://127.0.0.1:${h.port}/workspaces/${ws}/y?type=workspace&presence=1`, base);
  await page.ready;
  const store = new Map<string, string>();
  createFollower({
    room: page.awareness,
    workspaceId: ws,
    here: () => ({ surface: 'doc', docId }),
    address: () => address,
    go: (href) => went.push(href),
    show: (spot) => shown.push(spot),
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
      removeItem: (k) => void store.delete(k),
    },
  });
  page.awareness.setLocalState({
    user: OWNER,
    surface: 'doc',
    docId,
    [PERSON_SPOT_FIELD]: { surface: 'doc', docId },
    [ATTENDING_FIELD]: true,
  });
  call = await leadSession(socketDir, ws, AGENT, workDir);
});

afterAll(async () => {
  page.close();
  await h.stop();
  for (const d of [dataDir, workDir, socketRoot]) rmSync(d, { recursive: true, force: true });
  resetOwnerIdentities();
});

/** Ask the lead's session to show the owner `place`, until the server has
 *  seen the tab (a first call can beat the tab's presence to the server). */
async function show(place: Record<string, unknown>) {
  return waitFor(
    async () => {
      const r = await call('show_person', { workspaceId: ws, ...place });
      expect(r.isError, r.text).toBe(false);
      if (r.json?.error === 'not-here') return null;
      return r.json;
    },
    { describe: 'show_person reaches the attended tab' },
  );
}

describe("show_person — the lead takes the owner's open page somewhere", () => {
  it('opens a task on the board', async () => {
    expect(await show({ taskId })).toMatchObject({ shown: true });
    await waitFor(() => went.length === 1, { describe: 'the page loads the task' });
    expect(went).toEqual([`/workspaces/${ws}?task=${taskId}`]);
  }, 15_000);

  it('opens a mock', async () => {
    expect(await show({ docId: mockId })).toMatchObject({ shown: true });
    await waitFor(() => went.length === 2, { describe: 'the page loads the mock' });
    expect(went[1]).toBe(`/workspaces/${ws}/mockups/${mockId}`);
  }, 15_000);

  it('opens another doc, and shows a phrase in the doc already open without a load', async () => {
    expect(await show({ docId: otherDocId })).toMatchObject({ shown: true });
    await waitFor(() => went.length === 3, { describe: 'the page loads the other doc' });
    expect(went[2]).toBe(`/workspaces/${ws}/docs/${otherDocId}`);
    expect(await show({ docId, quote: 'opens at dawn' })).toMatchObject({ shown: true });
    await waitFor(() => shown.length === 1, { describe: 'the page shows the phrase' });
    expect(shown[0]).toMatchObject({ surface: 'doc', docId, quote: 'opens at dawn' });
    expect(went).toHaveLength(3);
  }, 15_000);
});
