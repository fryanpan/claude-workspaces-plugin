/**
 * The inbox reader held to its four tools by a real server, through the
 * hosted connector its plugin talks to: the four work, the rest are refused
 * and do nothing, another agent does the same things unhindered, and only
 * `"readerConfined": false` lifts it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  type Send,
  identityHeaders,
  initialize,
  listen,
  openStream,
  rpc,
} from './connector-harness.ts';
import { row } from './inbox-fixtures.ts';
import { waitFor } from './wait-for.ts';

const READER_NAME = 'Harborlight Reader';
const OTHER_NAME = 'Riverbend Alpha';
const idOf = (name: string) => resolveAgentAuthor({ CW_AGENT_NAME: name, CW_AUTHOR: 'agent' }).id;
const READER = idOf(READER_NAME);
const PERSON = { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' };

let handle: ServerHandle;
let root: string;
let base: string;
let board: string;
let callerIs = READER;
let reader: Session;
let other: Session;

interface Session {
  sid: string;
  headers: Record<string, string>;
}

const send: Send = (method, headers, body) =>
  fetch(`${base}/mcp`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function open(name: string): Promise<Session> {
  callerIs = idOf(name);
  const identity = identityHeaders(name, '/work/harborlight');
  // As the relay does: its token by its identity headers, then initialize.
  const res = await fetch(`${base}/api/agent-token`, { headers: identity });
  expect(res.status).toBe(200);
  const { token } = (await res.json()) as { token: string };
  const headers = { ...identity, authorization: `Bearer ${token}` };
  return { sid: await initialize(send, headers), headers };
}

async function call(s: Session, name: string, args: Record<string, unknown>) {
  const { body } = await rpc(send, s.sid, s.headers, 'tools/call', { name, arguments: args });
  const result = body.result as { isError?: boolean; content: { text: string }[] };
  const text = result.content[0]?.text ?? '';
  return {
    failed: result.isError === true,
    out: text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : { text },
  };
}

const writeConfig = (config: unknown) =>
  writeFileSync(join(root, 'data', 'inbox', 'config.json'), JSON.stringify(config));
const boardsNamed = (name: string) =>
  handle.tasks.listWorkspaces().filter((w) => w.name === name).length;
const restPost = (path: string, s: Session, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: s.headers.authorization ?? '',
    },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'confined-agent-'));
  mkdirSync(join(root, 'data', 'inbox'), { recursive: true });
  writeConfig({ readerAgentId: READER });
  handle = createServer({
    port: 0,
    dataDir: join(root, 'data'),
    requireAgentToken: true,
    identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
  });
  base = `http://127.0.0.1:${handle.port}`;
  board = handle.tasks.createWorkspace('Harborlight Desk').id;
  reader = await open(READER_NAME);
  other = await open(OTHER_NAME);
});

afterAll(async () => {
  await handle.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('the reader, with nothing in the config but its id', () => {
  it('attaches, beats, posts and reads back, and hears its board', async () => {
    const attached = await call(reader, 'attach_agent', { workspaceId: board });
    expect(attached).toMatchObject({ failed: false, out: { agentId: READER } });
    expect(handle.tasks.listAttachments(board).map((a) => a.agentId)).toContain(READER);
    expect(handle.agentWatches.list(READER, () => true).watches.map((w) => w.key)).toEqual([
      `ws:${board}`,
    ]);

    expect((await call(reader, 'heartbeat', { workspaceId: board })).failed).toBe(false);

    const posted = await call(reader, 'post_inbox_rows', {
      pass: 'pass-1',
      rows: [row({ receivedAt: Date.now() - 25 * 60_000 })],
    });
    expect(posted).toMatchObject({ failed: false, out: { accepted: 1 } });
    const read = await call(reader, 'read_inbox_rows', {});
    expect(read.failed).toBe(false);
    expect((read.out.open as unknown[]).length).toBe(1);

    const feed = listen(await openStream(send, reader.sid, reader.headers));
    try {
      const path = join(root, 'plan.md');
      writeFileSync(path, '# Plan\n\nBody.\n');
      const made = await fetch(`${base}/workspaces/${board}/docs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ docId: 'plan', sourceUrl: path, title: 'plan' }),
      });
      const { docId } = (await made.json()) as { docId: string };
      await fetch(`${base}/workspaces/${board}/docs/${docId}/threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author: PERSON,
          text: 'the reader hears this',
          anchor: { kind: 'subject' },
        }),
      });
      await waitFor(() => feed.channelTexts().some((t) => t.includes('the reader hears this')), {
        timeout: 10_000,
      });
    } finally {
      feed.stop();
    }
  }, 30_000);

  it('is refused another tool, which does nothing; another agent’s same call works', async () => {
    const refused = await call(reader, 'create_workspace', { name: 'Saltmarsh Desk' });
    expect(refused).toMatchObject({
      failed: true,
      out: { error: 'agent-confined', tool: 'create_workspace' },
    });
    expect(boardsNamed('Saltmarsh Desk')).toBe(0);

    const made = await call(other, 'create_workspace', { name: 'Saltmarsh Desk' });
    expect(made.failed).toBe(false);
    expect(boardsNamed('Saltmarsh Desk')).toBe(1);
  });

  it('is refused a tool that does not exist as confined, not as unknown', async () => {
    const name = 'a_tool_added_later';
    expect((await call(reader, name, {})).out).toMatchObject({ error: 'agent-confined' });
    expect(JSON.stringify((await call(other, name, {})).out)).toContain('unknown tool');
  });

  it('is refused a route its token would otherwise open', async () => {
    const body = { name: 'Riverbend Desk' };
    const refused = await restPost('/workspaces', reader, body);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: 'agent-confined',
      route: 'POST /workspaces',
    });
    expect(boardsNamed('Riverbend Desk')).toBe(0);
    expect((await restPost('/workspaces', other, body)).ok).toBe(true);
    expect(boardsNamed('Riverbend Desk')).toBe(1);

    const later = '/a-route-added-later';
    expect((await restPost(later, reader, {})).status).toBe(403);
    expect((await restPost(later, other, {})).status).toBe(404);
  });

  it('attaches without taking an empty seat, where another agent takes it', async () => {
    const desk = handle.tasks.createWorkspace('Saltmarsh Lead Desk').id;
    const seat = () => handle.tasks.getWorkspace(desk)?.leadAgentId;

    const attached = await call(reader, 'attach_agent', { workspaceId: desk });
    expect(attached).toMatchObject({ failed: false, out: { agentId: READER } });
    expect(handle.tasks.listAttachments(desk).map((a) => a.agentId)).toContain(READER);
    expect(seat()).toBeUndefined();

    const direct = await restPost(`/workspaces/${desk}/agents`, reader, {
      agentId: READER,
      runtime: 'claude-code-local',
    });
    expect(direct.status).toBe(200);
    expect(await direct.json()).toMatchObject({ lead: false });
    expect(seat()).toBeUndefined();

    const asked = await call(reader, 'attach_agent', { workspaceId: desk, claimSeat: true });
    expect(asked).toMatchObject({ failed: true, out: { error: 'agent-confined' } });
    expect(seat()).toBeUndefined();

    expect((await call(other, 'attach_agent', { workspaceId: desk })).failed).toBe(false);
    expect(seat()).toBe(idOf(OTHER_NAME));
  });

  it('keeps a seat it already holds when it attaches again', async () => {
    const desk = handle.tasks.createWorkspace('Harborlight Own Desk', { leadAgentId: READER }).id;
    for (let i = 0; i < 2; i++) {
      const res = await restPost(`/workspaces/${desk}/agents`, reader, {
        agentId: READER,
        runtime: 'claude-code-local',
      });
      expect(await res.json()).toMatchObject({ lead: true });
      expect(handle.tasks.getWorkspace(desk)?.leadAgentId).toBe(READER);
    }
  });

  // The limit's edge, pinned so nobody reads more into it: loopback with no
  // token is trusted here, whoever sent it (docs/architecture/security.md).
  it('does not cover a request on this machine that names nobody', async () => {
    const res = await fetch(`${base}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice Desk' }),
    });
    expect(res.ok).toBe(true);
  });
});

describe('the config field', () => {
  const tryIt = (name: string) => call(reader, 'create_workspace', { name });

  it('lifts it only for a literal false, and a wrong value confines', async () => {
    writeConfig({ readerAgentId: READER, readerConfined: 'false' });
    expect((await tryIt('Bob Desk')).out).toMatchObject({ error: 'agent-confined' });
    writeConfig({ readerAgentId: READER, readerConfined: false });
    expect((await tryIt('Bob Desk')).failed).toBe(false);
    expect(boardsNamed('Bob Desk')).toBe(1);
    writeConfig({ readerAgentId: READER });
    expect((await tryIt('Bob Second Desk')).out).toMatchObject({ error: 'agent-confined' });
  });
});
