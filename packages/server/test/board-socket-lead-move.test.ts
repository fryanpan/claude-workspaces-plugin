/**
 * `move_doc_file` for a board's own lead (`routes/doc-file-move.ts`): a
 * request on the board's socket moves a doc on that board into another of
 * the board's registered folders, and nothing else does.
 *
 * - the lead moves its board's doc from one registered root to another; the
 *   doc keeps its id and thread, and the old file stays as it was;
 * - the same lead may not move another board's doc, nor move its own doc
 *   into another board's root;
 * - a board token on loopback is refused, whether a member's or the lead
 *   seat's, because the holder of a token may be off this machine.
 *
 * The lead cases need the contained calls (macOS on arm64); the token cases
 * run everywhere. All fixtures synthetic; port 0; a short socket folder.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentAuthor } from '../../mcp/src/author.ts';
import { boardSocketPath } from '../src/board-sockets.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { treeFsMode } from '../src/tree-fs.ts';

const CONTAINED = treeFsMode() === 'contained';
const AGENT = { id: 'agent:harborlight', name: 'Harborlight Agent', kind: 'agent' };
const json = { 'content-type': 'application/json' };
const ORIGINAL = '# Dock notes\n\nThe pier needs amber lamps before winter.\n';

let h: ServerHandle;
let dataDir: string;
let workDir: string;
let socketRoot: string;
let socketDir: string;
let base: string;
let harborlight: string;
let riverbend: string;
let harborDrafts: string;
let harborPublic: string;
let riverRoot: string;

const tcp = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { host: `localhost:${h.port}`, ...json, ...(init.headers ?? {}) },
  });
const onHarbor = (path: string, init: RequestInit = {}) =>
  fetch(`http://board${path}`, {
    ...init,
    unix: boardSocketPath(socketDir, harborlight),
    headers: { ...json, ...(init.headers ?? {}) },
  } as RequestInit);
const movePath = (ws: string, docId: string) =>
  `/workspaces/${ws}/docs/${encodeURIComponent(docId)}/move-file`;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

async function board(name: string): Promise<string> {
  const res = await tcp('/workspaces', { method: 'POST', body: JSON.stringify({ name }) });
  return ((await res.json()) as { workspace: { id: string } }).workspace.id;
}

/** A doc on `ws` bound to `<dir>/<alias>.md`, and that file's path. */
async function docAt(ws: string, dir: string, alias: string): Promise<[string, string]> {
  const path = join(dir, `${alias}.md`);
  writeFileSync(path, ORIGINAL);
  const res = await tcp(`/workspaces/${ws}/docs`, {
    method: 'POST',
    body: JSON.stringify({ docId: alias, type: 'markdown', sourceUrl: path, title: alias }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return [((await res.json()) as { docId: string }).docId, path];
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'lead-move-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'lead-move-work-')));
  socketRoot = mkdtempSync(
    process.platform === 'darwin' ? '/private/tmp/blm-' : join(tmpdir(), 'blm-'),
  );
  socketDir = join(socketRoot, 'boards');
  h = createServer({ port: 0, dataDir, boardSocketDir: socketDir });
  base = `http://127.0.0.1:${h.port}`;
  harborlight = await board('Harborlight');
  riverbend = await board('Riverbend');
  harborDrafts = join(workDir, 'harbor-drafts');
  harborPublic = join(workDir, 'harbor-public');
  riverRoot = join(workDir, 'river-project');
  for (const dir of [harborDrafts, harborPublic, riverRoot]) mkdirSync(dir);
  for (const [ws, roots] of [
    [harborlight, [harborDrafts, harborPublic]],
    [riverbend, [riverRoot]],
  ] as const) {
    const res = await tcp(`/api/board-sockets/${ws}/roots`, {
      method: 'PUT',
      body: JSON.stringify({ roots }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
  }
});

afterAll(async () => {
  await h.stop();
  for (const d of [dataDir, workDir, socketRoot]) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!CONTAINED)('the board’s own lead, on its socket', () => {
  it('moves its board’s doc into the board’s other folder, keeping its id and thread', async () => {
    const [docId, oldFile] = await docAt(harborlight, harborDrafts, 'dock-notes');
    const found = await tcp(`/workspaces/${harborlight}/docs/${docId}/threads/by_find`, {
      method: 'POST',
      body: JSON.stringify({ author: AGENT, text: 'Which supplier?', find: 'amber lamps' }),
    });
    expect(found.status, await found.clone().text()).toBe(200);
    const threadId = ((await found.json()) as { thread: { id: string } }).thread.id;

    const newFile = join(harborPublic, 'posts', 'dock-notes.md');
    const moved = await onHarbor(movePath(harborlight, docId), {
      method: 'POST',
      body: JSON.stringify({ path: newFile, mode: 'move' }),
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(h.docStore.boundPathOf(docId)).toBe(newFile);
    expect(readFileSync(newFile, 'utf8')).toContain('amber lamps');
    expect(readFileSync(oldFile, 'utf8')).toBe(ORIGINAL);
    const listed = await tcp(`/workspaces/${harborlight}/docs/${docId}/threads`);
    const threads = (
      (await listed.json()) as {
        threads: Array<{ id: string; anchor: { snippet?: { text: string } } }>;
      }
    ).threads;
    expect(threads.map((t) => [t.id, t.anchor.snippet?.text])).toEqual([[threadId, 'amber lamps']]);
  });

  it('may not move another board’s doc, nor its own doc into another board’s folder', async () => {
    const [riverDoc, riverFile] = await docAt(riverbend, riverRoot, 'river-notes');
    const other = await onHarbor(movePath(harborlight, riverDoc), {
      method: 'POST',
      body: JSON.stringify({ path: join(harborPublic, 'river-notes.md'), mode: 'move' }),
    });
    expect(other.status).toBe(403);
    expect(h.docStore.boundPathOf(riverDoc)).toBe(riverFile);

    const [ownDoc, ownFile] = await docAt(harborlight, harborDrafts, 'ferry');
    const intoRiver = await onHarbor(movePath(harborlight, ownDoc), {
      method: 'POST',
      body: JSON.stringify({ path: join(riverRoot, 'ferry.md'), mode: 'move' }),
    });
    expect(intoRiver.status).toBe(403);
    expect(await errorOf(intoRiver)).toBe('out-of-lead-scope');
    expect(h.docStore.boundPathOf(ownDoc)).toBe(ownFile);
    expect(() => readFileSync(join(riverRoot, 'ferry.md'))).toThrow();
  });
});

describe('a board token on loopback', () => {
  async function mint(agentId: string): Promise<string> {
    const res = await tcp('/api/board-tokens', {
      method: 'POST',
      body: JSON.stringify({ agentId, boardId: harborlight, label: 'test' }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { token: string }).token;
  }

  it('is refused, whether a member’s or the lead seat’s', async () => {
    const [docId, oldFile] = await docAt(harborlight, harborDrafts, 'saltmarsh-notes');
    const agentId = (name: string) =>
      resolveAgentAuthor({ CW_AGENT_NAME: name, CW_AUTHOR: 'agent' }).id;
    const leadId = agentId('Harborlight Agent');
    const member = await mint(agentId('Bob'));
    const seated = await mint(leadId);
    const seat = await tcp(`/workspaces/${harborlight}/lead`, {
      method: 'PUT',
      body: JSON.stringify({ leadAgentId: leadId, author: { id: leadId, name: AGENT.name } }),
    });
    expect(seat.status, await seat.clone().text()).toBe(200);
    for (const token of [member, seated]) {
      const res = await tcp(movePath(harborlight, docId), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ path: join(harborPublic, 'saltmarsh-notes.md'), mode: 'move' }),
      });
      expect(res.status).toBe(403);
      expect(h.docStore.boundPathOf(docId)).toBe(oldFile);
    }
    // CONTROL: the owner, on loopback with no token, passes the gate the
    // tokens did not.
    const owner = await tcp(movePath(harborlight, docId), {
      method: 'POST',
      body: JSON.stringify({ path: join(harborPublic, 'saltmarsh-notes.md'), mode: 'repoint' }),
    });
    // Past the gate, the platform decides: `target-missing` where the folder
    // is a contained root, `no-root` where the contained calls are absent.
    expect(owner.status).toBe(409);
    expect(['target-missing', 'no-root']).toContain(await errorOf(owner));
  });
});
