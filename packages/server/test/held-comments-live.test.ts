/**
 * An open Home gains a doc's held-comments row the moment a commenter's
 * comment is held, and no agent is woken by it.
 *
 * Holding a comment fires no thread event (agents must not read held words),
 * so without its own frame a board page open on Home would wait for an
 * unrelated change to show the row. The frame (`comments.held`) goes to the
 * board's PAGE streams only: an agent's stream on the same board never gets
 * it, and the frame names the doc and carries no words.
 *
 * Driven through the real route table behind an Access-fronted share
 * hostname, as `held-comments.test.ts` is. Every name here is invented.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { accessHarness } from './access-share.ts';
import { type FrameListener, listenFrames } from './sse-frames.ts';
import { waitFor } from './wait-for.ts';

const SHARE_AUD = 'aud-held-live';
const SHARE_HOST = 'share.example.test';
const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC' };
const COMMENTER = 'bob@harborlight.example';
const EDITOR = 'riverbend@harborlight.example';
const HELD_WORDS = 'Saltmarsh wants the banner moved';
const EDITOR_WORDS = 'The heading reads oddly';
const AGENT = 'agent-harborlight';

const ANCHOR = {
  kind: 'element',
  fingerprint: {
    tag: 'P',
    stableAttrs: {},
    classes: [],
    text: 'Body.',
    path: 'P[0] > BODY[0]',
    dataAttrs: {},
  },
  snippet: { text: 'Body.' },
};

describe('a held comment reaches an open Home, and no agent', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let board: string;
  let docId: string;
  let page: FrameListener;
  let agent: FrameListener;
  let signJwt: (aud: string, email?: string) => Promise<string>;

  const req = (path: string, host: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      redirect: 'manual',
      ...init,
      headers: { host, ...((init.headers as Record<string, string>) ?? {}) },
    });
  const local = (path: string, body?: unknown) =>
    req(path, `localhost:${handle.port}`, {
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
  const join_ = async (email: string, access: 'comment' | undefined) => {
    const r = await local('/api/share/workspace', { workspaceId: board });
    const { link } = (await r.json()) as { link: { linkId: string } };
    const redeemed = await req(`/s/${link.linkId}`, SHARE_HOST, {
      headers: { ...CF_RAY, 'cf-access-jwt-assertion': await signJwt(SHARE_AUD, email) },
    });
    expect(redeemed.status).toBe(302);
    expect(handle.shareLinks.setMemberRole(board, email, 'member', access)).toBe(true);
  };
  const author = { id: 'ignored', name: 'Ignored', kind: 'person' };
  const threadsPath = () => `/workspaces/${board}/docs/${docId}/threads`;

  beforeAll(async () => {
    const access = await accessHarness(EDITOR);
    signJwt = access.signJwt;
    dataDir = mkdtempSync(join(tmpdir(), 'held-live-'));
    handle = createServer({
      port: 0,
      dataDir,
      ...access.serverOptions,
      shareLinkHosts: [SHARE_HOST],
      shareLinkAudience: SHARE_AUD,
    });
    base = `http://127.0.0.1:${handle.port}`;
    const created = await local('/workspaces', { name: 'Harborlight' });
    board = ((await created.json()) as { workspace: { id: string } }).workspace.id;
    const path = join(dataDir, 'riverbend-notes.md');
    writeFileSync(path, '# Riverbend notes\n\nBody.\n');
    const doc = await local(`/workspaces/${board}/docs`, {
      docId: 'riverbend-notes',
      type: 'markdown',
      sourceUrl: path,
    });
    docId = ((await doc.json()) as { docId: string }).docId;
    expect((await local(`/workspaces/${board}/docs:attach`, { docId })).status).toBe(200);
    handle.shareLinks.addToAudience(board, ['@harborlight.example'], 'Saltmarsh');
    await join_(COMMENTER, 'comment');
    await join_(EDITOR, undefined);
    // Both open before anyone writes: Home's stream, and an attached agent's.
    page = listenFrames(await local(`/workspaces/${board}/events:stream`));
    agent = listenFrames(
      await local(`/workspaces/${board}/events:stream?agentId=${encodeURIComponent(AGENT)}`),
    );
  });

  afterAll(async () => {
    await page?.stop();
    await agent?.stop();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('tells the open page, naming the doc and carrying no words', async () => {
    const held = await asMember(COMMENTER, threadsPath(), {
      author,
      text: HELD_WORDS,
      anchor: ANCHOR,
    });
    expect(held.status, await held.clone().text()).toBe(200);
    await waitFor(() => page.frames.some((f) => f.event === 'comments.held'), {
      describe: 'the held frame on the page stream',
    });
    const frame = page.frames.find((f) => f.event === 'comments.held');
    expect(frame?.data).toEqual({ event: 'comments.held', workspaceId: board, docId });
    expect(JSON.stringify(page.frames)).not.toContain(HELD_WORDS);
    // What the page does on the frame: re-read the queue, which now has the row.
    const rows = (await (await local(`/workspaces/${board}/review-items`)).json()) as {
      items: Array<{ docId: string; threadId: string }>;
    };
    expect(rows.items.filter((r) => r.docId === docId && r.threadId === 'held')).toHaveLength(1);
  });

  it('keeps the frame off the agent’s stream on the same board', async () => {
    // Positive control: this agent stream does hear the board's comments —
    // an editor's, posted after the held one, arrives on it.
    const posted = await asMember(EDITOR, threadsPath(), {
      author,
      text: EDITOR_WORDS,
      anchor: ANCHOR,
    });
    expect(posted.status, await posted.clone().text()).toBe(200);
    await waitFor(() => JSON.stringify(agent.frames).includes(EDITOR_WORDS), {
      describe: 'the editor’s comment on the agent stream',
    });
    // The held frame was broadcast before that one, so it would be here by now.
    expect(agent.frames.map((f) => f.event)).not.toContain('comments.held');
    expect(JSON.stringify(agent.frames)).not.toContain(HELD_WORDS);
  });
});
