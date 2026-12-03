/**
 * A commenter's comments are held until an editor releases them.
 *
 * Driven through the real route table behind an Access-fronted share hostname,
 * with three members: Alice reads only, Bob comments, Riverbend has the level
 * every member had before levels existed (edit). While Bob's words are held,
 * no read an agent makes — the thread list, a thread by id, the doc's event
 * stream, the review queue — carries them; the doc shows one review item for
 * however many are held; and an editor's release moves them into the threads
 * with one event naming the doc. Every name here is invented.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { type ServerHandle, createServer } from '../src/server.ts';
import { accessHarness } from './access-share.ts';
import { type FrameListener, listenFrames } from './sse-frames.ts';
import { waitFor } from './wait-for.ts';

const SHARE_AUD = 'aud-held-comments';
const SHARE_HOST = 'share.example.test';
const CF_RAY = { 'cf-ray': '8a1b2c3d4e5f-SJC' };

const VIEWER = 'alice@harborlight.example';
const COMMENTER = 'bob@harborlight.example';
const EDITOR = 'riverbend@harborlight.example';

const HELD_NEW = 'Saltmarsh wants the banner moved';
const HELD_REPLY = 'and the footer is too tall';
const EDITOR_WORDS = 'The heading reads oddly';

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

let handlePort = 0;

/** A websocket upgrade sent by hand, so the refusal's status and body can be read. */
function upgradeAnswer(
  path: string,
  authorization: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect(handlePort, '127.0.0.1');
    let raw = '';
    const done = () => {
      const [head = '', body = ''] = raw.split('\r\n\r\n');
      resolve({ status: Number(head.split(' ')[1]), body });
    };
    sock.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      const length = /content-length:\s*(\d+)/i.exec(raw)?.[1];
      const split = raw.indexOf('\r\n\r\n');
      if (length !== undefined && split >= 0 && raw.length - split - 4 >= Number(length)) {
        sock.destroy();
        done();
      }
    });
    sock.on('end', done);
    sock.on('error', reject);
    sock.write(
      [
        `GET ${path} HTTP/1.1`,
        `Host: localhost:${handlePort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        `Authorization: ${authorization}`,
        '',
        '',
      ].join('\r\n'),
    );
  });
}

describe('a commenter’s comments are held until an editor releases them', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let board: string;
  let docId: string;
  let stream: FrameListener;
  let editorThread: string;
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
  const join_ = async (email: string, access: 'view' | 'comment' | undefined) => {
    const r = await local('/api/share/workspace', { workspaceId: board });
    expect(r.status, await r.clone().text()).toBe(200);
    const { link } = (await r.json()) as { link: { linkId: string } };
    const redeemed = await req(`/s/${link.linkId}`, SHARE_HOST, {
      headers: { ...CF_RAY, 'cf-access-jwt-assertion': await signJwt(SHARE_AUD, email) },
    });
    expect(redeemed.status).toBe(302);
    expect(handle.shareLinks.setMemberRole(board, email, 'member', access)).toBe(true);
  };
  const author = { id: 'ignored', name: 'Ignored', kind: 'person' };
  const docPath = () => `/workspaces/${board}/docs/${docId}`;

  /** Everything an agent reads about the doc's discussion, as one string. */
  const agentReads = async (): Promise<string> => {
    const threads = await (await local(`${docPath()}/threads`)).text();
    const queue = await (await local(`/workspaces/${board}/review-items`)).text();
    const frames = JSON.stringify(stream.frames);
    return `${threads}\n${queue}\n${frames}`;
  };
  const heldRows = async () => {
    const res = await local(`/workspaces/${board}/review-items`);
    const body = (await res.json()) as { items: Array<{ docId: string; threadId: string }> };
    return body.items.filter((r) => r.docId === docId && r.threadId === 'held');
  };

  /** A doc socket that asks for the whole doc, as a client's first sync does. */
  const syncFor = async (headers: Record<string, string>) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}${docPath()}/y`, {
      headers,
    } as unknown as string[]);
    ws.binaryType = 'arraybuffer';
    const frames: string[] = [];
    const closed = new Promise<number>((resolve) =>
      ws.addEventListener('close', (e) => resolve((e as CloseEvent).code)),
    );
    ws.addEventListener('message', (e) =>
      frames.push(new TextDecoder().decode(e.data as ArrayBuffer)),
    );
    const opened = await new Promise<boolean>((resolve) => {
      ws.addEventListener('open', () => resolve(true));
      ws.addEventListener('error', () => resolve(false));
      ws.addEventListener('close', () => resolve(false));
    });
    if (opened) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.writeSyncStep1(enc, new Y.Doc());
      ws.send(encoding.toUint8Array(enc));
      // The doc's state arrives in one sync answer, the editor's words in it.
      await waitFor(() => frames.some((f) => f.includes(EDITOR_WORDS)), {
        describe: 'the sync answer',
      });
    }
    return { ws, frames, opened, closed };
  };

  beforeAll(async () => {
    const access = await accessHarness(VIEWER);
    signJwt = access.signJwt;
    dataDir = mkdtempSync(join(tmpdir(), 'held-comments-'));
    handle = createServer({
      port: 0,
      dataDir,
      ...access.serverOptions,
      shareLinkHosts: [SHARE_HOST],
      shareLinkAudience: SHARE_AUD,
    });
    base = `http://127.0.0.1:${handle.port}`;
    handlePort = handle.port;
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
    await join_(VIEWER, 'view');
    await join_(COMMENTER, 'comment');
    await join_(EDITOR, undefined);
    // A watching agent's stream on the doc, open before anyone writes.
    stream = listenFrames(await local(`${docPath()}/events:stream`));
  });

  afterAll(async () => {
    await stream?.stop();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('posts an editor’s comment at once, and holds a commenter’s new thread and reply', async () => {
    const edited = await asMember(EDITOR, `${docPath()}/threads`, {
      author,
      text: EDITOR_WORDS,
      anchor: ANCHOR,
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    editorThread = ((await edited.json()) as { thread: { id: string } }).thread.id;

    const fresh = await asMember(COMMENTER, `${docPath()}/threads`, {
      author,
      text: HELD_NEW,
      anchor: ANCHOR,
    });
    expect(fresh.status, await fresh.clone().text()).toBe(200);
    const reply = await asMember(COMMENTER, `${docPath()}/threads/${editorThread}/comments`, {
      author,
      text: HELD_REPLY,
    });
    expect(reply.status, await reply.clone().text()).toBe(200);

    // Positive control: the editor's words reach the agent's reads and stream.
    await waitFor(() => JSON.stringify(stream.frames).includes(EDITOR_WORDS), {
      describe: 'the editor’s comment on the stream',
    });
    const reads = await agentReads();
    expect(reads).toContain(EDITOR_WORDS);
    // The commenter's words reach none of them.
    expect(reads).not.toContain(HELD_NEW);
    expect(reads).not.toContain(HELD_REPLY);
    // People still have them, where the page reads them.
    const held = handle.docStore.docThreads.listHeld(docId);
    expect(held.flatMap((t) => t.comments.map((c) => c.text)).sort()).toEqual(
      [HELD_NEW, HELD_REPLY].sort(),
    );
    // And the posted thread holds only the editor's words.
    const posted = (await (await local(`${docPath()}/threads/${editorThread}`)).json()) as {
      thread: { comments: { text: string }[] };
    };
    expect(posted.thread.comments.map((c) => c.text)).toEqual([EDITOR_WORDS]);
  });

  it('shows one review item for the doc however many comments are held', async () => {
    const rows = await heldRows();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).toContain('2 comments wait');
  });

  it('keeps them out of get_doc and off an agent’s live socket', async () => {
    // get_doc's read: the editor's words are there, the held ones are not.
    const content = await (await local(`${docPath()}/content`)).text();
    expect(content).toContain(EDITOR_WORDS);
    expect(content).not.toContain(HELD_NEW);
    expect(content).not.toContain(HELD_REPLY);

    // The doc's live socket hands over the whole CRDT on sync. Positive
    // control: a person's socket on this machine does receive the held root,
    // which is how their page shows it.
    const person = await syncFor({ host: `localhost:${handle.port}` });
    expect(person.frames.some((f) => f.includes(HELD_NEW))).toBe(true);
    person.ws.close();

    // An agent with a token for this board is refused the socket: it reads
    // the doc through get_doc, which holds nothing back it should not.
    const minted = await local('/api/board-tokens', {
      agentId: 'agent-harborlight',
      boardId: board,
      label: 'held-comments',
    });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    const agent = await syncFor({
      host: `localhost:${handle.port}`,
      authorization: `Bearer ${token}`,
    });
    agent.ws.close();
    expect({
      opened: agent.opened,
      sawHeld: agent.frames.some((f) => f.includes(HELD_NEW)),
    }).toEqual({
      opened: false,
      sawHeld: false,
    });
    // And refused for that reason: the upgrade's own answer, read off the wire.
    const answer = await upgradeAnswer(`${docPath()}/y`, `Bearer ${token}`);
    expect(answer.status).toBe(403);
    expect(answer.body).toContain('held_comments_pending');
  });

  it('lets only a proven editor release them', async () => {
    const release = `${docPath()}/held/release`;
    const viewer = await asMember(VIEWER, release, { author });
    expect([viewer.status, ((await viewer.json()) as { error: string }).error]).toEqual([
      403,
      'view_only',
    ]);
    const commenter = await asMember(COMMENTER, release, { author });
    expect([commenter.status, ((await commenter.json()) as { error: string }).error]).toEqual([
      403,
      'comment_only',
    ]);
    // An agent on this machine names a person in the body and proves nothing.
    const agent = await local(release, { author: { id: 'known-bryan', name: 'Bryan' } });
    expect(agent.status).toBe(403);
    const agentAsItself = await local(release, {
      author: { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' },
    });
    expect(agentAsItself.status).toBe(403);
    expect(handle.docStore.docThreads.heldCount(docId)).toBe(2);
    expect(await agentReads()).not.toContain(HELD_NEW);
  });

  it('releases them into the threads with one event naming the doc, and clears the item', async () => {
    const before = stream.frames.length;
    const res = await asMember(EDITOR, `${docPath()}/held/release`, { author });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { released: number }).released).toBe(2);

    await waitFor(() => stream.frames.slice(before).some((f) => f.event === 'comments.released'), {
      describe: 'the release event',
    });
    const after = stream.frames.slice(before);
    const released = after.filter((f) => f.event === 'comments.released');
    expect(released).toHaveLength(1);
    expect(released[0]?.data?.docId).toBe(docId);
    expect(released[0]?.data?.count).toBe(2);
    // No per-comment frames: the agent is woken once.
    expect(after.filter((f) => f.event.startsWith('thread.'))).toEqual([]);

    const threads = (await (await local(`${docPath()}/threads`)).json()) as {
      threads: { id: string; comments: { text: string }[] }[];
    };
    const texts = threads.threads.flatMap((t) => t.comments.map((c) => c.text));
    expect(texts).toContain(HELD_NEW);
    // The reply joined the editor's thread, after the editor's words.
    const onEditors = threads.threads.find((t) => t.id === editorThread);
    expect(onEditors?.comments.map((c) => c.text)).toEqual([EDITOR_WORDS, HELD_REPLY]);
    expect(handle.docStore.docThreads.heldCount(docId)).toBe(0);
    expect(await heldRows()).toEqual([]);
  });

  it('hangs up an agent’s socket the moment a comment is held, before sending it', async () => {
    expect(handle.docStore.docThreads.heldCount(docId)).toBe(0);
    const minted = await local('/api/board-tokens', {
      agentId: 'agent-riverbend',
      boardId: board,
      label: 'held-late',
    });
    const { token } = (await minted.json()) as { token: string };
    const agentHeaders = { host: `localhost:${handle.port}`, authorization: `Bearer ${token}` };
    // Control: with nothing held, an agent's socket opens and syncs.
    const agent = await syncFor(agentHeaders);
    const person = await syncFor({ host: `localhost:${handle.port}` });
    expect(agent.opened).toBe(true);
    const late = 'Harborlight wants the map bigger';
    const posted = await asMember(COMMENTER, `${docPath()}/threads`, {
      author,
      text: late,
      anchor: ANCHOR,
    });
    expect(posted.status, await posted.clone().text()).toBe(200);
    await waitFor(() => person.frames.some((f) => f.includes(late)), {
      describe: 'the held comment on a person’s open page',
    });
    expect(await agent.closed).toBe(4403);
    expect(agent.frames.some((f) => f.includes(late))).toBe(false);
    person.ws.close();
    const release = await asMember(EDITOR, `${docPath()}/held/release`, { author });
    expect(release.status).toBe(200);
  });

  it('lets a held reply answer no ask, and a held author edit no posted words', async () => {
    const agent = { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' };
    const asked = await local(`${docPath()}/threads/${editorThread}/comments`, {
      author: agent,
      text: 'Priced it two ways.',
      review: {
        shape: 'decision',
        headline: 'Which price does the Harborlight stand open with?',
        detail: 'At 75c it is the dearest on the street; at 50c it sells out by noon.',
        options: [
          { id: 'o-75', label: 'Open at 75c' },
          { id: 'o-50', label: 'Keep 50c' },
        ],
      },
    });
    expect(asked.status, await asked.clone().text()).toBe(200);
    const reply = await asMember(COMMENTER, `${docPath()}/threads/${editorThread}/comments`, {
      author,
      text: 'Open at 75c',
    });
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(handle.docStore.docThreads.heldCount(docId)).toBe(1);
    const thread = async () =>
      (
        (await (await local(`${docPath()}/threads/${editorThread}`)).json()) as {
          thread: { comments: { id: string; text: string; review?: { answerText?: string } }[] };
        }
      ).thread;
    const ask = (await thread()).comments.find((c) => c.review);
    expect(ask?.review?.answerText).toBeUndefined();

    const first = (await thread()).comments[0];
    const edit = await asMember(COMMENTER, `${docPath()}/threads/${editorThread}/edit-comment`, {
      author,
      commentId: first?.id,
      text: 'Saltmarsh rewrote this',
    });
    expect([edit.status, ((await edit.json()) as { error: string }).error]).toEqual([
      403,
      'held_author',
    ]);
    expect((await thread()).comments[0]?.text).toBe(EDITOR_WORDS);
  });
});
