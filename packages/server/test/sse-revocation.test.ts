/**
 * Revocation and expiry have to reach the SSE stream too.
 *
 * `/y/*` sockets are hung up on revoke and swept on expiry. `/events/<docId>`
 * is the same shape of problem — authorized once, then long-lived — and it was
 * left open: a visitor who already had the review page up kept receiving every
 * new comment after their access was pulled.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type AccessHarness, accessHarness, mintAccessShare } from './access-share.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

/** Read an SSE stream until `stop()`, collecting the event names seen. */
function listen(res: Response): {
  events: string[];
  ended: Promise<void>;
  stop: () => void;
} {
  const events: string[] = [];
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let stopped = false;
  const ended = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || stopped) return;
        for (const line of decoder.decode(value).split('\n')) {
          if (line.startsWith('event: ')) events.push(line.slice('event: '.length).trim());
        }
      }
    } catch {
      // Stream torn down — that IS the expected end for the revoked case.
    }
  })();
  return {
    events,
    ended,
    stop: () => {
      stopped = true;
      void reader.cancel().catch(() => {});
    },
  };
}

/** Wait for the server to end a stream; a stream left open fails by name. */
const hungUp = async (ended: Promise<void>): Promise<void> => {
  let over = false;
  void ended.then(() => {
    over = true;
  });
  await waitFor(() => over, { describe: 'the server to end the stream' });
};

/** The board this file's docs, tasks and reviews are filed under. */
let WS = '';

describe('a revoked share loses its event stream', () => {
  let handle: ServerHandle | null = null;
  let access: AccessHarness;
  let visitorHeaders: Record<string, string>;
  let dataDir = '';

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  async function setup() {
    dataDir = mkdtempSync(join(tmpdir(), 'sse-revoke-'));
    const docPath = join(dataDir, 'notes.md');
    writeFileSync(docPath, '# Notes\n\nBody text here.\n');
    access = await accessHarness();
    handle = createServer({
      port: 0,
      dataDir,
      ...access.serverOptions,
    });
    const port = handle.port;
    const base = `http://127.0.0.1:${port}`;
    WS = await seedBoard(base);
    const local = (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, {
        ...init,
        headers: {
          host: `localhost:${port}`,
          'content-type': 'application/json',
          ...((init.headers as Record<string, string>) ?? {}),
        },
      });

    // A BOARD is the unit of sharing: the doc is filed on the grouping
    // `ws-shared`, that grouping is filed on a board, and the link covers the
    // board. `shared` is the grouping's only member, so the stream under test
    // — /events/shared — is still exactly the one this share authorized, which
    // is what revocation has to reach.
    await local(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({
        docId: 'shared',
        type: 'markdown',
        sourceUrl: docPath,
        workspaceId: 'ws-shared',
      }),
    });
    const board = await local('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name: 'Revocation board' }),
    });
    expect(board.status).toBe(200);
    const boardId = ((await board.json()) as { workspace: { id: string } }).workspace.id;
    WS = boardId;
    const filed = await local(`/workspaces/${encodeURIComponent(boardId)}/docs:attach`, {
      method: 'POST',
      body: JSON.stringify({ docId: 'ws-shared' }),
    });
    expect(filed.status).toBe(200);
    const minted = await mintAccessShare(
      base,
      { ...access, shareLinks: handle.shareLinks },
      boardId,
    );
    visitorHeaders = minted.headers;

    /** Post a comment as the owner — every live stream should see it. */
    const comment = (text: string) =>
      local(`/workspaces/${WS}/docs/shared/threads/by_find`, {
        method: 'POST',
        body: JSON.stringify({
          find: 'Body text here',
          text,
          author: { id: 'bryan', name: 'Bryan', kind: 'person' },
        }),
      });

    const openStream = () =>
      fetch(`${base}/workspaces/${WS}/docs/shared/events:stream`, {
        headers: { ...visitorHeaders },
      });

    return { base, local, comment, openStream, shareId: minted.shareId };
  }

  it('stops delivering events after the share is revoked', async () => {
    const { local, comment, openStream, shareId } = await setup();
    const stream = listen(await openStream());

    // POSITIVE CONTROL: the stream is genuinely wired before revocation.
    await comment('first');
    await waitFor(() => stream.events.length > 0, { describe: 'the first comment' });

    const del = await local(`/api/share/${shareId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    // The server hangs up: this only resolves when the stream itself ends, and
    // an ended stream can carry nothing more.
    await hungUp(stream.ended);
    const before = stream.events.length;

    await comment('second');
    expect(stream.events.length).toBe(before);
  });

  it('stops delivering events once the share has expired', async () => {
    const { comment, openStream, shareId } = await setup();
    const stream = listen(await openStream());
    await comment('first');
    await waitFor(() => stream.events.length > 0, { describe: 'the first comment' });

    const share = handle?.shares?.list().find((s) => s.shareId === shareId);
    if (share) share.expiresAt = Date.now() - 1;
    handle?.sweepDeadShares(); // the real sweep, not a re-implementation
    await hungUp(stream.ended);
    const before = stream.events.length;

    await comment('second');
    expect(stream.events.length).toBe(before);
  });

  it("leaves the owner's own stream alone", async () => {
    const { base, local, comment, openStream, shareId } = await setup();
    const ownerStream = listen(
      await fetch(`${base}/workspaces/${WS}/docs/shared/events:stream`, {
        headers: { host: `localhost:${handle?.port}` },
      }),
    );
    const visitor = listen(await openStream());
    await comment('first');
    await waitFor(() => ownerStream.events.length > 0, { describe: 'the first comment' });

    await local(`/api/share/${shareId}`, { method: 'DELETE' });
    // The visitor's stream ending says the hang-up has run.
    await hungUp(visitor.ended);
    const before = ownerStream.events.length;
    await comment('second');
    await waitFor(() => ownerStream.events.length > before, { describe: 'the second comment' });
    ownerStream.stop();
    await ownerStream.ended;
  });
});
