/**
 * A mock whose HTML arrives in the request (`routes/mockup-upload.ts`): how a
 * lead on another machine puts one on its board, changes it in place, and
 * what it is refused.
 *
 * Harborlight and Riverbend are two boards on one server. The lead holds a
 * board token for Harborlight and the lead seat on both.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_MOCKUP_VERSIONS, listMockupVersions } from '../src/mockup-versions.ts';
import { MOCK_HTML_MAX_BYTES, readDocCreateBody } from '../src/routes/mockup-upload.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { waitFor } from './wait-for.ts';

const LEAD = 'agent-harborlight-lead';
const MEMBER = 'agent-saltmarsh-builder';
const page = (words: string) =>
  `<!doctype html><html><head><title>Mock</title></head><body><h1 id="hero">${words}</h1></body></html>`;

let handle: ServerHandle;
let dataDir = '';
let workDir = '';
let base = '';
let harbor = '';
let river = '';
let token = '';
let memberToken = '';

interface Answer {
  status: number;
  text: string;
  body: Record<string, unknown>;
}

async function send(method: string, path: string, body?: unknown, bearer = ''): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {}
  return { status: res.status, text, body: parsed };
}

/** Attach a mock as the lead. */
const put = (docId: string, rest: Record<string, unknown>, ws = harbor, bearer = token) =>
  send('POST', `/workspaces/${ws}/docs`, { docId, type: 'mockup', ...rest }, bearer);

/** The mock itself: the sandboxed frame inside the page a person opens. */
const frameOf = (docId: string, query = '', ws = harbor) =>
  fetch(`${base}/workspaces/${ws}/mockups/${encodeURIComponent(docId)}?${query}cw-frame=1`);

async function made(docId: string, html: string): Promise<string> {
  const res = await put(docId, { html });
  expect(res.status, res.text).toBe(200);
  return res.body.docId as string;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-mock-upload-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'cw-mock-upload-work-')));
  handle = createServer({ port: 0, dataDir });
  base = `http://127.0.0.1:${handle.port}`;
  const board = async (name: string) => {
    const res = await send('POST', '/workspaces', { name, leadAgentId: LEAD });
    return (res.body.workspace as { id: string }).id;
  };
  harbor = await board('Harborlight');
  river = await board('Riverbend');
  const mint = async (agentId: string) =>
    (await send('POST', '/api/board-tokens', { agentId, boardId: harbor, label: 't' })).body
      .token as string;
  token = await mint(LEAD);
  memberToken = await mint(MEMBER);
});

afterAll(async () => {
  await handle.stop();
  for (const d of [dataDir, workDir]) rmSync(d, { recursive: true, force: true });
});

