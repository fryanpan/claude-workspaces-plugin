/**
 * What a lead by the seat may not do on the routes opened to it: act as
 * another agent, change another board, or read this machine's folders.
 *
 * Harborlight and Riverbend are two boards on one server. Their lead is an
 * agent on another machine, holding a board token for Harborlight alone.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { threadReviewItemId } from '@claude-workspaces/core';
import { type ServerHandle, createServer } from '../src/server.ts';

const LEAD = 'agent-harborlight-lead';
const BUILDER = 'agent-saltmarsh-builder';
const OPERATOR = { id: 'known-reviewer', name: 'Alice', kind: 'known', color: '#2e7dd7' };
const json = { 'content-type': 'application/json' };

let handle: ServerHandle;
let dataDir = '';
let workDir = '';
let base = '';
let harbor = '';
let river = '';
let token = '';

interface Answer {
  status: number;
  text: string;
  body: Record<string, unknown>;
}

async function send(method: string, path: string, body?: unknown, bearer = ''): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...json, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {}
  return { status: res.status, text, body: parsed };
}
/** A request as the lead, with its board token. */
const asLead = (method: string, path: string, body?: unknown) => send(method, path, body, token);
/** A request from this machine, as the operator. */
async function here(method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await send(method, path, body);
  expect(res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300);
  return res;
}

async function makeDoc(ws: string, alias: string): Promise<string> {
  const file = join(workDir, `${alias}.md`);
  writeFileSync(file, `# ${alias}\n\nThe plan for the tide chart.\n`);
  const made = await here('POST', `/workspaces/${ws}/docs`, {
    docId: alias,
    sourceUrl: file,
    title: alias,
  });
  return made.body.docId as string;
}

const docsOn = (ws: string) => handle.tasks.getWorkspace(ws)?.docIds ?? [];
const beatOf = (agentId: string) =>
  handle.tasks.listAttachments(harbor).find((a) => a.agentId === agentId)?.lastHeartbeat;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cw-seat-routes-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'cw-seat-routes-work-')));
  handle = createServer({ port: 0, dataDir });
  base = `http://127.0.0.1:${handle.port}`;
  const board = async (name: string) =>
    (
      (await here('POST', '/workspaces', { name, leadAgentId: LEAD })).body.workspace as {
        id: string;
      }
    ).id;
  harbor = await board('Harborlight');
  river = await board('Riverbend');
  token = (await here('POST', '/api/board-tokens', { agentId: LEAD, boardId: harbor, label: 't' }))
    .body.token as string;
  for (const agentId of [LEAD, BUILDER]) {
    await here('POST', `/workspaces/${harbor}/agents`, {
      agentId,
      agentName: agentId,
      runtime: 'claude-code-local',
    });
  }
});

afterAll(async () => {
  await handle.stop();
  for (const d of [dataDir, workDir]) rmSync(d, { recursive: true, force: true });
});

describe('the lead acts as its own agent and no other', () => {
  it('beats for itself, and is refused for another agent', async () => {
    const own = await asLead('POST', `/workspaces/${harbor}/agents/${LEAD}/heartbeat`, {});
    expect(own.status, own.text).toBe(200);
    const before = beatOf(BUILDER);
    const other = await asLead('POST', `/workspaces/${harbor}/agents/${BUILDER}/heartbeat`, {});
    expect(other.status).toBe(403);
    expect(beatOf(BUILDER)).toBe(before);
    const elsewhere = await asLead('POST', `/workspaces/${river}/agents/${LEAD}/heartbeat`, {});
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.body.error).toBe('out_of_board_token_scope');
  });

  it('points as itself, and is refused as another agent', async () => {
    const place = { path: 'tasks' };
    const own = await asLead('POST', `/workspaces/${harbor}/point`, { agentId: LEAD, ...place });
    expect(own.status, own.text).toBe(200);
    const other = await asLead('POST', `/workspaces/${harbor}/point`, {
      agentId: BUILDER,
      ...place,
    });
    expect(other.status).toBe(403);
  });

  it('takes nobody else off the board, and leaves without giving up the seat', async () => {
    const other = await asLead('DELETE', `/workspaces/${harbor}/agents/${BUILDER}`);
    expect(other.status).toBe(403);
    expect(beatOf(BUILDER)).toBeDefined();
    const own = await asLead('DELETE', `/workspaces/${harbor}/agents/${LEAD}`);
    expect(own.status, own.text).toBe(200);
    expect(beatOf(LEAD)).toBeUndefined();
    expect(handle.tasks.getWorkspace(harbor)?.leadAgentId).toBe(LEAD);
    await here('POST', `/workspaces/${harbor}/agents`, {
      agentId: LEAD,
      agentName: LEAD,
      runtime: 'claude-code-local',
    });
  });

  it('files a build report as itself, whatever name the body gives', async () => {
    const task = (
      await here('POST', `/workspaces/${harbor}/tasks`, {
        author: OPERATOR,
        title: 'Reader can read the coast table',
      })
    ).body.task as { id: string };
    const filed = await asLead('POST', `/workspaces/${harbor}/dispatches/${task.id}/report`, {
      prNumber: 7,
      headCommit: 'abcdef1',
      checks: [{ name: 'lint', status: 'pass' }],
      doneWhen: [{ id: 'd-1', verdict: 'met', note: 'Read the table.' }],
      agentName: BUILDER,
    });
    expect(filed.status, filed.text).toBe(200);
    expect(filed.body.report).toMatchObject({ agentName: LEAD });
  });

  it('cannot move the seat', async () => {
    const moved = await asLead('PUT', `/workspaces/${harbor}/lead`, { leadAgentId: BUILDER });
    expect(moved.status).toBe(403);
    expect(handle.tasks.getWorkspace(harbor)?.leadAgentId).toBe(LEAD);
  });
});

