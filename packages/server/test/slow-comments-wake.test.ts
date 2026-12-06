/**
 * The slow-comment wake end to end (`slow-comments.ts`): a person comments on
 * a mock over the real thread route, an agent marks each thread done over the
 * real progress route after more than two minutes on the stall pass's
 * injected clock, and once the board's ten most recent requests run slow its
 * lead, holding its stream, receives one `workspace.slow_comments` frame
 * naming the slow threads and their times. An estimate given on the
 * progress route moves a thread's limit.
 *
 * All fixtures synthetic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { User } from '@claude-workspaces/core';
import { type ServerHandle, createServer } from '../src/server.ts';
import { RECENT_REQUESTS, SLOW_COMMENTS_EVENT, SLOW_COMMENT_MS } from '../src/slow-comments.ts';
import { type Frame, listenFrames, waitForFrames } from './doc-activity-stall-harness.ts';
import { signedInPerson } from './signed-in-person.ts';

const LEAD = { id: 'agent-harborlight', name: 'Harborlight', kind: 'agent' };

describe('slow mock comments wake the lead', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let clock = 0;
  let person: User;
  let proof: Record<string, string> = {};

  const post = (path: string, body: Record<string, unknown> & { author?: { id?: string } }) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(body.author?.id === person.id ? proof : {}),
      },
      body: JSON.stringify(body),
    });
  const jj = async <T>(res: Response): Promise<T> => {
    expect(res.ok, `${res.status} ${await res.clone().text()}`).toBe(true);
    return res.json() as Promise<T>;
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'slow-comments-'));
    clock = 1_000_000_000;
    handle = createServer({ port: 0, dataDir, stallNow: () => clock });
    base = `http://127.0.0.1:${handle.port}`;
    const alice = signedInPerson(handle, dataDir, base, { name: 'Alice' });
    person = alice.user;
    proof = alice.headers;
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function boardWithLead(): Promise<{ ws: string; frames: Frame[]; stop: () => void }> {
    const { workspace } = await jj<{ workspace: { id: string } }>(
      await post('/workspaces', { name: 'Riverbend tides', leadAgentId: LEAD.id }),
    );
    await jj(
      await post(`/workspaces/${workspace.id}/agents`, {
        agentId: LEAD.id,
        runtime: 'claude-code-local',
      }),
    );
    const res = await fetch(
      `${base}/workspaces/${workspace.id}/events:stream?agentId=${encodeURIComponent(LEAD.id)}`,
      { headers: { accept: 'text/event-stream' } },
    );
    const listener = listenFrames(res);
    return { ws: workspace.id, frames: listener.frames, stop: () => void listener.stop() };
  }

  async function doc(ws: string, docId: string, type: 'mockup' | 'markdown'): Promise<string> {
    const file = join(dataDir, type === 'mockup' ? `${docId}.html` : `${docId}.md`);
    writeFileSync(
      file,
      type === 'mockup'
        ? '<!doctype html><html><body><h1>Saltmarsh tide table</h1></body></html>'
        : '# Saltmarsh tide table\n\nHigh water at nine.\n',
    );
    const created = await jj<{ docId: string }>(
      await post(`/workspaces/${ws}/docs`, { docId, type, sourceUrl: file }),
    );
    return created.docId;
  }

  async function comment(ws: string, docId: string, author: object): Promise<string> {
    const { thread } = await jj<{ thread: { id: string } }>(
      await post(`/workspaces/${ws}/docs/${encodeURIComponent(docId)}/threads`, {
        text: 'Make the heading bold.',
        author,
        anchor: { kind: 'subject' },
      }),
    );
    return thread.id;
  }

  const mark = (ws: string, docId: string, threadId: string, body: object) =>
    post(`/workspaces/${ws}/docs/${encodeURIComponent(docId)}/threads/${threadId}/progress`, {
      author: LEAD,
      ...body,
    });
  const done = (ws: string, docId: string, threadId: string) =>
    mark(ws, docId, threadId, { state: 'done' });

  it('ten person comments on a mock done after more than 2 minutes send the lead one wake', async () => {
    const { ws, frames, stop } = await boardWithLead();
    try {
      const mock = await doc(ws, 'tides-mock', 'mockup');
      const ids: string[] = [];
      for (let i = 0; i < RECENT_REQUESTS; i++) {
        const id = await comment(ws, mock, person);
        ids.push(id);
        clock += SLOW_COMMENT_MS + 30_000;
        await jj(await done(ws, mock, id));
      }
      const got = await waitForFrames(frames, SLOW_COMMENTS_EVENT, 1);
      expect(got).toHaveLength(1);
      const data = got[0]?.data as {
        workspaceId: string;
        threads: Array<{ threadId: string; ms: number }>;
      };
      expect(data.workspaceId).toBe(ws);
      // The median is over as soon as the tenth comment arrives, while it is
      // still fresh, so the wake names the nine that ran slow.
      expect(data.threads.map((t) => t.threadId).sort()).toEqual(ids.slice(0, 9).sort());
      expect(data.threads.every((t) => t.ms === SLOW_COMMENT_MS + 30_000)).toBe(true);
      // A stall tick inside the hour sends nothing more.
      handle.nudgeStalls();
      expect(frames.filter((f) => f.event === SLOW_COMMENTS_EVENT)).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it('an estimate given over the progress route judges the thread against it', async () => {
    const { ws, frames, stop } = await boardWithLead();
    try {
      const mock = await doc(ws, 'tides-mock', 'mockup');
      // Refused: an estimate goes with 'working' only, in whole minutes.
      const probe = await comment(ws, mock, person);
      expect((await mark(ws, mock, probe, { state: 'done', estimateMinutes: 5 })).status).toBe(400);
      expect((await mark(ws, mock, probe, { state: 'working', estimateMinutes: 0 })).status).toBe(
        400,
      );
      await jj(await mark(ws, mock, probe, { state: 'working', estimateMinutes: 20 }));
      clock += 10 * 60_000;
      await jj(await done(ws, mock, probe));
      for (let i = 1; i < RECENT_REQUESTS; i++) {
        const id = await comment(ws, mock, person);
        await jj(await mark(ws, mock, id, { state: 'working', estimateMinutes: 20 }));
        clock += 10 * 60_000;
        await jj(await done(ws, mock, id));
      }
      handle.nudgeStalls();
      // Positive control on the same board: ten more without an estimate wake.
      for (let i = 0; i < RECENT_REQUESTS; i++) await comment(ws, mock, person);
      expect(frames.filter((f) => f.event === SLOW_COMMENTS_EVENT)).toHaveLength(0);
      clock += 10 * 60_000;
      handle.nudgeStalls();
      const got = await waitForFrames(frames, SLOW_COMMENTS_EVENT, 1);
      expect(got).toHaveLength(1);
      const threads = (got[0]?.data as { threads: Array<{ waiting: boolean }> }).threads;
      expect(threads).toHaveLength(RECENT_REQUESTS);
      expect(threads.every((t) => t.waiting)).toBe(true);
    } finally {
      stop();
    }
  });

  it('comments by an agent and comments on a markdown doc send no wake', async () => {
    const { ws, frames, stop } = await boardWithLead();
    try {
      const mock = await doc(ws, 'tides-mock', 'mockup');
      const md = await doc(ws, 'tides-notes', 'markdown');
      const ids: Array<[string, string]> = [];
      for (let i = 0; i < RECENT_REQUESTS; i++) ids.push([mock, await comment(ws, mock, LEAD)]);
      for (let i = 0; i < RECENT_REQUESTS; i++) ids.push([md, await comment(ws, md, person)]);
      clock += 10 * 60_000;
      for (const [d, id] of ids) await jj(await done(ws, d, id));
      handle.nudgeStalls();
      // Positive control on the same board: person mock comments left
      // waiting do wake, so the silence above is the filter's.
      for (let i = 0; i < RECENT_REQUESTS; i++) await comment(ws, mock, person);
      expect(frames.filter((f) => f.event === SLOW_COMMENTS_EVENT)).toHaveLength(0);
      clock += SLOW_COMMENT_MS + 1;
      handle.nudgeStalls();
      const got = await waitForFrames(frames, SLOW_COMMENTS_EVENT, 1);
      expect(got).toHaveLength(1);
      const threads = (got[0]?.data as { threads: Array<{ docId: string; waiting: boolean }> })
        .threads;
      expect(threads).toHaveLength(RECENT_REQUESTS);
      expect(threads.every((t) => t.docId === mock && t.waiting)).toBe(true);
    } finally {
      stop();
    }
  });
});
