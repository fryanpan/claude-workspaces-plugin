/**
 * Bring your own agent, over the real server: a signed-in member makes a
 * link, their agent reads and redeems it, proves the connection with a read
 * of the task list, and the member or the owner ends it.
 *
 * The member's requests carry the session cookie the board's own sign-in
 * sets (`signed-in-person.ts`); the agent's carry only the link, then its key.
 *
 * Real server, port 0, a temp data dir, invented names.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CONNECT_EVENT, type MyAgentConnection } from '@claude-workspaces/core/agent-connect';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type SignedInPerson, signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const ALICE = 'alice@harborlight.example';
const BOB = 'bob@harborlight.example';
const json = { 'content-type': 'application/json' };

interface Redeemed {
  token: string;
  agent: { id: string; name: string };
  tasksUrl: string;
  addCommand: string;
  removeCommand: string;
  mcp: { url: string; name: string; headers: Record<string, string> };
}

describe('bring your own agent over the real server', () => {
  let handle: ServerHandle;
  let dataDir = '';
  let base = '';
  let ws = '';
  let other = '';
  let alice: SignedInPerson;
  let bob: SignedInPerson;

  const asPerson = (p: SignedInPerson, path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { ...json, ...p.headers, ...(init.headers ?? {}) },
    });
  const asAgent = (token: string, path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { ...json, authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
  const mine = async (p: SignedInPerson): Promise<MyAgentConnection> =>
    (await (await asPerson(p, `/workspaces/${ws}/me/agent-connect`)).json()) as MyAgentConnection;
  const makeLink = async (p: SignedInPerson): Promise<string> => {
    const res = await asPerson(p, `/workspaces/${ws}/me/agent-connect`, { method: 'POST' });
    expect(res.status).toBe(201);
    return ((await res.json()) as { url: string }).url;
  };
  const redeem = async (url: string): Promise<Redeemed> => {
    const res = await fetch(url, { method: 'POST' });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as Redeemed;
  };
  const connect = async (p: SignedInPerson): Promise<Redeemed> => redeem(await makeLink(p));
  const linkPath = (url: string) => new URL(url).pathname;

  /** An open board stream, and every frame it has carried so far. */
  async function openStream(path: string, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}${path}`, {
      headers: { accept: 'text/event-stream', ...headers },
    });
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const state = { closed: false, text: '' };
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          state.text += decoder.decode(value);
        }
      } catch {}
      state.closed = true;
    })();
    return { state, cancel: () => reader.cancel().catch(() => {}) };
  }
  function joinBoard(email: string, board = ws) {
    const link = handle.shareLinks.create({ workspaceId: board, createdBy: 'known-owner' });
    handle.shareLinks.addToAudience(board, [email], 'Saltmarsh');
    expect(handle.shareLinks.redeem(link.linkId, email)).toMatchObject({ ok: true });
  }

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-agent-connect-'));
    handle = createServer({ port: 0, dataDir } as Parameters<typeof createServer>[0]);
    base = `http://127.0.0.1:${handle.port}`;
    ws = await seedBoard(base, { name: 'Harborlight' });
    other = await seedBoard(base, { name: 'Riverbend' });
    alice = signedInPerson(handle, dataDir, base, { email: ALICE, name: 'Alice Harborlight' });
    bob = signedInPerson(handle, dataDir, base, { email: BOB, name: 'Bob' });
    joinBoard(ALICE);
    joinBoard(ALICE, other);
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('offers the banner to a member and to nobody else', async () => {
    expect(await mine(alice)).toEqual({ available: true, name: 'Alice', connection: null });
    // Bob is not on the board: no banner, and no link.
    expect((await mine(bob)).available).toBe(false);
    const refused = await asPerson(bob, `/workspaces/${ws}/me/agent-connect`, { method: 'POST' });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'not_a_member' });
    // Nobody signed in (the owner's own loopback page): no banner.
    const owner = (await (
      await fetch(`${base}/workspaces/${ws}/me/agent-connect`)
    ).json()) as MyAgentConnection;
    expect(owner.available).toBe(false);
  });

  it('the link is a page of steps that a read does not spend, and it works once', async () => {
    const url = await makeLink(alice);
    expect(linkPath(url)).toMatch(new RegExp(`^/workspaces/${ws}/connect/cc1_[A-Za-z0-9_-]{43}$`));
    for (let i = 0; i < 2; i++) {
      const page = await fetch(url);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toContain('text/markdown');
      const md = await page.text();
      expect(md).toContain('The board is named "Harborlight"');
      expect(md).toContain(`curl -sS -X POST '${url}'`);
    }
    const out = await redeem(url);
    expect(out.token.startsWith('at3.')).toBe(true);
    expect(out.agent.name).toBe("Alice's agent");
    // The header is a name the MCP connector resolves to the grant's agent id.
    expect(`agent-${out.mcp.headers['X-CW-Agent']}`).toBe(out.agent.id);
    expect(out.addCommand).toContain(`--header 'X-CW-Agent: ${out.mcp.headers['X-CW-Agent']}'`);
    expect(out.mcp.url).toBe(`${base}/workspaces/${ws}/mcp`);
    const again = await fetch(url, { method: 'POST' });
    expect(again.status).toBe(410);
    expect(await again.json()).toMatchObject({
      error: 'link_used',
      message: expect.stringContaining('press Connect your agent on the board again'),
    });
    const spentPage = await fetch(url);
    expect(spentPage.status).toBe(410);
    expect(await spentPage.text()).toContain('already used');
  });

  it('refuses a link redeemed on another board, from a browser, or with a bad code, and spends nothing', async () => {
    const url = await makeLink(alice);
    const code = linkPath(url).split('/').pop() ?? '';
    const elsewhere = await fetch(`${base}/workspaces/${other}/connect/${code}`, {
      method: 'POST',
    });
    expect(elsewhere.status).toBe(410);
    expect(await elsewhere.json()).toMatchObject({ error: 'link_unknown' });
    const browser = await fetch(url, {
      method: 'POST',
      headers: { cookie: alice.headers.cookie ?? '' },
    });
    expect(browser.status).toBe(403);
    const bad = await fetch(`${base}/workspaces/${ws}/connect/cc1_nope`, { method: 'POST' });
    expect(bad.status).toBe(410);
    expect(await bad.json()).toMatchObject({ error: 'link_unknown', message: expect.any(String) });
    // Still unspent after all three.
    expect((await redeem(url)).token.startsWith('at3.')).toBe(true);
  });

  it('a read of the task list proves the connection, and open pages hear it', async () => {
    const page = await openStream(`/workspaces/${ws}/events:stream`);
    const out = await connect(alice);
    const before = await mine(alice);
    expect(before.connection).toMatchObject({ agentId: out.agent.id, agentName: "Alice's agent" });
    expect(before.connection?.provenAt).toBeUndefined();
    // The board's page is at the same address: reading it proves nothing.
    const shell = await asAgent(out.token, `/workspaces/${ws}/tasks`);
    expect(shell.headers.get('content-type')).toContain('text/html');
    expect((await mine(alice)).connection?.provenAt).toBeUndefined();
    // The address the agent was given, as given.
    const { pathname, search } = new URL(out.tasksUrl);
    const tasks = await asAgent(out.token, `${pathname}${search}`);
    expect(tasks.status).toBe(200);
    expect(await tasks.json()).toMatchObject({ workspaceId: ws, tasks: [] });
    await waitFor(async () => (await mine(alice)).connection?.provenAt !== undefined, {
      describe: 'the connection to be proven',
    });
    await waitFor(() => page.state.text.includes(AGENT_CONNECT_EVENT), {
      describe: 'the open board page to hear the change',
    });
    page.cancel();
    const list = (await (await asPerson(alice, `/workspaces/${ws}/agent-connections`)).json()) as {
      connections: Array<{ personName: string; agentName: string; provenAt?: number }>;
    };
    expect(list.connections).toHaveLength(1);
    expect(list.connections[0]).toMatchObject({ personName: 'Alice', agentName: "Alice's agent" });
  });

  it('running setup twice connects the same agent and ends the old key', async () => {
    const first = await connect(alice);
    const stream = await openStream(`/workspaces/${ws}/events:stream`, {
      authorization: `Bearer ${first.token}`,
    });
    const second = await connect(alice);
    expect(second.agent.id).toBe(first.agent.id);
    await waitFor(() => stream.state.closed, { describe: 'the replaced key’s stream to close' });
    const old = await asAgent(first.token, `/workspaces/${ws}/tasks`);
    expect(old.status).toBe(401);
    expect(await old.json()).toMatchObject({
      message: expect.stringContaining('Connect your agent'),
    });
    expect((await asAgent(second.token, `/workspaces/${ws}/tasks`)).status).toBe(200);
    const list = (await (await asPerson(alice, `/workspaces/${ws}/agent-connections`)).json()) as {
      connections: unknown[];
    };
    expect(list.connections).toHaveLength(1);
  });

  it('reaches its one board and no other, even where its person is a member', async () => {
    const out = await connect(alice);
    expect((await asAgent(out.token, `/workspaces/${other}/tasks`)).status).toBe(403);
  });

  it('an agent cannot make a link, list as its person, or revoke', async () => {
    const out = await connect(alice);
    for (const [path, method] of [
      [`/workspaces/${ws}/me/agent-connect`, 'POST'],
      [`/workspaces/${ws}/me/agent-connect`, 'DELETE'],
      [`/workspaces/${ws}/agent-connections/${alice.user.id}`, 'DELETE'],
    ] as const) {
      const res = await asAgent(out.token, path, { method });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('the member disconnects from their profile: the key stops and its stream is hung up', async () => {
    const out = await connect(alice);
    const stream = await openStream(`/workspaces/${ws}/events:stream`, {
      authorization: `Bearer ${out.token}`,
    });
    const res = await asPerson(alice, `/workspaces/${ws}/me/agent-connect`, { method: 'DELETE' });
    expect(await res.json()).toMatchObject({ ok: true, disconnected: true });
    await waitFor(() => stream.state.closed, {
      describe: 'the disconnected key’s stream to close',
    });
    expect((await asAgent(out.token, `/workspaces/${ws}/tasks`)).status).toBe(401);
    expect((await mine(alice)).connection).toBeNull();
    // Disconnecting again is safe.
    const again = await asPerson(alice, `/workspaces/${ws}/me/agent-connect`, { method: 'DELETE' });
    expect(await again.json()).toMatchObject({ ok: true, disconnected: false });
  });

  it('the owner revokes it from the member’s row', async () => {
    const out = await connect(alice);
    const res = await fetch(`${base}/workspaces/${ws}/agent-connections/${alice.user.id}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    expect((await asAgent(out.token, `/workspaces/${ws}/tasks`)).status).toBe(401);
    const none = await fetch(`${base}/workspaces/${ws}/agent-connections/${alice.user.id}`, {
      method: 'DELETE',
    });
    expect(none.status).toBe(404);
  });

  it('removing the member ends the agent’s access, and the minute sweep hangs it up', async () => {
    const out = await connect(alice);
    const stream = await openStream(`/workspaces/${ws}/events:stream`, {
      authorization: `Bearer ${out.token}`,
    });
    expect(handle.shareLinks.removeMember(ws, ALICE)).toBe(true);
    expect((await asAgent(out.token, `/workspaces/${ws}/tasks`)).status).toBe(401);
    handle.sweepDeadShares();
    await waitFor(() => stream.state.closed, {
      describe: 'the removed member’s agent stream to close',
    });
    // A removed member's link is refused with a sentence that says why.
    joinBoard(ALICE);
    const url = await makeLink(alice);
    expect(handle.shareLinks.removeMember(ws, ALICE)).toBe(true);
    const refused = await fetch(url, { method: 'POST' });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: 'not_a_member',
      message: expect.stringContaining('Ask the board’s owner to add you again'),
    });
    joinBoard(ALICE);
  });
});