describe('the lead archives what is on its board alone', () => {
  it('archives a doc and brings it back', async () => {
    const doc = await makeDoc(harbor, 'harbor-finished');
    const gone = await asLead('POST', `/workspaces/${harbor}/docs/${doc}/archive`, {
      reason: 'Harborlight check',
      author: { id: BUILDER, name: BUILDER },
    });
    expect(gone.status, gone.text).toBe(200);
    // The record names the agent the token proves, not the one the body gave.
    expect(gone.body.manifest).toMatchObject({ archivedBy: LEAD });
    expect(docsOn(harbor)).not.toContain(doc);
    const back = await asLead('POST', `/workspaces/${harbor}/docs/${doc}/unarchive`, {});
    expect(back.status, back.text).toBe(200);
    expect(docsOn(harbor)).toContain(doc);
  });

  it('is refused a doc another board also holds, archived or not', async () => {
    const doc = await makeDoc(harbor, 'harbor-shared');
    await here('POST', `/workspaces/${river}/docs:attach`, { docId: doc });
    const archive = await asLead('POST', `/workspaces/${harbor}/docs/${doc}/archive`, {});
    expect(archive.status, archive.text).toBe(409);
    expect(archive.body.error).toBe('on-another-board');
    expect(docsOn(river)).toContain(doc);
    expect(docsOn(harbor)).toContain(doc);

    await here('POST', `/workspaces/${harbor}/docs/${doc}/archive`, { author: OPERATOR });
    const restore = await asLead('POST', `/workspaces/${harbor}/docs/${doc}/unarchive`, {});
    expect(restore.status, restore.text).toBe(409);
    expect(docsOn(river)).not.toContain(doc);
    // The list says it is archived, and does not say where else it was.
    const list = await asLead('GET', `/workspaces/${harbor}/attachments?archived=true`);
    expect(list.status, list.text).toBe(200);
    expect(list.text).toContain(doc);
    expect(list.text).not.toContain(river);
  });

  it('is refused a set when another board holds one of its files', async () => {
    const folderPath = join(workDir, 'charts');
    mkdirSync(folderPath, { recursive: true });
    writeFileSync(join(folderPath, 'README.md'), '# Charts\n');
    const set = (await here('POST', '/workspaces', { folderPath, hubWorkspaceId: harbor })).body
      .setId as string;
    // A file in a set has no doc of its own until somebody opens it.
    const opened = await handle.docStore.openContextFile(set, 'README.md');
    if (!opened.ok) throw new Error('the file did not open');
    await here('POST', `/workspaces/${river}/docs:attach`, { docId: opened.docId });
    const refused = await asLead('POST', `/workspaces/${harbor}/attachments/${set}/archive`, {});
    expect(refused.status, refused.text).toBe(409);
    expect(docsOn(harbor)).toContain(set);
  });

  it('archives a set without being told its folder on this machine', async () => {
    const folderPath = join(workDir, 'tables');
    mkdirSync(folderPath, { recursive: true });
    writeFileSync(join(folderPath, 'README.md'), '# Tables\n');
    const set = (await here('POST', '/workspaces', { folderPath, hubWorkspaceId: harbor })).body
      .setId as string;
    const gone = await asLead('POST', `/workspaces/${harbor}/attachments/${set}/archive`, {});
    expect(gone.status, gone.text).toBe(200);
    expect(gone.text).not.toContain(workDir);
    const path = `/workspaces/${harbor}/attachments?archived=true`;
    const list = await asLead('GET', path);
    expect(list.text).toContain(set);
    expect(list.text).not.toContain(workDir);
    // The control: the same list, read on this machine, does name the folder.
    expect((await here('GET', path)).text).toContain(folderPath);
  });
});

