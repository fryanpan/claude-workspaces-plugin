/**
 * A `suggestion.accepted` / `suggestion.rejected` broadcast names WHO decided,
 * apart from who proposed.
 *
 * Measured in the field on 15 Dec: a rejection's only name was the
 * suggestion's author, so a reader saw the suggester as the one who rejected
 * their own proposal. The frame now carries `actor`, read through the same
 * `authorFor` rungs a thread resolve uses: a signed-in person's session, an
 * agent's claimed body.
 *
 * Everything goes through the HTTP routes the browser and MCP post to, and the
 * frames are read off the doc's real SSE stream — the channel a watching agent
 * consumes.
 *
 * All fixtures synthetic; port 0; no production server is touched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { User } from '@claude-workspaces/core';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type SignedInPerson, signedInPerson } from './signed-in-person.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const suggester: User = {
  id: 'agent-harborlight',
  name: 'Harborlight',
  kind: 'known',
  color: '#7c5cff',
};
const decider: User = { id: 'agent-riverbend', name: 'Riverbend', kind: 'known', color: '#888' };

type Frame = Record<string, unknown>;

/** Read an SSE stream, collecting parsed `data:` payloads. */
function listenData(res: Response): { frames: Frame[]; stop: () => void } {
  const frames: Frame[] = [];
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let stopped = false;
  void (async () => {
    try {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) return;
        for (const line of decoder.decode(value).split('\n')) {
          if (!line.startsWith('data: ')) continue;
          try {
            frames.push(JSON.parse(line.slice('data: '.length)) as Frame);
          } catch {}
        }
      }
    } catch {}
  })();
  return {
    frames,
    stop: () => {
      stopped = true;
      void reader.cancel().catch(() => {});
    },
  };
}

