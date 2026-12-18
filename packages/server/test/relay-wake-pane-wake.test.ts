/**
 * An org-relay wake reaches a project machine's lead even when it is posted
 * while the lead's board server is restarting.
 *
 * The real node relay runs as the lead (`CW_LEAD=1`, `CW_LEAD_ROOT`) on the
 * board's socket, as on a Fly machine, so the last hop is the inbox file
 * `lead.sh` moves into the lead's events folder (pane-wake.ts). The wake is
 * posted the way the org relay posts it (`deliverToInbox`): a subject thread
 * on the lead's "Relay inbox" task, opened with the relay's board token and
 * addressed to the lead.
 *
 * A. With the lead's stream up, the wake is in the inbox: the control.
 * B. Posted just after the server restarts, before the lead's stream is back,
 *    the comment is saved and queued for the lead but no stream is on the
 *    board to hear it. Before the fix nothing sent the queued row until the
 *    lead made a tool call, which an idle lead never does: the relay logged
 *    "delivered" and the lead heard nothing. Now the stream joining the board
 *    sends it (parked-comments.ts).
 * C. Queued while the lead is down, the wake arrives once when it starts:
 *    the stream joining and the attach's backlog do not both deliver it.
 *
 * All fixtures synthetic; port 0; a short socket folder under /private/tmp,
 * because a unix socket path must fit in 104 bytes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
import { boardSocketPath } from '../src/board-sockets.ts';
import { deliverToInbox } from '../src/org-relay/relay-client.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type StdioChild, nodeRelayArm, startChild } from './relay-harness.ts';
import { waitFor } from './wait-for.ts';

const AGENT = 'Riverbend Lead';
const AGENT_ID = resolveAgentAuthor({ CW_AGENT_NAME: AGENT, CW_AUTHOR: 'agent' }).id;
const RELAY_AGENT = 'agent-relay-harborlight';
const WAKE = 'Relay wake from team-lead, organization harborlight.';
const ARM = nodeRelayArm();

let h: ServerHandle;
let dataDir: string;
let workDir: string;
let socketRoot: string;
let children: StdioChild[] = [];
const dirs: string[] = [];

const base = () => `http://127.0.0.1:${h.port}`;
const boot = () => {
  h = createServer({ port: 0, dataDir, boardSocketDir: join(socketRoot, 'boards') });
};
const post = async (path: string, body: unknown, want = 200) => {
  const res = await fetch(`${base()}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status, await res.clone().text()).toBe(want);
  return (await res.json()) as Record<string, unknown>;
};

/** A board with the lead's "Relay inbox" task, filed as relay:install files
 *  it, and the relay's board token there. */
async function board(name: string): Promise<{ ws: string; inboxDoc: string; token: string }> {
  const ws = ((await post('/workspaces', { name })) as { workspace: { id: string } }).workspace.id;
  const task = (await post(`/workspaces/${ws}/tasks`, {
    title: 'Relay inbox for riverbend-lead',
    body: 'The org relay delivers messages for riverbend-lead here.',
    assignee: AGENT_ID,
    author: RELAY_AGENT,
  })) as { task: { id: string } };
  const minted = (await post(
    '/api/board-tokens',
    { agentId: RELAY_AGENT, boardId: ws, label: 'org relay' },
    201,
  )) as { token: string };
  return { ws, inboxDoc: `task:${task.task.id}`, token: minted.token };
}

/** The lead's relay on the board's socket, attached and seated. */
async function lead(ws: string): Promise<{ child: StdioChild; inbox: string }> {
  const leadRoot = mkdtempSync(join(tmpdir(), 'relay-wake-lead-'));
  dirs.push(leadRoot);
  const child = startChild(
    ARM,
    {
      CW_AGENT_NAME: AGENT,
      CW_RELAY_INIT_WAIT_MS: '1500',
      CW_BOARD_SOCKET: boardSocketPath(join(socketRoot, 'boards'), ws),
      CW_WORKSPACE_ID: ws,
      CW_LEAD: '1',
      CW_LEAD_ROOT: leadRoot,
    },
    workDir,
  );
  children.push(child);
  await child.handshake();
  await waitFor(() => child.stderr().includes(`auto-attach: attach_agent on ${ws} done`), {
    timeout: 10_000,
    describe: 'the lead attached',
  });
  return { child, inbox: join(leadRoot, 'board-inbox.md') };
}

