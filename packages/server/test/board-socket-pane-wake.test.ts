/**
 * A project machine's lead is woken by typing into its terminal, from an
 * inbox its relay keeps (packages/mcp/src/relay/pane-wake.ts). The real node
 * relay, started through the plugin's launcher on a board's socket, against
 * a real server behind an Access share, so a commenter's comment is held:
 *
 * A. An editor's comment addressed to the lead lands in the inbox, with its
 *    words, and a comment a commenter wrote first is held and never does.
 * B. A session without `CW_LEAD_ROOT` keeps no inbox, though it hears the
 *    same comment on its channel (a Mac session is unchanged).
 *
 * The typing half, which never types the inbox's words, is
 * project-machine-lead-wake.test.ts. All fixtures synthetic; port 0; a short
 * socket folder under /private/tmp, because a unix socket path must fit in
 * 104 bytes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
import { boardSocketPath } from '../src/board-sockets.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { accessHarness } from './access-share.ts';
import { type StdioChild, nodeRelayArm, startChild } from './relay-harness.ts';
import { waitFor } from './wait-for.ts';

const AGENT = 'Harborlight Lead';
const AGENT_ID = resolveAgentAuthor({ CW_AGENT_NAME: AGENT, CW_AUTHOR: 'agent' }).id;
const SHARE_AUD = 'aud-pane-wake';
const SHARE_HOST = 'share.example.test';
const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC' };
const COMMENTER = 'bob@harborlight.example';
const EDITOR = 'alice@harborlight.example';
const HELD_WORDS = 'Saltmarsh wants the banner moved';
const EDITOR_WORDS = 'Riverbend asks whether the survey is filed';
const ARM = nodeRelayArm();

let h: ServerHandle;
let dataDir: string;
let workDir: string;
let socketRoot: string;
let base: string;
let signJwt: (aud: string, email?: string) => Promise<string>;
let children: StdioChild[] = [];

const req = (path: string, host: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    redirect: 'manual',
    ...init,
    headers: { host, ...((init.headers as Record<string, string>) ?? {}) },
  });
const local = (path: string, body?: unknown) =>
  req(path, `localhost:${h.port}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
const asMember = async (email: string, path: string, body: unknown) =>
  req(path, SHARE_HOST, {
    method: 'POST',
    headers: {
      ...CF_RAY,
      'cf-access-jwt-assertion': await signJwt(SHARE_AUD, email),
      'content-type': 'application/json',
      origin: `http://${SHARE_HOST}`,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(body),
  });

/** A board with a commenter and an editor admitted, and one task. */
async function board(name: string): Promise<{ ws: string; threads: string }> {
  const created = await local('/workspaces', { name });
  const ws = ((await created.json()) as { workspace: { id: string } }).workspace.id;
  h.shareLinks.addToAudience(ws, ['@harborlight.example'], 'Saltmarsh');
  for (const [email, access] of [
    [COMMENTER, 'comment'],
    [EDITOR, undefined],
  ] as const) {
    const r = await local('/api/share/workspace', { workspaceId: ws });
    const { link } = (await r.json()) as { link: { linkId: string } };
    const redeemed = await req(`/s/${link.linkId}`, SHARE_HOST, {
      headers: { ...CF_RAY, 'cf-access-jwt-assertion': await signJwt(SHARE_AUD, email) },
    });
    expect(redeemed.status).toBe(302);
    expect(h.shareLinks.setMemberRole(ws, email, 'member', access)).toBe(true);
  }
  const task = await local(`/workspaces/${ws}/tasks`, {
    title: 'File the Harborlight survey',
    assignee: AGENT_ID,
  });
  const taskId = ((await task.json()) as { task: { id: string } }).task.id;
  return { ws, threads: `/workspaces/${ws}/docs/${encodeURIComponent(`task:${taskId}`)}/threads` };
}

const comment = (text: string) => ({
  author: { id: 'ignored', name: 'Ignored', kind: 'person' },
  text,
  anchor: { kind: 'subject' },
  to: [AGENT_ID],
});

async function leadRelay(ws: string, env: Record<string, string>): Promise<StdioChild> {
  const child = startChild(
    ARM,
    {
      CW_AGENT_NAME: AGENT,
      CW_RELAY_INIT_WAIT_MS: '1500',
      CW_BOARD_SOCKET: boardSocketPath(join(socketRoot, 'boards'), ws),
      CW_WORKSPACE_ID: ws,
      CW_LEAD: '1',
      ...env,
    },
    workDir,
  );
  children.push(child);
  await child.handshake();
  await waitFor(() => child.stderr().includes(`auto-attach: attach_agent on ${ws} done`), {
    timeout: 10_000,
    describe: 'the lead attached',
  });
  return child;
}

beforeAll(async () => {
  const access = await accessHarness(EDITOR);
  signJwt = access.signJwt;
  dataDir = mkdtempSync(join(tmpdir(), 'pane-wake-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'pane-wake-work-')));
  socketRoot = mkdtempSync(
    process.platform === 'darwin' ? '/private/tmp/bpw-' : join(tmpdir(), 'bpw-'),
  );
  h = createServer({
    port: 0,
    dataDir,
    boardSocketDir: join(socketRoot, 'boards'),
    ...access.serverOptions,
    shareLinkHosts: [SHARE_HOST],
    shareLinkAudience: SHARE_AUD,
  });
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

describe('A. a project machine lead keeps an inbox', () => {
  it('holds an editor’s comment to it and never a held one', async () => {
    const { ws, threads } = await board('Harborlight');
    const leadRoot = mkdtempSync(join(tmpdir(), 'pane-wake-lead-'));
    const inbox = join(leadRoot, 'board-inbox.md');
    const child = await leadRelay(ws, { CW_LEAD_ROOT: leadRoot });

    const held = await asMember(COMMENTER, threads, comment(HELD_WORDS));
    expect(held.status, await held.clone().text()).toBe(200);
    // Positive control: the editor's comment, posted after the held one,
    // reaches the inbox, so the held one would be there by now.
    const posted = await asMember(EDITOR, threads, comment(EDITOR_WORDS));
    expect(posted.status, await posted.clone().text()).toBe(200);
    await waitFor(() => existsSync(inbox) && readFileSync(inbox, 'utf8').includes(EDITOR_WORDS), {
      timeout: 10_000,
      describe: 'the editor’s comment in the inbox',
    });
    const text = readFileSync(inbox, 'utf8');
    expect(text).not.toContain(HELD_WORDS);
    expect(JSON.stringify(child.channel())).not.toContain(HELD_WORDS);
    // Nothing the transport says about itself.
    expect(text).not.toContain('replay.gap');
    expect(text).not.toContain('watches.restored');
    rmSync(leadRoot, { recursive: true, force: true });
  }, 30_000);
});

describe('B. any other session keeps none', () => {
  it('hears the comment on its channel and writes no inbox', async () => {
    const { ws, threads } = await board('Riverbend');
    const child = await leadRelay(ws, {});
    const posted = await asMember(EDITOR, threads, comment(EDITOR_WORDS));
    expect(posted.status, await posted.clone().text()).toBe(200);
    await waitFor(() => JSON.stringify(child.channel()).includes(EDITOR_WORDS), {
      timeout: 10_000,
      describe: 'the comment on the channel',
    });
    expect(existsSync(join(workDir, 'board-inbox.md'))).toBe(false);
    expect(child.stderr()).not.toContain('pane-wake:');
  }, 30_000);
});
