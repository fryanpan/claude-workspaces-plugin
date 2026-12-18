/**
 * A lead on another machine registers and closes its builders.
 *
 * Harborlight and Riverbend are two boards on one server. The lead holds a
 * board token for Harborlight alone, and its builders work on its own
 * machine, so the server must read no folder for them: not the one the
 * request names, and not by looking whether it exists. The watcher is a
 * recorder, so a folder the server tried to watch is listed in `watched`.
 *
 * A builder nothing is seen of must not hide its task either. The last case
 * registers one, says nothing more, and expects the task to be named.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DispatchRecord } from '../src/dispatch-registry.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { BUILDER_SILENT_BUCKET } from '../src/stall-gate.ts';
import { STALL_EVENT } from '../src/stall-nudge.ts';
import { listenFrames, settle, waitForFrames } from './doc-activity-stall-harness.ts';

const LEAD = { id: 'agent-harborlight-lead', name: 'Harborlight Lead', kind: 'agent' };
const PERSON = { id: 'known-reviewer', name: 'Alice', kind: 'person' };
const QUIET_MS = 150;

interface Answer {
  status: number;
  text: string;
  body: Record<string, unknown>;
}

describe('a lead on another machine and its builders', () => {
  let handle: ServerHandle;
  let dataDir = '';
  let folder = '';
  let base = '';
  let harbor = '';
  let river = '';
  let token = '';
  let watched: string[] = [];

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
  const asLead = (method: string, path: string, body?: unknown) => send(method, path, body, token);
  async function here(method: string, path: string, body?: unknown): Promise<Answer> {
    const res = await send(method, path, body);
    expect(res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300);
    return res;
  }

  async function heldTask(board: string, title: string): Promise<string> {
    const made = await here('POST', `/workspaces/${board}/tasks`, {
      title,
      body: `Agent can ${title.toLowerCase()} so that the chart is right.`,
      assignee: LEAD.name,
      assigneeKind: 'agent',
      author: LEAD,
    });
    const { id } = made.body.task as { id: string };
    const at = `/workspaces/${board}/tasks/${id}/transition`;
    await here('POST', at, { to: 'todo', author: PERSON, workspaceId: board });
    await here('POST', at, { to: 'in-progress', author: LEAD, workspaceId: board });
    return id;
  }

  /** What the server holds, read from its own machine. */
  const open = async () =>
    (await here('GET', `/workspaces/${harbor}/dispatches`)).body.dispatches as DispatchRecord[];

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-lead-dispatch-'));
    folder = mkdtempSync(join(tmpdir(), 'cw-lead-dispatch-tree-'));
    watched = [];
    handle = createServer({
      port: 0,
      dataDir,
      stallNudgeQuietMs: QUIET_MS,
      dispatchWatchFactory: (path) => {
        watched.push(path);
        return { close: () => {} };
      },
    });
    base = `http://127.0.0.1:${handle.port}`;
    const board = async (name: string) =>
      (
        (await here('POST', '/workspaces', { name, leadAgentId: LEAD.id })).body.workspace as {
          id: string;
        }
      ).id;
    harbor = await board('Harborlight');
    river = await board('Riverbend');
    token = (
      await here('POST', '/api/board-tokens', { agentId: LEAD.id, boardId: harbor, label: 't' })
    ).body.token as string;
  });

  afterEach(async () => {
    await handle.stop();
    for (const d of [dataDir, folder]) rmSync(d, { recursive: true, force: true });
  });

  it('registers a builder with no path, and closes it', async () => {
    const taskId = await heldTask(harbor, 'Read the tide chart');
    const at = `/workspaces/${harbor}/dispatches`;
    const made = await asLead('POST', at, { taskId, agentName: 'Bob' });
    expect(made.status, made.text).toBe(200);
    expect(made.body.worktreePathIgnored).toBeUndefined();

    const [held] = await open();
    expect(held).toMatchObject({ taskId, agentName: 'Bob' });
    expect(held?.worktreePath).toBeUndefined();
    expect(held?.baseCommit).toBeUndefined();

    const closed = await asLead('DELETE', `${at}/${taskId}`);
    expect(closed.status, closed.text).toBe(200);
    expect(closed.body.closed).toBe(true);
    expect(await open()).toEqual([]);
    expect(watched).toEqual([]);
  });

  it('reads no folder the lead names, and answers the same whether or not it exists', async () => {
    const taskId = await heldTask(harbor, 'Read the tide chart');
    const at = `/workspaces/${harbor}/dispatches`;
    const answers: unknown[] = [];
    for (const worktreePath of [folder, join(folder, 'none'), 'not/absolute', '/etc']) {
      const made = await asLead('POST', at, { taskId, worktreePath });
      expect(made.status, made.text).toBe(200);
      expect(made.text).not.toContain(worktreePath);
      answers.push({
        ...made.body,
        dispatch: { ...(made.body.dispatch as object), registeredAt: 0 },
      });
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toMatchObject({ worktreePathIgnored: true });
    expect((await open()).map((d) => d.worktreePath)).toEqual([undefined]);
    expect(watched).toEqual([]);

    // The control: the same folder from this machine is read and watched.
    await here('POST', at, { taskId, worktreePath: folder });
    expect(watched).toEqual([folder]);
    const bare = await send('POST', at, { taskId });
    expect(bare.status).toBe(400);
    expect(bare.body.error).toBe('path-not-absolute');
  });

  it('touches no other board’s builder, and reads no list', async () => {
    const other = await heldTask(river, 'Read the coast table');
    await here('POST', `/workspaces/${river}/dispatches`, { taskId: other, worktreePath: folder });
    const before = JSON.stringify(await open());
    for (const board of [harbor, river]) {
      const at = `/workspaces/${board}/dispatches`;
      const made = await asLead('POST', at, { taskId: other });
      expect([403, 404], made.text).toContain(made.status);
      const closed = await asLead('DELETE', `${at}/${other}`);
      expect([403, 404], closed.text).toContain(closed.status);
      const listed = await asLead('GET', at);
      expect(listed.status).toBe(403);
      expect(listed.text).not.toContain(folder);
    }
    const unknown = await asLead('POST', `/workspaces/${harbor}/dispatches`, { taskId: 't-none' });
    expect(unknown.status).toBe(404);
    expect(JSON.stringify(await open())).toBe(before);
  });

  it('counts such a builder against the board’s cap', async () => {
    const first = await heldTask(harbor, 'Read the tide chart');
    const second = await heldTask(harbor, 'Read the coast table');
    await here('PUT', `/workspaces/${harbor}/parallelism-cap`, { cap: 1 });
    const at = `/workspaces/${harbor}/dispatches`;
    expect((await asLead('POST', at, { taskId: first })).status).toBe(200);
    // Its own slot again is not a second one.
    expect((await asLead('POST', at, { taskId: first })).status).toBe(200);
    const over = await asLead('POST', at, { taskId: second });
    expect(over.status, over.text).toBe(409);
    expect(over.text).toContain(first);
    await asLead('DELETE', `${at}/${first}`);
    expect((await asLead('POST', at, { taskId: second })).status).toBe(200);
    const raised = await asLead('PUT', `/workspaces/${harbor}/parallelism-cap`, { cap: 9 });
    expect(raised.status).toBe(403);
  });

  it('names the task once its builder has been silent past the builder’s window', async () => {
    await here('POST', `/workspaces/${harbor}/agents`, {
      agentId: LEAD.id,
      runtime: 'claude-code-local',
    });
    const stream = listenFrames(
      await fetch(
        `${base}/workspaces/${harbor}/events:stream?agentId=${encodeURIComponent(LEAD.id)}`,
        { headers: { accept: 'text/event-stream' } },
      ),
    );
    const taskId = await heldTask(harbor, 'Read the tide chart');
    const made = await asLead('POST', `/workspaces/${harbor}/dispatches`, { taskId });
    expect(made.status, made.text).toBe(200);
    await settle(2 * QUIET_MS + 150);
    handle.nudgeStalls();
    const got = await waitForFrames(stream.frames, STALL_EVENT, 1);
    const rows = (got[0]?.data?.rows ?? []) as Array<{ id: string; bucket: string }>;
    expect(rows.find((r) => r.id === taskId)?.bucket).toBe(BUILDER_SILENT_BUCKET);
    // Still open: silence names the builder, it does not close it.
    expect((await open()).map((d) => d.taskId)).toEqual([taskId]);
    await stream.stop();
  });
});
