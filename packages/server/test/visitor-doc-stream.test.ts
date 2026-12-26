/**
 * Visitor streams use the same doc view as the REST route.
 *
 * A. A share visitor on a doc's stream, a board's stream and a task's stream,
 *    live and replayed. The operator's stream of the same events is the
 *    control on each: it carries the whole doc and the file news.
 * B. A member's connected agent: the same two streams, its edit and content
 *    answers, and its MCP session's pushes, of a doc and of the board. The
 *    board's lead is the control.
 *
 * Real servers, port 0, a temp data dir, invented names.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { visitorDocView } from '../src/share/redact-meta.ts';
import { accessHarness, mintAccessShare } from './access-share.ts';
import {
  type Feed,
  type Send,
  identityHeaders,
  initialize,
  listen,
  openStream,
  rpc,
} from './connector-harness.ts';
import { signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';

const json = { 'content-type': 'application/json' };
const ALICE = { id: 'known-alice', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const LEAD = 'Harborlight Lead';
const LEAD_ID = 'agent-harborlight-lead';

type Headers = Record<string, string>;
interface Frame {
  id: string;
  data: Record<string, unknown> & { event: string; doc?: Record<string, unknown> };
}
interface Stream {
  text: () => string;
  frames: () => Frame[];
  stop: () => void;
}

let handle: ServerHandle;
let dataDir = '';
let base = '';
let board = '';
const open: Array<{ stop: () => void }> = [];

const get = (path: string, headers: Headers = {}) => fetch(`${base}${path}`, { headers });

async function post<T>(path: string, body: unknown, headers: Headers = {}): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { ...json, ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

/** An event stream, read from now until the test ends. */
async function stream(path: string, headers: Headers = {}): Promise<Stream> {
  const abort = new AbortController();
  const res = await fetch(`${base}${path}/events:stream`, { headers, signal: abort.signal });
  if (!res.ok || !res.body) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = '';
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      // Stopped with a read in flight; what was collected stands.
    }
  })();
  const out: Stream = {
    text: () => text,
    // Whole frames only: what follows the last blank line is still arriving.
    frames: () =>
      text
        .split('\n\n')
        .slice(0, -1)
        .flatMap((block) => {
          const line = (name: string) =>
            block
              .split('\n')
              .find((l) => l.startsWith(name))
              ?.slice(name.length);
          const data = line('data: ');
          return data === undefined ? [] : [{ id: line('id: ') ?? '', data: JSON.parse(data) }];
        }),
    stop: () => abort.abort(),
  };
  open.push(out);
  return out;
}

const frameWith = (s: Stream, words: string) =>
  s.frames().find((f) => JSON.stringify(f.data).includes(words));

const hears = (s: Stream, words: string) =>
  waitFor(() => frameWith(s, words), { describe: `the stream to carry "${words}"` });

/** The frame that carries a comment's words. */
function commentFrame(s: Stream, words: string): Frame {
  const hit = frameWith(s, words);
  if (!hit) throw new Error(`no frame carries "${words}"`);
  return hit;
}

const events = (s: Stream) => s.frames().map((f) => f.data.event);

async function makeDoc(name: string): Promise<{ docId: string; path: string }> {
  const path = join(dataDir, `${name}.md`);
  writeFileSync(path, `# ${name}\n\nIntro paragraph.\n\nKeep this sentence.\n`);
  const made = await post<{ docId: string }>(`/workspaces/${board}/docs`, {
    docId: name,
    type: 'markdown',
    sourceUrl: path,
  });
  return { docId: made.docId, path };
}

const comment = (docId: string, text: string) =>
  post(`/workspaces/${board}/docs/${docId}/threads/by_find`, {
    author: ALICE,
    text,
    find: 'Keep this sentence',
  });

/** An unsaved edit in the doc, then another version of its file. */
function fileChangesUnderAnEdit(doc: { docId: string; path: string }): void {
  const edited = handle.docStore.docEdits.findAndReplace(doc.docId, {
    find: 'Intro paragraph.',
    replace: 'Edited in the doc.',
  });
  expect(edited.ok).toBe(true);
  writeFileSync(doc.path, '# Riverbend\n\nEdited in the file.\n\nKeep this sentence.\n');
  expect(handle.docStore.bindings.reconcileNow(doc.docId)).toBe('conflict');
}

