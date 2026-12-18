/**
 * Ydoc projection + workspace doc (plan §3.3, §6).
 *
 * Tasks live in the server-owned store; the `ws:<workspaceId>` doc's `tasks`
 * Y.Map is a PROJECTION only the server writes. Two rules make "only the
 * server writes" true rather than aspirational, both proven here through a
 * real Yjs client (a raw socket never completes the sync handshake — every
 * absence below sits next to a presence):
 *
 *  - the server observes the map and REVERTS any transaction whose Yjs
 *    origin is not its own, and no task.* event fires for the reverted write;
 *  - on hydrate the sidecar is authoritative for gated fields — a crash (or
 *    a forged .ydoc) can't leave fake board state standing.
 *
 * Task BODIES are the deliberate exception: each lives in its own
 * `task:<taskId>` live doc so the whole editing/thread machinery applies
 * unchanged, and body-anchored threads survive projection refreshes and
 * server restarts because a refresh never touches the body doc.
 *
 * All fixtures are synthetic — invented names in the jordan@partner.example
 * register. The repo is public.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prose } from '@claude-workspaces/core';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { type ServerHandle, createServer } from '../src/server.ts';
import { BODY_PROJECTION_LIMIT, taskBodyDocId, workspaceDocId } from '../src/task-projection.ts';
import { eventsLogPath } from '../src/tasks.ts';
import { pastSave, waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const PERSON = { id: 'known-bryan', name: 'Bryan', kind: 'known', color: '#2e7dd7' };
const AGENT = { id: 'agent-search-revamp', name: 'Search Revamp', kind: 'known', color: '#888888' };

const MSG_SYNC = 0;

async function waitForOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
  });
}

/** Minimal real Yjs client — completes the sync handshake and pushes local
 *  transactions to the server (the positive control a raw socket lacks). */
function connectDoc(url: string): {
  ws: WebSocket;
  ydoc: Y.Doc;
  ready: Promise<void>;
  close: () => void;
} {
  const ydoc = new Y.Doc();
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  let resolveReady: (() => void) | null = null;
  const ready = new Promise<void>((r) => {
    resolveReady = r;
  });
  let gotSyncStep2 = false;

  ws.addEventListener('open', () => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, ydoc);
    ws.send(encoding.toUint8Array(enc));
  });
  ws.addEventListener('message', (ev) => {
    const data = new Uint8Array(ev.data as ArrayBuffer);
    const dec = decoding.createDecoder(data);
    const kind = decoding.readVarUint(dec);
    if (kind === MSG_SYNC) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      const type = syncProtocol.readSyncMessage(dec, enc, ydoc, ws);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
      if (
        !gotSyncStep2 &&
        (type === syncProtocol.messageYjsSyncStep2 || type === syncProtocol.messageYjsUpdate)
      ) {
        gotSyncStep2 = true;
        resolveReady?.();
      }
    }
  });
  ydoc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === ws || ws.readyState !== WebSocket.OPEN) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    ws.send(encoding.toUint8Array(enc));
  });

  return { ws, ydoc, ready, close: () => ws.close() };
}

/** Read an SSE stream until stop(), collecting event names. */
function listen(res: Response): { events: string[]; stop: () => void } {
  const events: string[] = [];
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let stopped = false;
  void (async () => {
    try {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) return;
        for (const line of decoder.decode(value).split('\n')) {
          if (line.startsWith('event: ')) events.push(line.slice('event: '.length).trim());
        }
      }
    } catch {}
  })();
  return {
    events,
    stop: () => {
      stopped = true;
      void reader.cancel().catch(() => {});
    },
  };
}

function auditLines(dataDir: string, workspaceId: string): number {
  const path = eventsLogPath(dataDir, workspaceId);
  if (!existsSync(path)) return 0;
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0).length;
}

type ProjectedTask = {
  id: string;
  title: string;
  status: string;
  assignee: string;
  goal: string;
  order: number;
  bodyDocId: string;
  body?: string;
  bodyTruncated?: boolean;
  bodyWrittenAt?: number;
  updatedAt: number;
  detailTrimmed?: boolean;
  transitions: Array<{
    by: Record<string, unknown>;
    from: string;
    to: string;
    note?: string;
    /** Removed from the projection on 2026-08-25 with the rest of evidence
     *  support. Declared so the test below can assert it is ABSENT. */
    evidence?: { commit?: string };
    amendments?: unknown[];
  }>;
};