describe('the lead reads its own board, and no path on this machine', () => {
  it('finds related work without the file’s path', async () => {
    const doc = await makeDoc(harbor, 'harbor-tide-plan');
    const query = `/workspaces/${harbor}/related-work?q=${encodeURIComponent('tide chart plan')}`;
    const found = await asLead('GET', query);
    expect(found.status, found.text).toBe(200);
    expect(found.text).toContain(doc);
    expect(found.text).not.toContain(workDir);
  });

  it('makes a whiteboard, and the answer names no other board', async () => {
    const made = await asLead('POST', `/workspaces/${harbor}/whiteboards`, { title: 'Tides' });
    expect(made.status, made.text).toBe(200);
    expect(docsOn(harbor)).toContain(made.body.docId as string);
    const other = await asLead('POST', `/workspaces/${river}/whiteboards`, { title: 'Tides' });
    expect(other.status).toBe(403);
  });

  it('finds a review item on its own board, and not one on another', async () => {
    /** A review item on a new task of `ws`, and one on a doc's thread there. */
    const itemsOn = async (ws: string, alias: string): Promise<string[]> => {
      const review = {
        shape: 'decision',
        headline: 'Which tide table the chart reads',
        detail: 'The harbour table is hourly. The coast table is every ten minutes.',
        options: [
          { id: 'o-1', label: 'Harbour table' },
          { id: 'o-2', label: 'Coast table' },
        ],
      };
      const task = (
        await here('POST', `/workspaces/${ws}/tasks`, {
          author: OPERATOR,
          title: 'Reader can read the tide chart',
        })
      ).body.task as { id: string };
      const item = (
        await here('POST', `/workspaces/${ws}/tasks/${task.id}/review-items`, {
          author: OPERATOR,
          review,
        })
      ).body.item as { id: string };
      const doc = await makeDoc(ws, alias);
      const thread = (
        await here('POST', `/workspaces/${ws}/docs/${doc}/threads`, {
          author: { id: LEAD, name: LEAD, kind: 'agent' },
          text: 'Which tide table?',
          anchor: { kind: 'subject' },
          review,
        })
      ).body.thread as { id: string; comments: Array<{ id: string }> };
      const onThread = threadReviewItemId(doc, thread.id, thread.comments[0]?.id ?? '');
      return [item.id, onThread];
    };
    const at = `/workspaces/${harbor}/review-items`;
    for (const id of await itemsOn(harbor, 'harbor-asks')) {
      const own = await asLead('GET', `${at}/${encodeURIComponent(id)}`);
      expect(own.status, own.text).toBe(200);
      expect(own.body.workspaceId).toBe(harbor);
    }
    for (const id of await itemsOn(river, 'river-asks')) {
      const other = await asLead('GET', `${at}/${encodeURIComponent(id)}`);
      expect(other.status, other.text).toBe(404);
      // The control: the item is there, on its own board.
      await here('GET', `/workspaces/${river}/review-items/${encodeURIComponent(id)}`);
    }
  });

  it('is refused another board’s doc spelled under its own board', async () => {
    const doc = await makeDoc(river, 'river-plan');
    for (const [method, verb, body] of [
      ['PUT', 'title', { title: 'Taken' }],
      ['GET', 'metadata', undefined],
      ['POST', 'archive', {}],
      ['POST', 'unarchive', {}],
    ] as const) {
      const res = await asLead(method, `/workspaces/${harbor}/docs/${doc}/${verb}`, body);
      expect([403, 404], `${verb}: ${res.status} ${res.text}`).toContain(res.status);
    }
    expect(handle.docStore.peekMeta(doc)?.title).toBe('river-plan');
    expect(docsOn(river)).toContain(doc);
  });

  it('lists a doc’s components, and may not place one', async () => {
    const doc = await makeDoc(harbor, 'harbor-components');
    const at = `/workspaces/${harbor}/docs/${doc}`;
    const listed = await asLead('GET', `${at}/agent-components`);
    expect(listed.status, listed.text).toBe(200);
    const placed = await asLead('POST', `${at}/agent-components/place`, { importPath: './x.tsx' });
    expect(placed.status).toBe(403);
    const granted = await asLead('POST', `${at}/component-grants`, { folder: workDir });
    expect(granted.status).toBe(403);
  });
});
