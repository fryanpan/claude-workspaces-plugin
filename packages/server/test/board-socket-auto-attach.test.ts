/**
 * A project machine's lead joins its board at startup with no model turn
 * (packages/mcp/src/relay/auto-attach.ts). The real node relay, started
 * through the plugin's launcher on a board's socket, against a real server:
 *
 * A. With `CW_WORKSPACE_ID`, an agent name and `CW_LEAD=1`, the relay attaches
 *    and takes the seat before the client calls any tool, so a comment
 *    addressed to the lead is accepted and reaches its session.
 * B. Without `CW_WORKSPACE_ID`, nothing is attached.
 * C. The seat claim works only on the board the socket's lease is for: a
 *    relay on one board's socket that names another attaches to nothing and
 *    leaves that board's seat empty, and both seat-taking tools called by
 *    hand are refused. The same session's attach to its own board takes the
 *    seat (the positive control).
 *
 * All fixtures synthetic; port 0; a short socket folder under /private/tmp,
 * because a unix socket path must fit in 104 bytes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
import { boardSocketPath } from '../src/board-sockets.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type StdioChild, nodeRelayArm, startChild } from './relay-harness.ts';
import { waitFor } from './wait-for.ts';

const AGENT = 'Saltmarsh Lead';
const AGENT_ID = resolveAgentAuthor({ CW_AGENT_NAME: AGENT, CW_AUTHOR: 'agent' }).id;
const PERSON = { id: 'known-reviewer', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const ARM = nodeRelayArm();

let h: ServerHandle;
let dataDir: string;
let workDir: string;
let socketRoot: string;
let socketDir: string;
let base: string;
let children: StdioChild[] = [];

async function board(name: string): Promise<string> {
  const res = await fetch(`${base}/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return ((await res.json()) as { workspace: { id: string } }).workspace.id;
}

interface Roster {
  attachments: { agentId: string }[];
  seat: { live: boolean };
}
async function roster(ws: string): Promise<Roster> {
  return (await (await fetch(`${base}/workspaces/${ws}/agents`)).json()) as Roster;
}
const attachedHere = async (ws: string) =>
  (await roster(ws)).attachments.some((a) => a.agentId === AGENT_ID);

async function leadOf(ws: string): Promise<string | undefined> {
  const res = await fetch(`${base}/workspaces/${ws}?format=json`);
  return ((await res.json()) as { workspace: { leadAgentId?: string } }).workspace.leadAgentId;
}

function relay(env: Record<string, string>): StdioChild {
  const child = startChild(
    ARM,
    { CW_AGENT_NAME: AGENT, CW_RELAY_INIT_WAIT_MS: '1500', ...env },
    workDir,
  );
  children.push(child);
  return child;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'board-sock-attach-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'board-sock-attach-work-')));
  socketRoot = mkdtempSync(
    process.platform === 'darwin' ? '/private/tmp/bsa-' : join(tmpdir(), 'bsa-'),
  );
  socketDir = join(socketRoot, 'boards');
  h = createServer({ port: 0, dataDir, boardSocketDir: socketDir });
  base = `http://127.0.0.1:${h.port}`;
});

afterEach(async () => {
  for (const c of children) await c.stop();
  children = [];
});

afterAll(async () => {
  await h.stop();
  for (const d of [dataDir, workDir, socketRoot]) rmSync(d, { recursive: true, force: true });
});

describe('A. a lead with its board in its environment', () => {
  it('is attached and seated at boot, and hears a comment addressed to it', async () => {
    const harborlight = await board('Harborlight');
    // The fault this fixes: before the relay runs, the lead is nobody here.
    expect(await attachedHere(harborlight)).toBe(false);

    const child = relay({
      CW_BOARD_SOCKET: boardSocketPath(socketDir, harborlight),
      CW_WORKSPACE_ID: harborlight,
      CW_LEAD: '1',
    });
    await child.handshake();
    // No tool is called by the client: the relay does it.
    await waitFor(
      async () => (await attachedHere(harborlight)) && (await roster(harborlight)).seat.live,
      {
        timeout: 10_000,
        describe: 'the lead attached and seated',
      },
    );
    expect(await leadOf(harborlight)).toBe(AGENT_ID);
    // The relay says so only once the server's answer has reached it, which is
    // after the board already shows the seat.
    const done = `auto-attach: attach_agent on ${harborlight} done (lead: true)`;
    await waitFor(() => child.stderr().includes(done), { timeout: 10_000, describe: done });

    const task = await fetch(`${base}/workspaces/${harborlight}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'File the Harborlight survey', assignee: AGENT_ID }),
    });
    const taskId = ((await task.json()) as { task: { id: string } }).task.id;
    const posted = await fetch(
      `${base}/workspaces/${harborlight}/docs/${encodeURIComponent(`task:${taskId}`)}/threads`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author: PERSON,
          text: 'Riverbend asks: is the survey filed?',
          anchor: { kind: 'subject' },
          to: [AGENT_ID],
        }),
      },
    );
    expect(posted.status, await posted.clone().text()).toBe(200);
    await waitFor(
      () => child.channel().find((p) => String(p.content).includes('is the survey filed?')),
      { timeout: 10_000, describe: 'the addressed comment on the lead’s channel' },
    );
  }, 30_000);
});

describe('B. a session with no board in its environment', () => {
  it('attaches to nothing', async () => {
    const riverbend = await board('Riverbend');
    const child = relay({ CW_BOARD_SOCKET: boardSocketPath(socketDir, riverbend) });
    await child.handshake();
    await waitFor(() => child.stderr().includes('auto-attach: off'), {
      timeout: 10_000,
      describe: 'the relay deciding not to attach',
    });
    // The session works: it is the server's, and reaches its board.
    expect((await child.callTool('list_tasks', { workspaceId: riverbend })).isError).toBe(false);
    expect(await attachedHere(riverbend)).toBe(false);
    expect(await leadOf(riverbend)).toBeUndefined();
  }, 30_000);
});

describe('C. the seat claim is held to the lease’s own board', () => {
  it('a relay on one board’s socket cannot attach to or lead another', async () => {
    const own = await board('Saltmarsh');
    const other = await board('Saltmarsh annex');
    const child = relay({
      CW_BOARD_SOCKET: boardSocketPath(socketDir, own),
      CW_WORKSPACE_ID: other,
      CW_LEAD: '1',
    });
    await child.handshake();
    await waitFor(() => child.stderr().includes(`auto-attach: attach_agent on ${other}`), {
      timeout: 10_000,
      describe: 'the relay’s auto-attach outcome',
    });
    expect(child.stderr()).toContain(`auto-attach: attach_agent on ${other} was refused`);
    for (const tool of ['attach_agent', 'set_workspace_lead']) {
      const byHand = await child.callTool(tool, { workspaceId: other });
      expect(byHand.isError, tool).toBe(true);
    }
    expect(await attachedHere(other)).toBe(false);
    expect(await leadOf(other)).toBeUndefined();
    // The positive control, on the same socket: its own board takes the claim.
    const own_ = await child.callTool('attach_agent', { workspaceId: own });
    expect(own_.isError, own_.text).toBe(false);
    expect(await leadOf(own)).toBe(AGENT_ID);
  }, 30_000);
});
