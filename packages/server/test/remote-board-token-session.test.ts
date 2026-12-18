/**
 * A session on another machine reaches a board that moved to a project
 * machine, holding only that board's agent token (`at2`) and the project's
 * Access service token.
 *
 * The real server sits behind a stand-in for Cloudflare Access: a proxy that
 * refuses a request without the service token's two headers, strips them, and
 * forwards with the stamp Access would add (a signed service JWT, `cf-ray`,
 * the operator's hostname). The session is the real node relay, started
 * through the plugin's own launcher with the env an operator sets. The two
 * Keychain reads go to a stand-in `security` on the relay's PATH, so the
 * Keychain is never touched.
 *
 *   A. It lists the tools, and runs watch_doc (a comment then reaches it as a
 *      push), create_tasks and find_and_replace on its own board.
 *   B. The same calls on a second board on that server are refused, and
 *      change nothing.
 *   C. Neither token value appears in the relay's log, in anything it wrote
 *      to the session, in its command line, or in the server's log. The
 *      renewed value is kept at mode 600.
 *   D. The token opens a session only as its own agent, and a stream it
 *      holds is hung up at the next frame once it is revoked.
 *   E. Where the compiled relay builds (macOS), the launcher still takes the
 *      node relay when a board token is named: only it reads the Keychain.
 *   F. Once its agent holds the board's lead seat, the same session is that
 *      board's lead: post_status and attach_agent land. Another agent's
 *      token through the edge is still refused the lead's verbs, and a
 *      board closed to outside visitors refuses the lead by the seat too.
 *
 * All fixtures synthetic; port 0.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type JSONWebKeySet, type JWK, SignJWT, exportJWK } from 'jose';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  PATH_WITH_NODE,
  type StdioChild,
  compiledArm,
  launcherChoice,
  nodeRelayArm,
  startChild,
} from './relay-harness.ts';
import { signingKeyPair } from './signing-key.ts';
import { waitFor } from './wait-for.ts';

const TEAM_DOMAIN = 'test.cloudflareaccess.com';
const KID = 'remote-session-kid';
const AUD = 'aud-for-the-project-app';
const PROXIED_HOST = 'harborlight.example.com';
const CLIENT_ID = 'harborlight-fixture.access';
const ACCESS_SECRET = 'riverbend-planted-access-secret-91d2';
const ACCESS_SERVICE = 'cw-harborlight-access-secret';
const TOKEN_SERVICE = 'cw-harborlight-board-token';
const AGENT = 'Harborlight Lead';
const AGENT_ID = resolveAgentAuthor({ CW_AGENT_NAME: AGENT, CW_AUTHOR: 'agent' }).id;
const PERSON = { id: 'known-reviewer', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const LOCAL_ANSWER = 'did not answer when this session started';

let h: ServerHandle;
let proxy: ReturnType<typeof Bun.serve>;
let dataDir: string;
let workDir: string;
let keychainDir: string;
let relayHome: string;
let base: string;
let edge: string;
let serviceJwt: string;
let harborlight: string;
let riverbend: string;
let harborDoc: string;
let riverDoc: string;
let at2: string;
let child: StdioChild;
const serverLog: string[] = [];
const original = { error: console.error, warn: console.warn, log: console.log };

const local = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: {
      host: `localhost:${h.port}`,
      'content-type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  });

/** Cloudflare Access, as far as this server can tell: the service token in,
 *  the stamp out. Anything without the pair is refused before the server. */