describe('a lead on another machine puts a mock on its board', () => {
  it('serves the HTML it sent, from an id the server chose', async () => {
    const res = await put('harbor-mock', { html: page('Tide chart'), title: 'Tide chart' });
    expect(res.status, res.text).toBe(200);
    const id = res.body.docId as string;
    expect(id).not.toBe('harbor-mock');
    expect(String(res.body.url)).toContain(`/workspaces/${harbor}/mockups/${id}`);
    expect(handle.tasks.getWorkspace(harbor)?.docIds).toContain(id);
    const frame = await frameOf(id);
    expect(frame.status).toBe(200);
    expect(frame.headers.get('x-mockup-source')).toBe('stored');
    expect(await frame.text()).toContain('Tide chart</h1>');
  });

  it('serves it under the sandbox a file mock gets', async () => {
    const file = join(workDir, 'local.html');
    writeFileSync(file, page('Local'));
    const local = await send('POST', `/workspaces/${harbor}/docs`, {
      docId: 'local-mock',
      type: 'mockup',
      sourceUrl: file,
    });
    expect(local.status, local.text).toBe(200);
    const stored = await made('boxed-mock', page('Boxed'));
    const policy = async (id: string) =>
      (await frameOf(id)).headers.get('content-security-policy') ?? '';
    const want = await policy(local.body.docId as string);
    expect(want).toContain('sandbox');
    expect(want).not.toContain('allow-same-origin');
    expect(await policy(stored)).toBe(want);
    // The address a person opens is the board's page around the frame, and
    // holds none of the mock's own markup as elements.
    const host = await fetch(`${base}/workspaces/${harbor}/mockups/${stored}`);
    expect(host.status).toBe(200);
    expect(await host.text()).not.toContain('<h1 id="hero">');
  });

  it('changes in place: same doc, same comments, an open page told, the old copy readable', async () => {
    const id = await made('round-mock', page('Round one'));
    const thread = await send('POST', `/workspaces/${harbor}/docs/${id}/threads`, {
      author: { id: 'known-reviewer', name: 'Alice', kind: 'known', color: '#2e7dd7' },
      text: 'Bigger title?',
      anchor: { kind: 'subject' },
    });
    expect(thread.status, thread.text).toBeLessThan(300);

    const stop = new AbortController();
    const stream = await fetch(`${base}/workspaces/${harbor}/docs/${id}/events:stream`, {
      signal: stop.signal,
    });
    expect(stream.status).toBe(200);
    let heard = '';
    void (async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of stream.body as unknown as AsyncIterable<Uint8Array>) {
          heard += decoder.decode(chunk, { stream: true });
        }
      } catch {
        /* stopped below */
      }
    })();

    expect(await made('round-mock', page('Round two'))).toBe(id);
    await waitFor(() => heard.includes('mockup.updated'), {
      describe: 'the open page hearing of the second round',
    });
    stop.abort();
    // The frame carries the doc's meta, less the board it was sent to.
    expect(heard).toContain(`"docId":"${id}"`);
    expect(heard).not.toContain('mockBoard');

    expect(await (await frameOf(id)).text()).toContain('Round two');
    expect(await (await frameOf(id, 'v=1&')).text()).toContain('Round one');
    const threads = await send('GET', `/workspaces/${harbor}/docs/${id}/threads`);
    expect(threads.text).toContain('Bigger title?');
  });

  it('keeps the last copies, and no more than the bound', async () => {
    const id = await made('bounded-mock', page('Copy 1'));
    for (let i = 2; i <= MAX_MOCKUP_VERSIONS + 2; i++)
      await made('bounded-mock', page(`Copy ${i}`));
    const kept = listMockupVersions(dataDir, id).map((r) => r.v);
    expect(kept).toHaveLength(MAX_MOCKUP_VERSIONS);
    expect(kept[0]).toBe(3);
    expect((await frameOf(id, 'v=3&')).status).toBe(200);
  });

  it('is still there after the server restarts, and can still be changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-mock-restart-'));
    const boot = () => {
      const server = createServer({ port: 0, dataDir: dir });
      return { server, at: `http://127.0.0.1:${server.port}` };
    };
    const post = async (at: string, path: string, body: unknown) =>
      (await (
        await fetch(`${at}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).json()) as { docId?: string; workspace?: { id: string } };
    let up = boot();
    try {
      const ws = (await post(up.at, '/workspaces', { name: 'Saltmarsh' })).workspace?.id ?? '';
      const mock = (words: string) =>
        post(up.at, `/workspaces/${ws}/docs`, { docId: 'm', type: 'mockup', html: page(words) });
      const id = (await mock('Before')).docId ?? '';
      await up.server.stop();
      up = boot();
      const read = async () =>
        (await fetch(`${up.at}/workspaces/${ws}/mockups/${id}?cw-frame=1`)).text();
      expect(await read()).toContain('Before');
      expect((await mock('After')).docId).toBe(id);
      expect(await read()).toContain('After');
    } finally {
      await up.server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what the upload refuses', () => {
  it('reads no file the lead names, and says to send the HTML', async () => {
    const secret = join(workDir, 'secret.html');
    writeFileSync(secret, page('Saltmarsh private'));
    const byPath = await put('path-mock', { sourceUrl: secret });
    expect(byPath.status).toBe(403);
    expect(byPath.body.error).toBe('out_of_lead_scope');
    expect(String(byPath.body.message)).toContain('html');
    // A path that does not exist gets the same answer, so the refusal says
    // nothing about the server's disk.
    const missing = await put('path-mock', { sourceUrl: join(workDir, 'absent.html') });
    expect(missing.body).toEqual(byPath.body);
    const both = await put('path-mock', { sourceUrl: secret, html: page('x') });
    expect(both.status).toBe(400);
    const list = await send('GET', `/workspaces/${harbor}/docs?kind=mockup&full=1`);
    expect(list.text).not.toContain('path-mock');
  });

  it('takes no path, board, set or owner from the body', async () => {
    const res = await put('claims-mock', {
      html: page('Claims'),
      owner: '/home/alice',
      workspaceRoot: workDir,
      relPath: '../outside.html',
      setId: 'set-of-another',
      workspaceId: river,
      webhookUrl: 'https://riverbend.example/hook',
    });
    expect(res.status, res.text).toBe(200);
    const meta = handle.docStore.peekMeta(res.body.docId as string);
    expect(meta).toMatchObject({ type: 'mockup', alias: 'claims-mock' });
    for (const key of ['owner', 'workspaceRoot', 'relPath', 'setId', 'workspaceId', 'sourceUrl'])
      expect([key, meta?.[key as 'owner']]).toEqual([key, undefined]);
    expect(handle.docStore.get(res.body.docId as string)?.webhookUrl).toBeUndefined();
    expect(handle.tasks.getWorkspace(river)?.docIds ?? []).not.toContain(res.body.docId);
  });

  it('takes over no doc on another board, and does not say what it is', async () => {
    const file = join(workDir, 'river-plan.md');
    writeFileSync(file, '# River plan\n');
    const plan = await send('POST', `/workspaces/${river}/docs`, {
      docId: 'river-plan',
      sourceUrl: file,
    });
    const mock = await send('POST', `/workspaces/${river}/docs`, {
      docId: 'river-mock',
      type: 'mockup',
      html: page('River'),
    });
    expect(mock.status, mock.text).toBe(200);
    const id = mock.body.docId as string;
    for (const name of ['river-plan', plan.body.docId as string, 'river-mock', id]) {
      const res = await put(name, { html: page('Taken') });
      expect([name, res.status]).toEqual([name, 409]);
      expect(res.text).not.toContain(river);
      if (name !== id) expect(res.text).not.toContain(id);
    }
    expect(await (await frameOf(id, '', river)).text()).toContain('River</h1>');
    // Even once the owner puts that mock on Harborlight as well.
    await send('POST', `/workspaces/${harbor}/docs:attach`, { docId: id });
    expect((await put('river-mock', { html: page('Taken') })).status).toBe(409);
    expect((await put('river-mock', { html: page('Taken') }, river)).status).toBe(403);
  });

  it('takes up a mock with no file that only this board holds, as a moved board’s is', async () => {
    const bare = await send('POST', `/workspaces/${harbor}/docs`, {
      docId: 'moved-mock',
      type: 'mockup',
    });
    expect(bare.status, bare.text).toBe(200);
    const id = bare.body.docId as string;
    expect(handle.docStore.peekMeta(id)?.mockBoard).toBeUndefined();
    const sent = await put('moved-mock', { html: page('Moved') });
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.docId).toBe(id);
    expect(await (await frameOf(id)).text()).toContain('Moved</h1>');

    // One that Riverbend holds as well is not this lead's to change.
    const shared = await send('POST', `/workspaces/${river}/docs`, {
      docId: 'shared-mock',
      type: 'mockup',
    });
    await send('POST', `/workspaces/${harbor}/docs:attach`, { docId: shared.body.docId });
    expect((await put('shared-mock', { html: page('Taken') })).status).toBe(409);
  });

  it('refuses a title longer than a doc may have', async () => {
    const res = await put('long-mock', { html: page('x'), title: 'a'.repeat(201) });
    expect(res.status, res.text).toBe(400);
    expect(handle.docStore.docExists('long-mock')).toBe(false);
  });

  it('leaves a mock bound to a file, and any doc that is not a mock, as they were', async () => {
    const file = join(workDir, 'bound.html');
    writeFileSync(file, page('Bound'));
    const bound = await send('POST', `/workspaces/${harbor}/docs`, {
      docId: 'bound-mock',
      type: 'mockup',
      sourceUrl: file,
    });
    expect((await put('bound-mock', { html: page('Taken') })).status).toBe(409);
    expect(await (await frameOf(bound.body.docId as string)).text()).toContain('Bound</h1>');

    const plan = join(workDir, 'plan.md');
    writeFileSync(plan, '# Plan\n');
    await send('POST', `/workspaces/${harbor}/docs`, { docId: 'harbor-plan', sourceUrl: plan });
    expect((await put('harbor-plan', { html: page('Taken') })).status).toBe(409);
    expect((await put('task:t-1', { html: page('Taken') })).status).toBe(400);
  });

  it('refuses HTML past the limit, and keeps nothing of it', async () => {
    const big = 'a'.repeat(MOCK_HTML_MAX_BYTES + 1);
    const over = await put('big-mock', { html: big });
    expect(over.status).toBe(413);
    expect(String(over.body.message)).toContain('MB');
    expect(handle.docStore.docExists('big-mock')).toBe(false);
  });

  it('refuses html that is not text or not for a mock, and an agent without the seat', async () => {
    expect((await put('odd-mock', { html: 7 })).status).toBe(400);
    expect((await put('odd-mock', { html: '  ' })).status).toBe(400);
    expect((await put('odd-mock', { type: 'markdown', html: page('x') })).status).toBe(400);
    const member = await put('odd-mock', { html: page('x') }, harbor, memberToken);
    expect(member.status).toBe(403);
    expect(handle.docStore.docExists('odd-mock')).toBe(false);
  });
});

describe('readDocCreateBody', () => {
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request('http://localhost/docs', { method: 'POST', body, headers });

  it('stops reading at the cap when no length is declared', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 64) controller.close();
        else controller.enqueue(chunk);
      },
    });
    expect(await readDocCreateBody(post(endless))).toBe('too-large');
    expect(sent).toBeLessThan(20);
  });

  it('reads an ordinary body, and answers null for one that is not JSON', async () => {
    expect(await readDocCreateBody(post('{"docId":"harbor-mock"}'))).toEqual({
      docId: 'harbor-mock',
    });
    expect(await readDocCreateBody(post('not json'))).toBeNull();
  });
});