describe('suggestion verdict actor', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let WS = '';
  let alice: SignedInPerson;

  const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'suggestion-actor-'));
    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
    alice = signedInPerson(handle, dataDir, base, { name: 'Alice' });
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** A doc holding `count` pending proposals by `suggester`, and a stream on it. */
  async function seed(docId: string, count = 1) {
    const words = ['alpha', 'beta', 'gamma'].slice(0, count);
    const file = join(dataDir, `${docId}.md`);
    writeFileSync(file, `${words.join(' ')}.\n`);
    const made = await post(`/workspaces/${WS}/docs`, { docId, type: 'markdown', sourceUrl: file });
    expect(made.status).toBe(200);
    const sids: string[] = [];
    for (const w of words) {
      const res = await post(`/workspaces/${WS}/docs/${docId}/find_and_replace`, {
        find: w,
        replace: `${w}-new`,
        suggest: true,
        author: suggester,
      });
      expect(res.status).toBe(200);
      sids.push(((await res.json()) as { suggestionId: string }).suggestionId);
    }
    const stream = await fetch(`${base}/workspaces/${WS}/docs/${docId}/events:stream`);
    const on = listenData(stream);
    return { sids, on };
  }

  const verdicts = (frames: Frame[], event: string) => frames.filter((f) => f.event === event);

  it('a signed-in person who rejects from the page is the actor, not the suggester', async () => {
    const { sids, on } = await seed('sug-person');
    // The page posts no body: the session cookie is the whole proof.
    const res = await post(
      `/workspaces/${WS}/docs/sug-person/suggestions/${sids[0]}/reject`,
      undefined,
      alice.headers,
    );
    expect(res.status).toBe(200);
    const [frame] = await waitFor(
      () => {
        const got = verdicts(on.frames, 'suggestion.rejected');
        return got.length > 0 ? got : null;
      },
      { describe: 'suggestion.rejected frame' },
    );
    on.stop();
    const actor = frame?.actor as User | undefined;
    expect(actor?.id).toBe(alice.user.id);
    expect(actor?.name).toBe('Alice');
    // The proposer is still on the frame, as the proposer.
    expect((frame?.suggestion as { author?: User }).author?.id).toBe(suggester.id);
  });

  it('an agent that accepts or rejects is the actor', async () => {
    for (const action of ['accept', 'reject'] as const) {
      const docId = `sug-agent-${action}`;
      const { sids, on } = await seed(docId);
      // The body MCP's accept_suggestion / reject_suggestion send.
      const res = await post(`/workspaces/${WS}/docs/${docId}/suggestions/${sids[0]}/${action}`, {
        author: decider,
      });
      expect(res.status).toBe(200);
      const event = action === 'accept' ? 'suggestion.accepted' : 'suggestion.rejected';
      const [frame] = await waitFor(
        () => {
          const got = verdicts(on.frames, event);
          return got.length > 0 ? got : null;
        },
        { describe: event },
      );
      on.stop();
      expect((frame?.actor as User | undefined)?.id).toBe(decider.id);
      expect((frame?.actor as User | undefined)?.name).toBe(decider.name);
    }
  });

  it('resolve_all stamps the decider on every verdict it fires', async () => {
    const { on } = await seed('sug-all', 2);
    const res = await post(`/workspaces/${WS}/docs/sug-all/suggestions/resolve_all`, {
      action: 'reject',
      author: decider,
    });
    expect(res.status).toBe(200);
    const frames = await waitFor(
      () => {
        const got = verdicts(on.frames, 'suggestion.rejected');
        return got.length >= 2 ? got : null;
      },
      { describe: 'two suggestion.rejected frames' },
    );
    on.stop();
    expect(frames.map((f) => (f.actor as User | undefined)?.id)).toEqual([decider.id, decider.id]);
  });

  // A proven session outranks a name in the body: Alice cannot sign as Bob.
  it('a signed-in person who claims another name in the body is still the actor', async () => {
    const { sids, on } = await seed('sug-claim');
    const bob: User = { id: 'known-bob', name: 'Bob', kind: 'known', color: '#2e7dd7' };
    const res = await post(
      `/workspaces/${WS}/docs/sug-claim/suggestions/${sids[0]}/reject`,
      { author: bob },
      alice.headers,
    );
    expect(res.status).toBe(200);
    const [frame] = await waitFor(
      () => {
        const got = verdicts(on.frames, 'suggestion.rejected');
        return got.length > 0 ? got : null;
      },
      { describe: 'suggestion.rejected frame' },
    );
    on.stop();
    expect((frame?.actor as User | undefined)?.id).toBe(alice.user.id);
  });

  // An unnamed session still decides; its frame just names nobody.
  it('a verdict from the shared unnamed agent carries no actor', async () => {
    const { sids, on } = await seed('sug-unnamed');
    const res = await post(`/workspaces/${WS}/docs/sug-unnamed/suggestions/${sids[0]}/accept`, {
      author: { id: 'agent', name: 'agent', kind: 'known', color: '#888' },
    });
    expect(res.status).toBe(200);
    const [frame] = await waitFor(
      () => {
        const got = verdicts(on.frames, 'suggestion.accepted');
        return got.length > 0 ? got : null;
      },
      { describe: 'suggestion.accepted frame' },
    );
    on.stop();
    expect(frame?.actor).toBeUndefined();
  });

  // The proposal's own frame still names the proposer and no decider.
  it('suggestion.created carries no actor', async () => {
    const file = join(dataDir, 'sug-created.md');
    writeFileSync(file, 'delta.\n');
    await post(`/workspaces/${WS}/docs`, {
      docId: 'sug-created',
      type: 'markdown',
      sourceUrl: file,
    });
    const on = listenData(await fetch(`${base}/workspaces/${WS}/docs/sug-created/events:stream`));
    await post(`/workspaces/${WS}/docs/sug-created/find_and_replace`, {
      find: 'delta',
      replace: 'epsilon',
      suggest: true,
      author: suggester,
    });
    const [frame] = await waitFor(
      () => {
        const got = verdicts(on.frames, 'suggestion.created');
        return got.length > 0 ? got : null;
      },
      { describe: 'suggestion.created frame' },
    );
    on.stop();
    expect(frame?.actor).toBeUndefined();
    expect((frame?.suggestion as { author?: User }).author?.id).toBe(suggester.id);
  });
});