/** The wake, posted as the org relay posts it. */
const sendWake = (b: { ws: string; inboxDoc: string; token: string }, id: string) =>
  deliverToInbox(
    (url, init) => fetch(url, init),
    {
      id: 'machine',
      organization: 'harborlight',
      baseUrl: base(),
      serviceToken: null,
      bearers: new Map([[b.ws, b.token]]),
    },
    b.ws,
    b.inboxDoc,
    WAKE,
    `relay-team-lead:${id}`,
    AGENT_ID,
  );

const wakesIn = (inbox: string) =>
  existsSync(inbox) ? readFileSync(inbox, 'utf8').split(WAKE).length - 1 : 0;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'relay-wake-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-wake-work-')));
  socketRoot = mkdtempSync(
    process.platform === 'darwin' ? '/private/tmp/brw-' : join(tmpdir(), 'brw-'),
  );
  boot();
});

afterEach(async () => {
  for (const c of children) await c.stop();
  children = [];
});

afterAll(async () => {
  await h.stop();
  for (const d of [dataDir, workDir, socketRoot, ...dirs]) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('a relay wake reaches a project machine lead’s inbox', () => {
  it('A. while the lead’s stream is up', async () => {
    const b = await board('Riverbend');
    const { inbox } = await lead(b.ws);
    expect(await sendWake(b, 'aaaaaaaaaaaa')).not.toBeNull();
    await waitFor(() => wakesIn(inbox) === 1, {
      timeout: 10_000,
      describe: 'the wake in the inbox',
    });
  }, 30_000);

  it('B. posted while the board server restarts, before the lead’s stream is back', async () => {
    const b = await board('Saltmarsh');
    const { inbox } = await lead(b.ws);
    await h.stop();
    boot();
    // At once: the lead's relay has not reconnected yet.
    expect(await sendWake(b, 'bbbbbbbbbbbb')).not.toBeNull();
    // The case this test is for: no stream heard the wake live, so it waits
    // on the lead's queue, unsent. Without this, a relay that reconnected
    // first would pass the test with the fix absent.
    const parked = h.tasks.listQueuedComments(b.ws);
    expect(parked.map((q) => [q.agentId, q.emittedAt])).toEqual([[AGENT_ID, undefined]]);
    await waitFor(() => wakesIn(inbox) === 1, {
      timeout: 15_000,
      describe: 'the wake in the inbox after the restart',
    });
    // The receiving process acked it, so nothing sends it again.
    await waitFor(() => h.tasks.listQueuedComments(b.ws).length === 0, {
      timeout: 10_000,
      describe: 'the queued row acked',
    });
    expect(wakesIn(inbox)).toBe(1);
  }, 45_000);

  it('C. queued before the lead first starts, it arrives once', async () => {
    const b = await board('Harborlight');
    // Attached and seated once, then gone, as a machine whose lead restarts.
    await lead(b.ws);
    for (const c of children) await c.stop();
    children = [];
    expect(await sendWake(b, 'cccccccccccc')).not.toBeNull();
    const { inbox } = await lead(b.ws);
    await waitFor(() => wakesIn(inbox) >= 1, {
      timeout: 15_000,
      describe: 'the queued wake in the inbox',
    });
    await waitFor(() => h.tasks.listQueuedComments(b.ws).length === 0, {
      timeout: 10_000,
      describe: 'the queued row acked',
    });
    expect(wakesIn(inbox)).toBe(1);
  }, 45_000);
});
