/**
 * `createServer` must not build a summarizer of its own.
 *
 * It used to: `opts.summarizer ?? new ThreadSummarizer()`, which resolves the
 * real key and the real global `fetch`. Every server test that creates a
 * thread therefore fired a live, billed api.anthropic.com call three seconds
 * later carrying its fixture comment text — 21 of them across one
 * `bun run test:server`, with the suite green throughout, because the
 * scheduled path is fire-and-forget and nothing awaits it.
 *
 * This file is the regression test for that, and it is the one place in the
 * suite that patches `globalThis.fetch`: the whole point is to observe what a
 * DEFAULT-constructed summarizer would reach for. The patch intercepts
 * api.anthropic.com and answers it locally — no request leaves the machine
 * here either, even when the assertion is that one was attempted.
 */

import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElementAnchor, User } from '@claude-workspaces/core';
import { EVAL_KEY_ENV } from '../src/claude-key-source.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { ThreadSummarizer } from '../src/summarize.ts';
import { pastSummary, waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const bryan: User = { id: 'known-bryan', name: 'Bryan', kind: 'known', color: '#2e7dd7' };
const SNIPPET = 'the retry loop swallows the error';
const anchor: ElementAnchor = {
  kind: 'element',
  fingerprint: {
    tag: 'CODE',
    stableAttrs: {},
    classes: [],
    text: SNIPPET,
    path: 'CODE[0] > BODY[0]',
    dataAttrs: {},
  },
  snippet: { text: SNIPPET },
};

/** Every api.anthropic.com request attempted through the global fetch. */
let outbound: string[] = [];
const realFetch = globalThis.fetch;

/** The board this file's docs, tasks and reviews are filed under. */
let WS = '';

describe('createServer builds no summarizer of its own', () => {
  let dataDir: string;
  const priorKey = process.env[EVAL_KEY_ENV];
  const priorFlag = process.env.CW_SUMMARIES;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'summary-no-default-'));
    // A key that resolves on ANY machine, so this test is not quietly vacuous
    // on a box (or a CI runner) that happens to have no Keychain entry — which
    // is exactly the state that hid the original bug from CI. It is the EVAL
    // item's override: a test run is not the prod service, so that is the
    // only item it reads (`claude-key-source.ts`).
    process.env[EVAL_KEY_ENV] = 'test-key-never-sent-anywhere';
    process.env.CW_SUMMARIES = '1';
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(typeof input === 'string' ? input : ((input as Request)?.url ?? input));
      if (url.includes('api.anthropic.com')) {
        outbound.push(String(init?.body ?? ''));
        return new Response(
          JSON.stringify({ content: [{ text: '{"topic":"t","discussion":"d"}' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return realFetch(input as never, init);
    }) as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    rmSync(dataDir, { recursive: true, force: true });
    if (priorKey === undefined) Reflect.deleteProperty(process.env, EVAL_KEY_ENV);
    else process.env[EVAL_KEY_ENV] = priorKey;
    if (priorFlag === undefined) Reflect.deleteProperty(process.env, 'CW_SUMMARIES');
    else process.env.CW_SUMMARIES = priorFlag;
  });

  /** Create a doc + one thread on a running server. */
  async function seed(handle: ServerHandle, docId: string): Promise<void> {
    const base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
    const file = join(dataDir, `${docId}.md`);
    writeFileSync(file, `# Doc\n\n${SNIPPET}\n`);
    await realFetch(`${base}/workspaces/${WS}/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docId, type: 'markdown', sourceUrl: file }),
    });
    const r = await realFetch(`${base}/workspaces/${WS}/docs/${docId}/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: bryan, text: 'a fixture comment body', anchor }),
    });
    expect(r.status).toBe(200);
  }

  it('POSITIVE CONTROL: an injected summarizer with no fetchImpl does reach the global fetch', async () => {
    outbound = [];
    // No `fetchImpl` and no `apiKey` — resolved exactly the way the old
    // default did. If this records nothing, the interception below proves
    // nothing either.
    const summarizer = new ThreadSummarizer({ debounceMs: 5 });
    expect(summarizer.enabled).toBe(true);
    // The spy the case below relies on: a thread on a server that HAS a
    // summarizer goes through `schedule`.
    const asked = spyOn(ThreadSummarizer.prototype, 'schedule');
    const handle = createServer({ port: 0, dataDir, summarizer });
    await seed(handle, 'ctl-doc');
    expect(asked).toHaveBeenCalled();
    asked.mockRestore();
    await waitFor(() => outbound.length > 0, { describe: 'the summary request' });
    expect(outbound).toHaveLength(1);
    expect(outbound[0]).toContain('a fixture comment body');
    summarizer.dispose();
    await handle.stop();
  });

  it('makes no outbound call when no summarizer is supplied', async () => {
    outbound = [];
    const asked = spyOn(ThreadSummarizer.prototype, 'schedule');
    const handle = createServer({ port: 0, dataDir });
    await seed(handle, 'nodefault-doc');
    // No summarizer of any delay was asked, so nothing is merely pending.
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
    // timed: past the summary delay a deployment builds its summarizer with.
    await new Promise((r) => setTimeout(r, pastSummary()));
    expect(outbound).toHaveLength(0);
    await handle.stop();
  });
});