function standInAccess(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    async fetch(req) {
      if (
        req.headers.get('cf-access-client-id') !== CLIENT_ID ||
        req.headers.get('cf-access-client-secret') !== ACCESS_SECRET
      ) {
        return new Response('Forbidden by the stand-in Access', { status: 403 });
      }
      const url = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.delete('cf-access-client-id');
      headers.delete('cf-access-client-secret');
      headers.set('host', PROXIED_HOST);
      headers.set('cf-ray', '8a1b2c3d4e5f-SJC');
      headers.set('cf-access-jwt-assertion', serviceJwt);
      headers.set('accept-encoding', 'identity');
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
      const res = await fetch(`${base}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body,
        redirect: 'manual',
        signal: req.signal,
      });
      const out = new Headers(res.headers);
      out.delete('content-encoding');
      out.delete('content-length');
      return new Response(res.body, { status: res.status, headers: out });
    },
  });
}

async function board(name: string): Promise<string> {
  const res = await local('/workspaces', { method: 'POST', body: JSON.stringify({ name }) });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { workspace: { id: string } }).workspace.id;
}

async function makeDoc(ws: string, alias: string): Promise<string> {
  const path = join(workDir, `${alias}.md`);
  writeFileSync(path, `# ${alias}\n\nFirst line of the body.\n`);
  const res = await local(`/workspaces/${ws}/docs`, {
    method: 'POST',
    body: JSON.stringify({ docId: alias, sourceUrl: path, title: alias }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { docId: string }).docId;
}

async function mint(agentId: string, boardId: string): Promise<{ id: string; token: string }> {
  const res = await local('/api/board-tokens', {
    method: 'POST',
    body: JSON.stringify({ agentId, boardId, label: 'remote session test' }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as { id: string; token: string };
}

const content = async (ws: string, docId: string) =>
  (await local(`/workspaces/${ws}/docs/${docId}/content`)).text();

function comment(ws: string, docId: string, text: string): Promise<Response> {
  return local(`/workspaces/${ws}/docs/${docId}/threads`, {
    method: 'POST',
    body: JSON.stringify({ author: PERSON, text, anchor: { kind: 'subject' } }),
  });
}

/** A Keychain entry for the stand-in `security`. */
function keep(service: string, value: string): void {
  const path = join(keychainDir, service);
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
}

const channelWith = (c: StdioChild, text: string) =>
  c.channel().find((p) => String(p.content).includes(text));

beforeAll(async () => {
  for (const k of ['error', 'warn', 'log'] as const) {
    console[k] = (...args: unknown[]) => {
      serverLog.push(args.map(String).join(' '));
      original[k](...args);
    };
  }
  const { publicKey, privateKey } = await signingKeyPair();
  const publicJwk = (await exportJWK(publicKey)) as JWK;
  publicJwk.kid = KID;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  const jwks: JSONWebKeySet = { keys: [publicJwk] };
  serviceJwt = await new SignJWT({ common_name: CLIENT_ID })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(`https://${TEAM_DOMAIN}`)
    .setAudience(AUD)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
    .sign(privateKey);
  dataDir = mkdtempSync(join(tmpdir(), 'remote-session-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'remote-session-work-')));
  keychainDir = mkdtempSync(join(tmpdir(), 'remote-session-keychain-'));
  relayHome = mkdtempSync(join(tmpdir(), 'remote-session-home-'));
  h = createServer({
    port: 0,
    dataDir,
    cfAccess: { teamDomain: TEAM_DOMAIN, audience: AUD, jwks },
    share: { config: { publicHostname: 'links.example.com' } },
    proxiedTrustedHosts: [PROXIED_HOST],
    proxiedTrustedEmails: ['operator@example.com'],
  });
  base = `http://127.0.0.1:${h.port}`;
  proxy = standInAccess();
  edge = `http://127.0.0.1:${proxy.port}`;
  harborlight = await board('Harborlight');
  riverbend = await board('Riverbend');
  harborDoc = await makeDoc(harborlight, 'harbor-plan');
  riverDoc = await makeDoc(riverbend, 'river-plan');
  at2 = (await mint(AGENT_ID, harborlight)).token;

  // The stand-in Keychain: `security find-generic-password -s <service> -w`.
  const security = join(keychainDir, 'security');
  writeFileSync(
    security,
    [
      '#!/bin/sh',
      'svc=""',
      'while [ $# -gt 0 ]; do [ "$1" = "-s" ] && { shift; svc="$1"; }; shift; done',
      `f="${keychainDir}/$svc"`,
      '[ -n "$svc" ] && [ -f "$f" ] || exit 44',
      'cat "$f"',
      '',
    ].join('\n'),
  );
  chmodSync(security, 0o755);
  keep(ACCESS_SERVICE, ACCESS_SECRET);
  keep(TOKEN_SERVICE, at2);

  child = startChild(
    nodeRelayArm(),
    {
      CW_AGENT_NAME: AGENT,
      CW_BASE_URL: edge,
      CW_ACCESS_CLIENT_ID: CLIENT_ID,
      CW_ACCESS_SECRET_SERVICE: ACCESS_SERVICE,
      CW_BOARD_TOKEN_SERVICE: TOKEN_SERVICE,
      CW_RELAY_INIT_WAIT_MS: '4000',
      PATH: `${keychainDir}:${PATH_WITH_NODE}`,
      HOME: relayHome,
    },
    workDir,
  );
});

afterAll(async () => {
  await child?.stop();
  proxy?.stop(true);
  await h.stop();
  Object.assign(console, original);
  for (const d of [dataDir, workDir, keychainDir, relayHome]) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('A. a session holding only the board token and the Access token', () => {
  it('lists the tools: the server answered initialize, not the relay', async () => {
    const init = await child.handshake();
    const instructions = String(
      (init.result as { instructions?: unknown } | undefined)?.instructions ?? '',
    );
    expect(instructions, child.stderr()).not.toContain(LOCAL_ANSWER);
    const listed = await child.request('tools/list');
    const names = ((listed.result as { tools?: { name: string }[] }).tools ?? []).map(
      (t) => t.name,
    );
    expect(names).toContain('watch_doc');
    expect(names).toContain('create_tasks');
    expect(names).toContain('find_and_replace');
  }, 30_000);

  it('watches its own doc, and hears a comment on it', async () => {
    const watched = await child.callTool('watch_doc', { docId: harborDoc });
    expect(watched.isError, watched.text).toBe(false);
    const stored = await local(`/api/agents/${AGENT_ID}/watches`, {
      headers: { authorization: `Bearer ${at2}` },
    });
    expect(JSON.stringify(await stored.json())).toContain(harborDoc);
    await comment(harborlight, harborDoc, 'a Harborlight line for the remote lead');
    await waitFor(() => channelWith(child, 'a Harborlight line for the remote lead'), {
      timeout: 10_000,
      describe: 'the Harborlight comment pushed through the tunnel',
    });
  }, 30_000);

  it('files a task on its own board', async () => {
    const made = await child.callTool('create_tasks', {
      workspaceId: harborlight,
      tasks: [{ title: 'Agent can read the tide table so that the plan holds', body: 'x' }],
    });
    expect(made.isError, made.text).toBe(false);
    const id = made.text.match(/"taskId"\s*:\s*"([^"]+)"/)?.[1] ?? '';
    expect(id).not.toBe('');
    const detail = await local(`/workspaces/${harborlight}/tasks/${id}/detail`);
    expect(detail.status, await detail.clone().text()).toBe(200);
  }, 30_000);

  it('edits its own doc', async () => {
    const edited = await child.callTool('find_and_replace', {
      workspaceId: harborlight,
      docId: harborDoc,
      find: 'First line',
      replace: 'Edited remotely',
    });
    expect(edited.isError, edited.text).toBe(false);
    expect(await content(harborlight, harborDoc)).toContain('Edited remotely');
  }, 30_000);
});

describe('B. a second board on the same server is refused', () => {
  it('refuses the watch, the task and the edit, and changes nothing', async () => {
    await child.callTool('watch_doc', { docId: riverDoc });
    const stored = await local(`/api/agents/${AGENT_ID}/watches`, {
      headers: { authorization: `Bearer ${at2}` },
    });
    expect(JSON.stringify(await stored.json())).not.toContain(riverDoc);

    const made = await child.callTool('create_tasks', {
      workspaceId: riverbend,
      tasks: [{ title: 'Agent can overwrite the Riverbend plan so that nothing', body: 'x' }],
    });
    expect(made.isError || made.text.includes('403'), made.text).toBe(true);
    const tasks = await local(`/workspaces/${riverbend}/tasks`);
    expect(await tasks.text()).not.toContain('overwrite the Riverbend plan');

    const edited = await child.callTool('find_and_replace', {
      workspaceId: riverbend,
      docId: riverDoc,
      find: 'First line',
      replace: 'Overwritten remotely',
    });
    expect(edited.isError).toBe(true);
    expect(edited.text).toContain('403');
    expect(await content(riverbend, riverDoc)).not.toContain('Overwritten remotely');
  }, 30_000);
});

describe('C. neither token is said anywhere', () => {
  it('keeps the renewed value at mode 600, and says no value in any log or answer', async () => {
    const state = join(relayHome, '.claude', 'claude-workspaces', 'board-tokens');
    const statePath = join(state, `${TOKEN_SERVICE}.json`);
    // The renewal ran at start: its value is kept, and it is a live token.
    const renewed = await waitFor(
      () => {
        try {
          return (JSON.parse(readFileSync(statePath, 'utf8')) as { value: string }).value;
        } catch {
          return undefined;
        }
      },
      { describe: 'the renewed token on disk' },
    );
    expect(renewed.startsWith('at2.')).toBe(true);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    expect(statSync(state).mode & 0o777).toBe(0o700);

    const relayLog = child.stderr();
    // The positive control: this is the relay's log, and it read the token.
    expect(relayLog).toContain(
      `sending the board agent token from the Keychain service ${TOKEN_SERVICE}`,
    );
    const written = JSON.stringify(child.messages);
    expect(written).toContain('Agent can read the tide table');
    const argv = spawnSync('/bin/ps', ['-o', 'command=', '-p', String(child.pid)], {
      encoding: 'utf8',
    }).stdout;
    // The launcher chose the node relay, the child that reads the Keychain.
    expect(argv).toContain('mcp/relay.js');
    const server = serverLog.join('\n');
    expect(server.length).toBeGreaterThan(0);
    for (const secret of [at2, renewed, ACCESS_SECRET]) {
      // The MAC is the part a reader could not rebuild.
      const mac = secret.slice(secret.lastIndexOf('.') + 1);
      for (const [where, text] of [
        ['relay log', relayLog],
        ['session', written],
        ['argv', argv],
        ['server log', server],
      ] as const) {
        expect(text.includes(mac), `${where} holds a secret`).toBe(false);
      }
    }
  }, 30_000);
});

describe('D. only as its own agent, and only while it stands', () => {
  const headers = (token: string, agent: string) => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'cf-access-client-id': CLIENT_ID,
    'cf-access-client-secret': ACCESS_SECRET,
    authorization: `Bearer ${token}`,
    'x-cw-agent': agent,
    'x-cw-cwd': workDir,
  });
  const initialize = (token: string, agent: string) =>
    fetch(`${edge}/mcp`, {
      method: 'POST',
      headers: headers(token, agent),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 't', version: '0' },
        },
      }),
    });

  it('refuses a session whose headers name another agent', async () => {
    const other = await initialize(at2, 'Riverbend Lead');
    expect(other.status).toBe(400);
    expect(await other.text()).toContain(AGENT_ID);
    // The control: the token's own agent is let in on the same request.
    const own = await initialize(at2, AGENT);
    expect(own.status, await own.clone().text()).toBe(200);
  }, 30_000);

  it('hangs up a stream at the next frame once the token is revoked', async () => {
    const agent = 'Saltmarsh Scout';
    const agentId = resolveAgentAuthor({ CW_AGENT_NAME: agent, CW_AUTHOR: 'agent' }).id;
    const minted = await mint(agentId, harborlight);
    const init = await initialize(minted.token, agent);
    expect(init.status, await init.clone().text()).toBe(200);
    const sid = init.headers.get('mcp-session-id') ?? '';
    const post = (body: unknown) =>
      fetch(`${edge}/mcp`, {
        method: 'POST',
        headers: { ...headers(minted.token, agent), 'mcp-session-id': sid },
        body: JSON.stringify(body),
      });
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const watch = await post({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'watch_doc', arguments: { docId: harborDoc } },
    });
    expect(watch.status).toBe(200);
    expect(JSON.stringify(await watch.json())).not.toContain('"isError":true');
    const stream = await fetch(`${edge}/mcp`, {
      headers: {
        ...headers(minted.token, agent),
        accept: 'text/event-stream',
        'mcp-session-id': sid,
      },
    });
    expect(stream.status).toBe(200);
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let seen = '';
    let ended = false;
    const drained = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          ended = true;
          return;
        }
        seen += decoder.decode(value, { stream: true });
      }
    })();
    // The control: while the token stands, a comment reaches the stream.
    await comment(harborlight, harborDoc, 'a line before the revoke');
    await waitFor(() => seen.includes('a line before the revoke') || undefined, {
      timeout: 10_000,
      describe: 'the comment before the revoke',
    });
    const revoked = await local(`/api/board-tokens/${minted.id}/revoke`, { method: 'POST' });
    expect(revoked.status).toBe(200);
    await comment(harborlight, harborDoc, 'a line after the revoke');
    await waitFor(() => ended || undefined, { timeout: 20_000, describe: 'the stream to end' });
    await drained;
    expect(seen).not.toContain('a line after the revoke');
  }, 30_000);
});