/** The board this file's docs, tasks and reviews are filed under. */
let WS = '';

describe('ydoc projection + workspace doc', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let wsBase: string;

  const local = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        host: `localhost:${handle.port}`,
        'content-type': 'application/json',
        ...((init.headers as Record<string, string>) ?? {}),
      },
    });
  const post = (path: string, body: unknown) =>
    local(path, { method: 'POST', body: JSON.stringify(body) });

  async function makeWorkspace(name: string): Promise<string> {
    const r = await post('/workspaces', { name });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { workspace: { id: string } };
    WS = body.workspace.id;
    return WS;
  }

  async function makeTask(wsId: string, opts: Record<string, unknown>): Promise<string> {
    const r = await post(`/workspaces/${wsId}/tasks`, { author: AGENT, ...opts });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { task: { id: string } };
    return body.task.id;
  }

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'projection-'));
    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
    wsBase = `ws://127.0.0.1:${handle.port}`;
  });

  afterAll(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('a REST-created task appears in the ws doc tasks map, and a transition updates it', async () => {
    const wsId = await makeWorkspace('search-revamp');
    const doc = handle.docStore.get(workspaceDocId(wsId));
    if (!doc) throw new Error('ws doc was not created');
    // The workspace map carries the board's name (visitor-contract field).
    expect(doc.ydoc.getMap('workspace').get('name')).toBe('search-revamp');

    const taskId = await makeTask(wsId, { title: 'Wire the index' });
    const projected = doc.ydoc.getMap('tasks').get(taskId) as ProjectedTask | undefined;
    if (!projected) throw new Error('task missing from projection');
    expect(projected.title).toBe('Wire the index');
    // `triage` — an agent filed it. Asserted as the literal rather than
    // relaxed to "some string", because the ydoc IS what a browser reads: a
    // status the projection silently dropped or normalized on the way through
    // would leave every board disagreeing with the store about this row.
    expect(projected.status).toBe('triage');
    expect(projected.bodyDocId).toBe(taskBodyDocId(taskId));

    const t = await post(`/workspaces/${wsId}/tasks/${taskId}/transition`, {
      to: 'in-progress',
      author: AGENT,
    });
    expect(t.status).toBe(200);
    const after = doc.ydoc.getMap('tasks').get(taskId) as ProjectedTask;
    expect(after.status).toBe('in-progress');
    // Transitions ship actor DISPLAY names, not ids (§3.3 visitor contract).
    expect(after.transitions).toHaveLength(1);
    expect(after.transitions[0]?.by).toEqual({ name: 'Search Revamp', kind: 'agent' });

    // A goal-list edit through the route reaches the workspace map too.
    const g = await local(`/workspaces/${wsId}/goals`, {
      method: 'PUT',
      body: JSON.stringify({ goals: [{ title: 'Ship it faster' }], author: PERSON }),
    });
    expect(g.status).toBe(200);
    type ProjectedGoal = {
      id: string;
      title: string;
      status?: string;
      doneAt?: number;
      doneBy?: { name: string; kind: string };
      assignee?: string;
      ownerKind?: string;
    };
    const goals = doc.ydoc.getMap('workspace').get('goals') as ProjectedGoal[];
    expect(goals.map((x) => x.title)).toContain('Ship it faster');
    // The band carries its goal ROW's status, so a board reader can tell a
    // done band from an open one — or an un-agreed one — without a second
    // fetch. Fresh band: triage, since a goal just added is a proposal and
    // nothing under it dispatches until somebody agrees to it.
    const band = goals.find((x) => x.title === 'Ship it faster');
    if (!band) throw new Error('band missing from projection');
    expect(band.status).toBe('triage');

    // Declare the goal done through the one transition gate; the projection
    // re-reads the row and the band arrives marked, with the §3.3 contract
    // intact — attribution is a display name and kind, never an actor id.
    const gt = await post(`/workspaces/${wsId}/tasks/${band.id}/transition`, {
      to: 'done',
      author: PERSON,
      note: 'shipped enough of it',
    });
    expect(gt.status).toBe(200);
    const decorated = (doc.ydoc.getMap('workspace').get('goals') as ProjectedGoal[]).find(
      (x) => x.id === band.id,
    );
    expect(decorated?.status).toBe('done');
    expect(decorated?.doneBy).toEqual({ name: 'Bryan', kind: 'person' });
    expect(typeof decorated?.doneAt).toBe('number');
    // An undecorated band claims no owner — the vacancy the client draws.
    expect(decorated?.assignee).toBeUndefined();
    expect(decorated?.ownerKind).toBeUndefined();

    // The row's OWNER rides the same decoration. No verb sets a goal's
    // assignee yet, so plant one directly on the store's row — the hydrated
    // state a future verb (or a hand-edited data file) produces — and the
    // projection must carry it rather than silently dropping the one field
    // the client already renders an avatar for. `ownerKind` resolves through
    // the same roster rules a task's does; an unattached display name with
    // no declared kind reads as `unknown`, stated rather than omitted.
    const row = handle.tasks.getGoalRow(band.id);
    if (!row) throw new Error('goal row missing from the store');
    row.assignee = 'Search Revamp';
    handle.projection.refresh(wsId);
    const owned = (doc.ydoc.getMap('workspace').get('goals') as ProjectedGoal[]).find(
      (x) => x.id === band.id,
    );
    expect(owned?.assignee).toBe('Search Revamp');
    expect(owned?.ownerKind).toBe('unknown');
  });

  it('projects a transition without the evidence the caller still sends', async () => {
    // The board renders from ws:<id> and nothing else, so this is where a
    // "removed" field would go on being visible if the projection still
    // carried it. Positive control: the row IS in the doc, with its actor
    // and note, so an absent `evidence` below is a decision and not an empty
    // doc.
    const wsId = await makeWorkspace('evidence-doc');
    const doc = handle.docStore.get(workspaceDocId(wsId));
    if (!doc) throw new Error('ws doc was not created');
    const taskId = await makeTask(wsId, { title: 'Fix the ranking' });
    await post(`/workspaces/${wsId}/tasks/${taskId}/transition`, {
      to: 'done',
      author: AGENT,
      note: 'merged as #402',
      evidence: { commit: 'b2ba21edef' },
    });

    // On the WIRE the trail keeps its four list keys and loses its prose —
    // `slimTaskRow` strips `note` and `usage` off every stop, on every row.
    const onTheWire = (doc.ydoc.getMap('tasks').get(taskId) as ProjectedTask).transitions.at(-1);
    expect(onTheWire?.to).toBe('done');
    expect(onTheWire?.by).toEqual({ name: 'Search Revamp', kind: 'agent' });
    expect(onTheWire?.note).toBeUndefined();

    // The FULL projection — what the detail route serves — is where the note
    // survives, and it is the subject here: `evidence` and `amendments` are
    // absent from a row that still carries everything else the caller sent.
    // Positive control on that reading: the note IS there, so an absent
    // `evidence` is a decision and not an empty row.
    const stored = handle.tasks.getTask(taskId);
    if (!stored) throw new Error('task went missing');
    const full = handle.projection.projectRowInFull(wsId, stored) as unknown as ProjectedTask;
    const row = full.transitions.at(-1);
    expect(row?.to).toBe('done');
    expect(row?.note).toBe('merged as #402');
    expect(row?.by).toEqual({ name: 'Search Revamp', kind: 'agent' });
    expect(row?.evidence).toBeUndefined();
    expect(row?.amendments).toBeUndefined();
  });

  it('reverts a foreign Yjs client write into the tasks map and fires no task.* event', async () => {
    const wsId = await makeWorkspace('projection-guard');
    const taskId = await makeTask(wsId, { title: 'Real task' });

    // Watch the board workspace event stream for the whole exercise.
    const sseRes = await local(`/workspaces/${wsId}/events:stream`);
    expect(sseRes.status).toBe(200);
    const sse = listen(sseRes);

    const client = connectDoc(`${wsBase}/workspaces/${wsId}/docs/${workspaceDocId(wsId)}/y`);
    try {
      await waitForOpen(client.ws);
      await client.ready;
      // POSITIVE CONTROL: the client really syncs the map — it can see the
      // task, so a later "the forgery is gone" is not vacuous.
      const synced = client.ydoc.getMap('tasks').get(taskId) as ProjectedTask | undefined;
      expect(synced?.title).toBe('Real task');

      const auditBefore = auditLines(dataDir, wsId);
      client.ydoc.transact(() => {
        client.ydoc.getMap('tasks').set(taskId, { ...synced, status: 'done' });
        client.ydoc
          .getMap('tasks')
          .set('t-forged', { id: 't-forged', title: 'Forged', status: 'done' });
      });
      // The revert comes back to the writer, so its own map is the thing to
      // watch: it holds the forgery until the server has answered it.
      await waitFor(
        () =>
          client.ydoc.getMap('tasks').get('t-forged') === undefined &&
          (client.ydoc.getMap('tasks').get(taskId) as ProjectedTask).status === 'triage',
        { describe: 'the forged write to be reverted at its writer' },
      );

      // Server state reverted…
      const doc = handle.docStore.get(workspaceDocId(wsId));
      if (!doc) throw new Error('ws doc missing');
      const serverTask = doc.ydoc.getMap('tasks').get(taskId) as ProjectedTask;
      expect(serverTask.status).toBe('triage');
      expect(doc.ydoc.getMap('tasks').get('t-forged')).toBeUndefined();
      // …and the revert propagated BACK to the writer.
      const clientTask = client.ydoc.getMap('tasks').get(taskId) as ProjectedTask;
      expect(clientTask.status).toBe('triage');
      expect(client.ydoc.getMap('tasks').get('t-forged')).toBeUndefined();
      // The store never saw it either.
      expect(handle.tasks.getTask(taskId)?.status).toBe('triage');

      // No task.* event fired for the reverted write — neither on the SSE
      // stream nor in the audit log.
      expect(sse.events.filter((e) => e.startsWith('task.'))).toEqual([]);
      expect(auditLines(dataDir, wsId)).toBe(auditBefore);

      // POSITIVE CONTROL: the same stream and log DO see a legitimate change.
      const t = await post(`/workspaces/${wsId}/tasks/${taskId}/transition`, {
        to: 'in-progress',
        author: AGENT,
      });
      expect(t.status).toBe(200);
      await waitFor(() => sse.events.includes('task.transitioned'));
      // One stream delivers in order, so this frame arriving first says the
      // reverted write sent none, not only that none had come yet.
      expect(sse.events.filter((e) => e.startsWith('task.'))[0]).toBe('task.transitioned');
      await waitFor(() => auditLines(dataDir, wsId) > auditBefore);
      expect(auditLines(dataDir, wsId)).toBe(auditBefore + 1);
      await waitFor(
        () => (client.ydoc.getMap('tasks').get(taskId) as ProjectedTask).status === 'in-progress',
        { describe: 'the real change to reach the client' },
      );
    } finally {
      client.close();
      sse.stop();
    }
  });

  it('rejects the workspace event stream for an unknown workspace', async () => {
    const r = await local('/workspaces/w-missing/events:stream');
    expect(r.status).toBe(404);
  });

  it('seeds the task body doc from the snapshot and snapshots live edits back', async () => {
    const wsId = await makeWorkspace('body-docs');
    const taskId = await makeTask(wsId, {
      title: 'Write the rollout note',
      body: '## Steps\n\nCheck the flow works end to end.\n',
    });
    const bodyDoc = handle.docStore.get(taskBodyDocId(taskId));
    if (!bodyDoc) throw new Error('body doc missing');
    const md = prose.serializeFragmentToMarkdown(prose.getProseFragment(bodyDoc.ydoc));
    expect(md).toContain('Check the flow works end to end.');

    // A live edit through the doc surface flows back into the store snapshot
    // (search/export), debounced.
    const r = await post(`/workspaces/${wsId}/docs/${taskBodyDocId(taskId)}/content`, {
      markdown: '## Steps\n\nRevised: verify on a phone as well.\n',
    });
    expect(r.status).toBe(200);
    await waitFor(() => handle.tasks.getTask(taskId)?.body?.includes('verify on a phone'), {
      describe: 'the live edit to reach the row',
    });
  });

  /**
   * The description travels WITH the task, so the reader who opens it can
   * render it in place. It deliberately did not, and the cost was that every
   * task read as a bare title and "what is this for" meant opening a second
   * page — the store-has-it/surface-can't-show-it failure this codebase has
   * hit before.
   *
   * The snapshot is what that reader renders, so it also has to be pushed on
   * change: `updateBodySnapshot` fires no task.* event by design (body typing
   * is not board activity), which means nothing else would ever refresh the
   * snapshot and the description would read as of creation forever.
   *
   * Read through `projectRowInFull` — the shape `GET …/tasks/:id/detail`
   * serves — because the BOARD's row no longer carries a body at all: no list
   * surface renders one bar the walkthrough's decision card, so `slimTaskRow`
   * drops it and the panel refetches. The assertion below that the ydoc row
   * is bodiless is that fact, stated where somebody looking for the body
   * would look for it.
   */
  it('carries the description into the row a reader is handed, and keeps it current', async () => {
    const wsId = await makeWorkspace('body-on-the-board');
    const taskId = await makeTask(wsId, {
      title: 'Write the rollout note',
      body: 'Agent can read the description on the task so that it can pick it up cold.\n',
    });
    const doc = handle.docStore.get(workspaceDocId(wsId));
    if (!doc) throw new Error('ws doc missing');
    const full = (id: string): ProjectedTask => {
      const stored = handle.tasks.getTask(id);
      if (!stored) throw new Error('task went missing');
      return handle.projection.projectRowInFull(wsId, stored) as unknown as ProjectedTask;
    };
    const projected = full(taskId);
    expect(projected.body).toContain('pick it up cold');
    expect(projected.bodyTruncated).toBeUndefined();
    // …and not on the board's own row, which is the trim.
    expect((doc.ydoc.getMap('tasks').get(taskId) as ProjectedTask).body).toBeUndefined();

    const r = await post(`/workspaces/${wsId}/docs/${taskBodyDocId(taskId)}/content`, {
      markdown: 'Agent can read the revised description so that it stays current.\n',
    });
    expect(r.status).toBe(200);
    await waitFor(() => full(taskId).body?.includes('stays current'), {
      describe: 'the rewrite to reach the row a reader is handed',
    });
  });

  /**
   * The board row has to MOVE when a body is rewritten, even though the
   * rewrite is deliberately not board activity.
   *
   * `updateBodySnapshot` bumps no row clock and fires no `task.*` event on
   * purpose. While the projection carried the body that was invisible — the
   * diff-aware refresh saw new text and pushed it. On a trimmed row there is
   * no text to differ, so without a revision token the rewrite produces a
   * byte-identical row, `refresh` pushes nothing, and the panel that fetched
   * the old description has no way to learn it is stale. `bodyWrittenAt` is
   * that token, and this is the test that it reaches the wire.
   *
   * MUTATION CONTROL: dropping the `bodyWrittenAt` line from `projectTask`
   * fails the `after.bodyWrittenAt` assertion while every other assertion
   * here — including the refetched body — stays green, which is exactly the
   * silence the bug lived in.
   */
  it('moves the board row when a body is rewritten, though the row clock does not', async () => {
    const wsId = await makeWorkspace('body-revision-token');
    const taskId = await makeTask(wsId, {
      title: 'Rewrite the rollout note',
      body: 'Agent can read the first description so that it can start.\n',
    });
    const doc = handle.docStore.get(workspaceDocId(wsId));
    if (!doc) throw new Error('ws doc missing');
    const row = (): ProjectedTask => doc.ydoc.getMap('tasks').get(taskId) as ProjectedTask;
    const before = { ...row() };
    // The premise: this row is trimmed, so there is no body on it to differ.
    expect(before.detailTrimmed).toBe(true);
    expect(before.body).toBeUndefined();
    expect(before.bodyWrittenAt).toBeUndefined();

    const r = await post(`/workspaces/${wsId}/docs/${taskBodyDocId(taskId)}/content`, {
      markdown: 'Agent can read the SECOND description so that it stays current.\n',
    });
    expect(r.status).toBe(200);
    await waitFor(() => row().bodyWrittenAt !== undefined, {
      describe: 'the board row to move with its body',
    });

    const after = row();
    // Body typing is not board activity, and this is what makes the token
    // necessary rather than redundant: the row clock has NOT moved.
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(typeof after.bodyWrittenAt).toBe('number');
    // Ordering, not a wall-clock reading: the words were written after the
    // row last moved, so the token sits at or past the row clock it replaces.
    expect(after.bodyWrittenAt ?? 0).toBeGreaterThanOrEqual(before.updatedAt);
    // Still no body on the board row — the trim is unchanged; what moved is
    // only the token the browser keys its refetch on.
    expect(after.body).toBeUndefined();
    const stored = handle.tasks.getTask(taskId);
    if (!stored) throw new Error('task went missing');
    const fetched = handle.projection.projectRowInFull(wsId, stored) as unknown as ProjectedTask;
    expect(fetched.body).toContain('stays current');
  });

  it('caps a runaway description and says it capped it', async () => {
    const wsId = await makeWorkspace('body-cap');
    // A body doc is a live doc anyone can paste a plan into, and the row the
    // detail route serves is built from the same snapshot on every open.
    const long = `${'word '.repeat(1_200)}TAIL`;
    const taskId = await makeTask(wsId, { title: 'Pasted a whole plan in here', body: long });
    const stored = handle.tasks.getTask(taskId);
    if (!stored) throw new Error('task went missing');
    const projected = handle.projection.projectRowInFull(wsId, stored) as unknown as ProjectedTask;
    expect(projected.bodyTruncated).toBe(true);
    expect(projected.body?.length).toBe(BODY_PROJECTION_LIMIT);
    expect(projected.body).not.toContain('TAIL');
    // The whole thing is still THERE — capping the projection must not cap
    // the task. The doc link is what reaches the rest.
    expect(handle.tasks.getTask(taskId)?.body).toContain('TAIL');
  });

  it('a body-anchored thread survives a projection refresh and a server restart', async () => {
    const wsId = await makeWorkspace('anchor-durability');
    const taskId = await makeTask(wsId, {
      title: 'Harden the import',
      body: 'The importer must anchor me here so review threads stick.\n',
    });
    const docId = taskBodyDocId(taskId);
    const tr = await post(`/workspaces/${wsId}/docs/${docId}/threads/by_find`, {
      find: 'anchor me here',
      author: PERSON,
      text: 'Does this hold across restarts?',
    });
    expect(tr.status).toBe(200);
    const { thread } = (await tr.json()) as { thread: { id: string } };

    const resolves = (h: ServerHandle): boolean => {
      const doc = h.docStore.get(docId);
      if (!doc) return false;
      const stored = h.docStore.getThread(docId, thread.id);
      if (!stored || stored.anchor.kind !== 'text-range') return false;
      return prose.resolveRelativePosition(doc.ydoc, stored.anchor.startRel) !== null;
    };
    // POSITIVE CONTROL: the anchor resolves right after creation.
    expect(resolves(handle)).toBe(true);

    // Force a projection refresh (a real task event rewrites the projection
    // entry) plus an explicit reassert — neither may touch the body doc.
    await post(`/workspaces/${WS}/tasks/${taskId}/transition`, {
      to: 'in-progress',
      author: AGENT,
    });
    handle.projection.refresh(wsId);
    expect(resolves(handle)).toBe(true);

    // Restart on the same dataDir: the body doc rehydrates from its .ydoc,
    // the seed path is gated on an empty fragment, so identity survives.
    await new Promise((r) => setTimeout(r, pastSave())); // let the debounced .ydoc + sidecar writes land
    await handle.stop();
    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
    wsBase = `ws://127.0.0.1:${handle.port}`;
    expect(resolves(handle)).toBe(true);
    const doc = handle.docStore.get(docId);
    if (!doc) throw new Error('body doc missing after restart');
    expect(prose.serializeFragmentToMarkdown(prose.getProseFragment(doc.ydoc))).toContain(
      'anchor me here',
    );
  });

  it('the sidecar is authoritative on hydrate: forged .ydoc state is reasserted away', async () => {
    const wsId = await makeWorkspace('crash-forgery');
    const taskId = await makeTask(wsId, { title: 'Honest task' });
    await new Promise((r) => setTimeout(r, pastSave())); // persist .ydoc + sidecar
    await handle.stop();

    // Forge the persisted ws doc offline — the crash-leaves-fake-state shape.
    const ydocPath = join(dataDir, `${workspaceDocId(wsId)}.ydoc`);
    const forged = new Y.Doc();
    Y.applyUpdate(forged, new Uint8Array(readFileSync(ydocPath)));
    const before = forged.getMap('tasks').get(taskId) as ProjectedTask;
    expect(before.status).toBe('triage');
    forged.getMap('tasks').set(taskId, { ...before, status: 'done', title: 'Forged while down' });
    writeFileSync(ydocPath, Y.encodeStateAsUpdate(forged));
    // POSITIVE CONTROL: the forgery really is in the persisted bytes.
    const check = new Y.Doc();
    Y.applyUpdate(check, new Uint8Array(readFileSync(ydocPath)));
    expect((check.getMap('tasks').get(taskId) as ProjectedTask).status).toBe('done');

    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
    wsBase = `ws://127.0.0.1:${handle.port}`;
    const doc = handle.docStore.get(workspaceDocId(wsId));
    if (!doc) throw new Error('ws doc missing after restart');
    const projected = doc.ydoc.getMap('tasks').get(taskId) as ProjectedTask;
    expect(projected.status).toBe('triage');
    expect(projected.title).toBe('Honest task');
  });
});
