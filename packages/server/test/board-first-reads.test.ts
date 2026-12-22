/**
 * The board page asks for its first three answers from its own HTML, and the
 * board doc's bytes it asks for go to exactly the readers the board's socket
 * would have sent them to.
 *
 * The script is run against a stand-in window; the snapshot is read from a
 * real server by the owner, by a share visitor of each of two boards, by a
 * page on another origin and by an agent's board token.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import {
  EARLY_READS_GLOBAL,
  boardFirstReads,
  boardSnapshotResponse,
} from '../src/board-first-reads.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import {
  ACCESS_BASE_HOSTNAME,
  type AccessHarness,
  accessHarness,
  mintAccessShare,
} from './access-share.ts';
import { waitFor } from './wait-for.ts';

interface Reads {
  session: Promise<unknown>;
  record: Promise<unknown>;
  doc: Promise<ArrayBuffer | null>;
  got: number;
  stop: () => void;
}

/** The script's effect on a window whose `fetch` is `answer`. */
function runScript(
  html: string,
  answer: (path: string, init: RequestInit) => Promise<Response>,
): { asked: string[]; reads: Reads } {
  const asked: string[] = [];
  const window: Record<string, unknown> = {
    AbortController,
    fetch: (path: string, init: RequestInit) => {
      asked.push(path);
      return answer(path, init);
    },
  };
  const js = html.replace(/^<script>/, '').replace(/<\/script>$/, '');
  new Function('window', 'fetch', js)(window, window.fetch);
  return { asked, reads: window[EARLY_READS_GLOBAL] as Reads };
}

describe("the shell's script", () => {
  it('asks for the session, the record and the doc at once, and keeps each answer', async () => {
    const { asked, reads } = runScript(boardFirstReads('w harbor'), async (path) =>
      path.includes('/y?') ? new Response(new Uint8Array([1, 2])) : Response.json({ path }),
    );
    expect(asked).toEqual([
      '/api/auth/session',
      '/workspaces/w%20harbor?format=json',
      '/workspaces/w%20harbor/y?snapshot=1',
    ]);
    expect(await reads.record).toEqual({ path: '/workspaces/w%20harbor?format=json' });
    expect(new Uint8Array((await reads.doc) ?? new ArrayBuffer(0))).toEqual(new Uint8Array([1, 2]));
  });

  it("counts the doc's bytes as they arrive, and puts the pieces together in order", async () => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    const { reads } = runScript(boardFirstReads('w-harbor'), async (path) =>
      path.includes('/y?')
        ? new Response(
            new ReadableStream<Uint8Array>({
              start: (c) => {
                body = c;
              },
            }),
          )
        : Response.json({}),
    );
    expect(reads.got).toBe(0);
    body?.enqueue(new Uint8Array([1, 2, 3]));
    await waitFor(() => reads.got === 3);
    body?.enqueue(new Uint8Array([4]));
    body?.close();
    expect(new Uint8Array((await reads.doc) ?? new ArrayBuffer(0))).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    );
    expect(reads.got).toBe(4);
  });

  it('settles a refused read and a dropped one to null', async () => {
    const { reads } = runScript(boardFirstReads('w-harbor'), async (path) => {
      if (path.startsWith('/api')) throw new Error('offline');
      return Response.json({ error: 'no' }, { status: 403 });
    });
    expect(await Promise.all([reads.session, reads.record, reads.doc])).toEqual([null, null, null]);
  });

  it('stops the doc and nothing else', async () => {
    const { reads } = runScript(
      boardFirstReads('w-harbor'),
      (path, init) =>
        new Promise((resolve, reject) => {
          if (!path.includes('/y?')) resolve(Response.json({ ok: true }));
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    reads.stop();
    expect(await reads.doc).toBeNull();
    expect(await reads.record).toEqual({ ok: true });
  });

  it('carries no quote or tag out of a board id', () => {
    const html = boardFirstReads('w"</script><img src=x>');
    expect(html.match(/<\/script/g)).toHaveLength(1);
    expect(html).not.toContain('<img');
  });
});

describe('the board doc over HTTP', () => {
  let handle: ServerHandle;
  let access: AccessHarness;
  let dataDir: string;
  let base: string;
  let harborlight: string;
  let riverbend: string;
  let visitor: Record<string, string>;

  const own = () => ({ host: `localhost:${handle.port}` });
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { ...own(), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(200);
    return (await r.json()) as Record<string, unknown>;
  };
  const board = async (name: string) =>
    ((await post('/workspaces', { name })) as { workspace: { id: string } }).workspace.id;
  const snapshot = (ws: string, headers: Record<string, string>, query = '?snapshot=1') =>
    fetch(`${base}/workspaces/${ws}/y${query}`, { headers, redirect: 'manual' });
  const titles = async (res: Response): Promise<string[]> => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(await res.arrayBuffer()));
    return [...doc.getMap('tasks').values()].map((t) => String((t as { title: string }).title));
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'board-first-reads-'));
    access = await accessHarness();
    handle = createServer({ port: 0, dataDir, ...access.serverOptions });
    base = `http://127.0.0.1:${handle.port}`;
    harborlight = await board('harborlight');
    riverbend = await board('riverbend');
    const author = { id: 'known-alice', name: 'Alice', kind: 'known' };
    await post(`/workspaces/${harborlight}/tasks`, { author, title: 'Check the tide gauge' });
    await post(`/workspaces/${riverbend}/tasks`, { author, title: 'Paint the ferry' });
    visitor = {
      host: ACCESS_BASE_HOSTNAME,
      ...(
        await mintAccessShare(base, { ...access, shareLinks: handle.shareLinks }, harborlight, {
          label: 'harborlight share',
        })
      ).headers,
    };
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("answers the board's tasks to the owner and to a visitor of that board, for no cache to keep", async () => {
    for (const headers of [own(), visitor]) {
      const res = await snapshot(harborlight, headers);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(await titles(res)).toEqual(['Check the tide gauge']);
    }
  });

  it('refuses a visitor another board, as its socket does', async () => {
    const refused = await snapshot(riverbend, visitor);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    const bytes = new Uint8Array(await refused.arrayBuffer());
    expect(new TextDecoder().decode(bytes)).not.toContain('Paint the ferry');
    // The control: the same address answers its owner.
    expect(await titles(await snapshot(riverbend, own()))).toEqual(['Paint the ferry']);
  });

  it('refuses a page on another origin, and a board there is not', async () => {
    const other = await snapshot(harborlight, { ...own(), origin: 'https://evil.example.com' });
    expect(other.status).toBe(403);
    expect((await snapshot('w-none', own())).status).toBe(404);
  });

  it('is no answer to a request that is neither a socket nor for a snapshot', async () => {
    expect((await snapshot(harborlight, own(), '')).status).toBe(426);
  });
});

describe('boardSnapshotResponse', () => {
  it('holds the whole doc, what was deleted from it included', async () => {
    const doc = new Y.Doc();
    doc.getMap('tasks').set('t-1', 'kept');
    doc.getMap('tasks').set('t-2', 'gone');
    doc.getMap('tasks').delete('t-2');
    const copy = new Y.Doc();
    Y.applyUpdate(copy, new Uint8Array(await boardSnapshotResponse(doc).arrayBuffer()));
    expect(copy.getMap('tasks').toJSON()).toEqual({ 't-1': 'kept' });
  });
});