async function stopAll(): Promise<void> {
  for (const s of open.splice(0)) s.stop();
  await handle.stop();
  rmSync(dataDir, { recursive: true, force: true });
}

describe('A. a share visitor’s streams', () => {
  let visitor: Headers;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-visitor-stream-'));
    const access = await accessHarness();
    handle = createServer({ port: 0, dataDir, ...access.serverOptions });
    base = `http://127.0.0.1:${handle.port}`;
    board = (await post<{ workspace: { id: string } }>('/workspaces', { name: 'Harborlight' }))
      .workspace.id;
    visitor = (await mintAccessShare(base, { ...access, shareLinks: handle.shareLinks }, board))
      .headers;
  });
  afterAll(stopAll);

  for (const [where, pathOf] of [
    ['a doc’s stream', (docId: string) => `/workspaces/${board}/docs/${docId}`],
    ['the board’s stream', () => `/workspaces/${board}`],
  ] as const) {
    it(`${where} carries the REST view of the doc, live and replayed`, async () => {
      const doc = await makeDoc(where.startsWith('a doc') ? 'tide-chart' : 'coast-table');
      const path = pathOf(doc.docId);
      const owner = await stream(path);
      const seen = await stream(path, visitor);
      await comment(doc.docId, 'Before the file changed');
      fileChangesUnderAnEdit(doc);
      await comment(doc.docId, 'After the file changed');
      await hears(owner, 'After the file changed');
      await hears(seen, 'After the file changed');

      expect(events(owner)).toContain('doc.sync_error');
      expect(owner.text()).toContain(dataDir);
      expect(events(seen)).not.toContain('doc.sync_error');
      expect(seen.text()).not.toContain(dataDir);

      const rest = (await (
        await get(`/workspaces/${board}/docs/${doc.docId}?format=json`, visitor)
      ).json()) as { meta: Record<string, unknown> };
      const { lastActivityAt: _at, ...meta } = rest.meta;
      const { lastActivityAt: _frameAt, ...streamed } =
        commentFrame(seen, 'After the file changed').data.doc ?? {};
      expect(streamed).toEqual(meta);
      expect(streamed.docId).toBe(doc.docId);

      const from = { 'last-event-id': commentFrame(seen, 'Before the file changed').id };
      const ownerAgain = await stream(path, from);
      const seenAgain = await stream(path, { ...visitor, ...from });
      await hears(ownerAgain, 'After the file changed');
      await hears(seenAgain, 'After the file changed');
      expect(events(ownerAgain)).toContain('doc.sync_error');
      expect(events(seenAgain)).not.toContain('doc.sync_error');
      expect(seenAgain.text()).not.toContain(dataDir);
    });
  }

  it('a task’s stream carries the same view', async () => {
    const { task } = await post<{ task: { id: string } }>(`/workspaces/${board}/tasks`, {
      author: ALICE,
      title: 'Reader can read the tide chart',
    });
    const path = `/workspaces/${board}/docs/task:${task.id}`;
    const owner = await stream(path);
    const seen = await stream(path, visitor);
    await post(`${path}/threads`, {
      author: ALICE,
      text: 'Is the harbour table hourly?',
      anchor: { kind: 'subject' },
    });
    await hears(owner, 'Is the harbour table hourly?');
    await hears(seen, 'Is the harbour table hourly?');
    const whole = commentFrame(owner, 'Is the harbour table hourly?').data.doc;
    expect(whole).toBeDefined();
    expect(commentFrame(seen, 'Is the harbour table hourly?').data.doc).toEqual(
      visitorDocView(whole as unknown as Parameters<typeof visitorDocView>[0], board),
    );
  });
});

