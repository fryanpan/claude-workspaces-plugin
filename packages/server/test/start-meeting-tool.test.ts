/**
 * `start_meeting`: the board's lead starts the meeting its chat runs, so the
 * owner can ask for one by voice instead of tapping Start a meeting
 * (`routes/workspace-lead-chat-start.ts`, `tools/meeting-start.ts`).
 *
 * The tool is called through MCP, on the board's own socket as the node relay
 * calls it for a walled lead. Real server, port 0, a temp data dir; real `/y`
 * presence sockets stand in for the owner's tabs, each announcing whether it
 * is attended and its lead-chat recorder token. Which tab picks the
 * recording up is the page's business (`lead-chat-meeting-mount.test.ts`);
 * here the meeting names the attended tab's token.
 *
 * All fixtures synthetic; house fixture names only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ATTENDING_FIELD,
  PERSON_SPOT_FIELD,
  RECORDER_FIELD,
} from '@claude-workspaces/core/workspace-presence';
import { registerOwnerIdentity, resetOwnerIdentities } from '../src/actor-identity.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type ToolCall, leadSession } from './board-lead-session.ts';
import { type RoomPage, joinRoom } from './room-page.ts';
import { waitFor } from './wait-for.ts';

const OWNER = { id: 'known-riverbend', name: 'Riverbend' };
const AGENT = 'Harborlight Lead';
/** The id the server derives from that name for the session's board token. */
const AGENT_ID = 'agent-harborlight-lead';

let h: ServerHandle;
let dataDir: string;
let workDir: string;
let socketRoot: string;
let base = '';
let harbor = '';
let river = '';
let notesDoc = '';
let call: ToolCall;
let callerIs: string | null = null;
const pages: RoomPage[] = [];

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const bearer = async (agentId: string) => {
  callerIs = agentId;
  const res = await fetch(`${base}/api/agents/${agentId}/token`);
  return { authorization: `Bearer ${((await res.json()) as { token: string }).token}` };
};
/** One of the owner's tabs on `board`, saying whether it is in front of them. */
async function ownerTab(board: string, recorder: string, attending: boolean): Promise<RoomPage> {
  const page = joinRoom(
    `ws://127.0.0.1:${h.port}/workspaces/${board}/y?type=workspace&presence=1`,
    base,
  );
  pages.push(page);
  await page.ready;
  page.awareness.setLocalState({
    user: OWNER,
    surface: 'board',
    [PERSON_SPOT_FIELD]: { surface: 'board', path: `/workspaces/${board}/home` },
    [ATTENDING_FIELD]: attending,
    [RECORDER_FIELD]: recorder,
  });
  return page;
}
const meetingOn = async (board: string) =>
  (
    (await (await fetch(`${base}/workspaces/${board}/lead-chat`)).json()) as {
      meeting: {
        id: string;
        recorder: string;
        docId: string;
        docTitle: string;
        notes: string;
        source: string;
        by: { id: string };
      } | null;
    }
  ).meeting;
const endMeeting = async (board: string) => {
  const m = await meetingOn(board);
  if (!m) return;
  const r = await post(`/workspaces/${board}/lead-chat/meeting`, {
    action: 'end',
    id: m.id,
    author: OWNER,
  });
  expect(r.status, await r.clone().text()).toBe(200);
};

beforeAll(async () => {
  registerOwnerIdentity(OWNER.id);
  dataDir = mkdtempSync(join(tmpdir(), 'start-meeting-'));
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'start-meeting-work-')));
  socketRoot = mkdtempSync(
    process.platform === 'darwin' ? '/private/tmp/smt-' : join(tmpdir(), 'smt-'),
  );
  const socketDir = join(socketRoot, 'boards');
  h = createServer({
    port: 0,
    dataDir,
    boardSocketDir: socketDir,
    requireSignInToWrite: false,
    identifyAgentCaller: async () =>
      callerIs ? { ok: true, agentId: callerIs, via: 'session' } : { ok: false },
  } as Parameters<typeof createServer>[0]);
  base = `http://127.0.0.1:${h.port}`;
  const board = async (name: string, leadAgentId: string) =>
    (
      (await (await post('/workspaces', { name, leadAgentId })).json()) as {
        workspace: { id: string };
      }
    ).workspace.id;
  harbor = await board('Harborlight', AGENT_ID);
  // Riverbend has another lead; the agent is attached there but leads nothing.
  river = await board('Riverbend', 'agent-saltmarsh');
  for (const ws of [harbor, river]) {
    h.tasks.attachAgent(ws, { agentId: AGENT_ID, agentName: AGENT, runtime: 'claude-code-local' });
  }
  const file = join(dataDir, 'tides.md');
  writeFileSync(file, '# Tide review\n\nHigh water at dawn.\n');
  notesDoc = (
    (await (
      await post(`/workspaces/${harbor}/docs`, {
        docId: 'tides',
        type: 'markdown',
        sourceUrl: file,
        title: 'Tide review',
      })
    ).json()) as { docId: string }
  ).docId;
  call = await leadSession(socketDir, harbor, AGENT, workDir);
});