describe('F. the board’s lead seat makes the session its lead', () => {
  const edgeHeaders = (token: string) => ({
    'content-type': 'application/json',
    'cf-access-client-id': CLIENT_ID,
    'cf-access-client-secret': ACCESS_SECRET,
    authorization: `Bearer ${token}`,
  });

  it('posts a status and attaches once the seat names its agent, and no other agent does', async () => {
    const made = await child.callTool('create_tasks', {
      workspaceId: harborlight,
      tasks: [{ title: 'Agent can chart the Harborlight shoals so that boats land', body: 'x' }],
    });
    expect(made.isError, made.text).toBe(false);
    const taskId = made.text.match(/"taskId"\s*:\s*"([^"]+)"/)?.[1] ?? '';
    expect(taskId).not.toBe('');
    const status = (text: string) =>
      child.callTool('post_status', { workspaceId: harborlight, taskId, text });

    // The control: with the seat empty, the token is a member and is refused.
    const before = await status('a status before the seat');
    expect(before.isError || before.text.includes('403'), before.text).toBe(true);

    const seat = await local(`/workspaces/${harborlight}/lead`, {
      method: 'PUT',
      body: JSON.stringify({ leadAgentId: AGENT_ID, author: { id: AGENT_ID, name: AGENT } }),
    });
    expect(seat.status, await seat.clone().text()).toBe(200);

    const after = await status('a status from the remote lead');
    expect(after.isError, after.text).toBe(false);
    const detail = await local(`/workspaces/${harborlight}/tasks/${taskId}/detail`);
    expect(await detail.text()).toContain('a status from the remote lead');

    const attached = await child.callTool('attach_agent', {
      workspaceId: harborlight,
      subscribe: false,
    });
    expect(attached.isError, attached.text).toBe(false);
    const roster = await local(`/workspaces/${harborlight}/agents`);
    expect(await roster.text()).toContain(AGENT_ID);

    // Another agent's token on the same board, straight through the edge,
    // is still a member: the seat names one agent.
    const bobId = resolveAgentAuthor({ CW_AGENT_NAME: 'Bob', CW_AUTHOR: 'agent' }).id;
    const bob = await mint(bobId, harborlight);
    const note = { agent: 'Bob', kind: 'status', text: 'a status from Bob', at: Date.now() };
    const refused = await fetch(`${edge}/workspaces/${harborlight}/tasks/${taskId}/notes`, {
      method: 'POST',
      headers: edgeHeaders(bob.token),
      body: JSON.stringify(note),
    });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('out_of_board_token_scope');
    // The control: the seat's own token, on the same request, lands.
    const landed = await fetch(`${edge}/workspaces/${harborlight}/tasks/${taskId}/notes`, {
      method: 'POST',
      headers: edgeHeaders(at2),
      body: JSON.stringify({ ...note, agent: AGENT, text: 'a status straight through the edge' }),
    });
    expect(landed.ok, await landed.clone().text()).toBe(true);
    // The lead by the seat cannot move the seat: it is the operator's word.
    const moved = await fetch(`${edge}/workspaces/${harborlight}/lead`, {
      method: 'PUT',
      headers: edgeHeaders(at2),
      body: JSON.stringify({ leadAgentId: bobId, takeover: true }),
    });
    expect(moved.status).toBe(403);
    // And the folder bind stays closed to the lead by the seat.
    const bind = await fetch(`${edge}/workspaces`, {
      method: 'POST',
      headers: edgeHeaders(at2),
      body: JSON.stringify({ folderPath: workDir, hubWorkspaceId: harborlight }),
    });
    expect(bind.status).toBe(403);

    // A lead by the seat may be off this machine, so a board closed to
    // outside visitors refuses it as it refuses a member's token.
    const lock = await local('/api/share/lock', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: harborlight, locked: true }),
    });
    expect(lock.status, await lock.clone().text()).toBe(200);
    const closed = await fetch(`${edge}/workspaces/${harborlight}/tasks/${taskId}/notes`, {
      method: 'POST',
      headers: edgeHeaders(at2),
      body: JSON.stringify({ ...note, agent: AGENT, text: 'a status on a closed board' }),
    });
    expect(closed.status).toBe(403);
    expect(await closed.text()).toContain('sharing_disabled');
  }, 30_000);
});

const COMPILED = compiledArm();

describe.skipIf(COMPILED === null)('E. the launcher', () => {
  it('takes the node relay when a board token is named, and the compiled one otherwise', () => {
    const env = COMPILED?.env ?? {};
    // The control: with nothing named, this machine runs the compiled relay.
    expect(launcherChoice(env).startsWith('compiled ')).toBe(true);
    expect(launcherChoice({ ...env, CW_BOARD_TOKEN_SERVICE: TOKEN_SERVICE })).toBe('node-relay');
  }, 120_000);
});