describe('B. a member’s connected agent', () => {
  let member: { token: string; name: string };
  let leadToken = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-member-agent-doc-'));
    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    board = (
      await post<{ workspace: { id: string } }>('/workspaces', {
        name: 'Harborlight',
        leadAgentId: LEAD_ID,
      })
    ).workspace.id;
    leadToken = (
      await post<{ token: string }>('/api/board-tokens', {
        agentId: LEAD_ID,
        boardId: board,
        label: 'lead',
      })
    ).token;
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
    const out = (await redeemed.json()) as { token: string; mcp: { headers: Headers } };
    member = { token: out.token, name: out.mcp.headers['X-CW-Agent'] ?? '' };
  });
  afterAll(stopAll);

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it('reads the REST view of the doc on both streams', async () => {
    const doc = await makeDoc('swell-chart');
    for (const path of [`/workspaces/${board}/docs/${doc.docId}`, `/workspaces/${board}`]) {
      const owner = await stream(path);
      const seen = await stream(path, bearer(member.token));
      const words = `A note for ${path}`;
      await comment(doc.docId, words);
      await hears(owner, words);
      await hears(seen, words);
      expect(owner.text()).toContain(dataDir);
      expect(seen.text()).not.toContain(dataDir);
    }
  });

  it('gets its edit and the content without the state of the file', async () => {
    const doc = await makeDoc('moon-chart');
    fileChangesUnderAnEdit(doc);
    const at = `/workspaces/${board}/docs/${doc.docId}`;
    const answers = async (headers: Headers, find: string, replace: string) => ({
      edit: await post<Record<string, unknown>>(
        `${at}/find_and_replace`,
        { find, replace },
        headers,
      ),
      content: (await (await get(`${at}/content`, headers)).json()) as Record<string, unknown>,
    });
    const own = await answers({}, 'Keep this', 'Keep that');
    const lead = await answers(bearer(leadToken), 'Keep that', 'Keep the');
    const theirs = await answers(bearer(member.token), 'Keep the', 'Keep one');
    for (const whole of [own, lead]) {
      expect(whole.edit.syncError).toBeDefined();
      expect(whole.content.syncError).toBeDefined();
    }
    expect(theirs.edit.ok).toBe(true);
    expect(theirs.edit).not.toHaveProperty('syncError');
    expect(theirs.content.plainText).toContain('Keep one sentence');
    expect(theirs.content).not.toHaveProperty('syncError');
  });

  const send: Send = (method, headers, body) =>
    fetch(`${base}/workspaces/${board}/mcp`, {
      method,
      headers: { ...json, accept: 'application/json, text/event-stream', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** An MCP session that watches one doc, or the board (`ws:<id>`). */
  const session = async (token: string, name: string, docId: string): Promise<Feed> => {
    const headers = { ...identityHeaders(name, '/'), ...bearer(token) };
    const sid = await initialize(send, headers);
    const feed = listen(await openStream(send, sid, headers));
    open.push(feed);
    const watched = await rpc(send, sid, headers, 'tools/call', {
      name: 'watch_doc',
      arguments: { workspaceId: board, docId },
    });
    expect(JSON.stringify(watched.body)).not.toContain('"isError":true');
    return feed;
  };

  it('hears comments over MCP, and the lead hears about the file too', async () => {
    const doc = await makeDoc('wind-chart');
    const lead = await session(leadToken, LEAD, doc.docId);
    const theirs = await session(member.token, member.name, doc.docId);
    fileChangesUnderAnEdit(doc);
    await comment(doc.docId, 'The wind table changed');
    for (const feed of [lead, theirs]) {
      await waitFor(() => feed.channelTexts().join('\n').includes('The wind table changed'), {
        describe: 'the session to hear the comment',
      });
    }
    expect(lead.channelTexts().join('\n')).toContain('[sync error]');
    expect(theirs.channelTexts().join('\n')).not.toContain('[sync error]');
  }, 30_000);

  it('hears the board’s work over MCP, and the lead hears spoken requests too', async () => {
    const lead = await session(leadToken, LEAD, `ws:${board}`);
    const theirs = await session(member.token, member.name, `ws:${board}`);
    handle.tasks.recordVoiceRequest(board, {
      transcript: 'Move the tide chart up',
      route: 'agent',
      ack: 'On it.',
      actor: ALICE,
    });
    await post(`/workspaces/${board}/tasks`, {
      author: ALICE,
      title: 'Reader can read the current chart',
    });
    for (const feed of [lead, theirs]) {
      await waitFor(
        () => feed.channelTexts().join('\n').includes('Reader can read the current chart'),
        { describe: 'the session to hear the new task' },
      );
    }
    expect(lead.channelTexts().join('\n')).toContain('Move the tide chart up');
    expect(theirs.channelTexts().join('\n')).not.toContain('voice.request');
  }, 30_000);
});