afterAll(async () => {
  for (const p of pages.splice(0)) p.close();
  await h.stop();
  for (const d of [dataDir, workDir, socketRoot]) rmSync(d, { recursive: true, force: true });
  resetOwnerIdentities();
});

describe('start_meeting — the lead starts the board’s meeting', () => {
  it('says not-here, and starts nothing, while no tab of the owner’s is in front of them', async () => {
    const r = await call('start_meeting', { workspaceId: harbor, docId: notesDoc });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ started: false, reason: 'not-here' });
    expect(await meetingOn(harbor)).toBeNull();
    // Asked for a new notes doc, a refused start leaves none behind.
    const docsBefore = [...(h.tasks.getWorkspace(harbor)?.docIds ?? [])];
    const fresh = await call('start_meeting', { workspaceId: harbor, title: 'Harborlight ebb' });
    expect(fresh.json, fresh.text).toMatchObject({ started: false, reason: 'not-here' });
    expect(h.tasks.getWorkspace(harbor)?.docIds).toEqual(docsBefore);
  }, 15_000);

  it('starts it recording in the tab they are attending to, into a new notes doc', async () => {
    await ownerTab(harbor, 'rec-harbor-back', false);
    await ownerTab(harbor, 'rec-harbor-front', true);
    // The server has seen the attended tab once a watch answers with a
    // landing, which names the person as the server stamped their socket.
    const auth = await bearer(AGENT_ID);
    const person = await waitFor(
      async () =>
        (
          (await (
            await post(`/workspaces/${harbor}/person/watch`, { agentId: AGENT_ID }, auth)
          ).json()) as { landing: { person: { id: string; name: string } } | null }
        ).landing?.person,
      { describe: 'the server sees the attended tab' },
    );
    const r = await call('start_meeting', { workspaceId: harbor, title: 'Harborlight tide plan' });
    expect(r.json, r.text).toMatchObject({
      started: true,
      docTitle: 'Harborlight tide plan',
      recordingFor: person.name,
    });
    const m = await meetingOn(harbor);
    expect(m).toMatchObject({
      id: r.json?.meetingId,
      recorder: 'rec-harbor-front',
      docTitle: 'Harborlight tide plan',
      notes: 'new',
      source: 'mic',
      by: { id: person.id },
    });
    // The notes doc it made is on this board, as the chat's own Start makes one.
    expect(h.tasks.getWorkspace(harbor)?.docIds).toContain(m?.docId);
  }, 15_000);

  it('refuses a second start while one runs', async () => {
    const r = await call('start_meeting', { workspaceId: harbor, docId: notesDoc });
    expect(r.json).toMatchObject({ started: false, reason: 'meeting-running' });
    const docsBefore = [...(h.tasks.getWorkspace(harbor)?.docIds ?? [])];
    const fresh = await call('start_meeting', { workspaceId: harbor });
    expect(fresh.json, fresh.text).toMatchObject({ started: false, reason: 'meeting-running' });
    expect(h.tasks.getWorkspace(harbor)?.docIds).toEqual(docsBefore);
    await endMeeting(harbor);
  }, 15_000);

  it('records into a doc the lead names, under its own title', async () => {
    const r = await call('start_meeting', {
      workspaceId: harbor,
      docId: notesDoc,
      speakers: 'solo',
    });
    expect(r.json, r.text).toMatchObject({
      started: true,
      docId: notesDoc,
      docTitle: 'Tide review',
    });
    expect(await meetingOn(harbor)).toMatchObject({
      docId: notesDoc,
      notes: 'existing',
      recorder: 'rec-harbor-front',
    });
    await endMeeting(harbor);
  }, 15_000);

  it('refuses an agent that does not hold the board’s lead seat, and a caller with no token', async () => {
    await ownerTab(river, 'rec-river-front', true);
    const notLead = await post(
      `/workspaces/${river}/lead-chat/meeting/start`,
      { agentId: AGENT_ID, docId: notesDoc },
      await bearer(AGENT_ID),
    );
    expect(notLead.status).toBe(403);
    expect(((await notLead.json()) as { error: string }).error).toBe('not-lead');
    callerIs = null;
    const noToken = await post(`/workspaces/${harbor}/lead-chat/meeting/start`, {
      agentId: AGENT_ID,
      docId: notesDoc,
    });
    expect(noToken.status).toBe(401);
    expect(await meetingOn(river)).toBeNull();
    expect(await meetingOn(harbor)).toBeNull();
  }, 15_000);
});
