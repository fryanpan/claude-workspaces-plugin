/**
 * A meeting turn that calls the board's lead by name reaches the lead, and
 * the lead's answer joins the meeting, through the REAL server with the
 * owner proven the way prod proves them.
 *
 * In a 4 Nov meeting an ask to "Claude" and two asks to "Team Lead" by name
 * got no answer. A turn opening with "Claude", "Team Lead" or the lead's own
 * name is the lead's; the room's line is kept in the meeting either way, so
 * the note-taker still has it.
 *
 * While one voice has been heard the note-taker carries out a request about
 * the notes themselves ("Claude, add a heading called Risks"), so the lead is
 * sent the rest of the turn, or nothing when that was all it asked
 * (`leadPartOf`, `notes-solo-asks.ts`). Every name is a house fixture name.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeadChatMeeting } from '@claude-workspaces/core/lead-chat';
import { agentStream } from './agent-voice-stream.ts';
import {
  type ShareProofServer,
  post,
  readJson,
  startShareProofServer,
} from './share-proof-harness.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

const BRYAN = { id: 'known-bryan', name: 'Bryan', kind: 'known' };
const LEAD = 'harborlight-lead';

describe('a meeting turn that names the lead', () => {
  let s: ShareProofServer;
  let docId = '';
  const dir = mkdtempSync(join(tmpdir(), 'cw-named-ask-'));
  let lead: Awaited<ReturnType<typeof agentStream>>;
  let callerIs: string | null = null;
  let live: string | null = null;
  const path = () => `${s.scope}/lead-chat/meeting`;
  const asOwner = (body: Record<string, unknown>) =>
    s.owner(path(), post({ author: BRYAN, ...body }));

  async function startMeeting(speakers: 'solo' | 'conversation'): Promise<LeadChatMeeting> {
    // A case that failed mid-way left its meeting running; end it first.
    if (live) await asOwner({ action: 'end', id: live });
    const res = await asOwner({
      action: 'start',
      docId,
      docTitle: 'Riverbend sync',
      notes: 'existing',
      source: 'mic',
      speakers,
      recorder: `rec-${speakers}`,
    });
    const m = (await readJson<{ meeting: LeadChatMeeting }>(res)).meeting;
    live = m.id;
    return m;
  }
  async function line(
    m: LeadChatMeeting,
    turn: number,
    text: string,
    who = 'Speaker A',
  ): Promise<string | undefined> {
    const res = await asOwner({ action: 'line', id: m.id, turn, who, text });
    return (await readJson<{ message?: string }>(res)).message;
  }
  const heard = (text: string) => lead.voice.filter((v) => v.transcript === text).length;
  async function say(text: string) {
    callerIs = LEAD;
    const minted = await readJson<{ token: string }>(await s.local(`/api/agents/${LEAD}/token`));
    return s.local(`${s.scope}/lead-chat/meeting/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${minted.token}` },
      body: JSON.stringify({ agentId: LEAD, text }),
    });
  }

  beforeAll(async () => {
    s = await startShareProofServer('Harborlight', {
      identifyAgentCaller: async () => ({ ok: true, agentId: callerIs, via: 'session' }),
    });
    s.handle.tasks.attachAgent(s.board, {
      agentId: LEAD,
      agentName: 'Harborlight Lead',
      runtime: 'claude-code-local',
    });
    s.handle.tasks.setLeadAgent(s.board, LEAD, { actor: BRYAN });
    const notes = join(dir, 'riverbend-sync.md');
    writeFileSync(notes, '# Riverbend sync\n');
    const made = await readJson<{ docId: string }>(
      await s.local(
        `${s.scope}/docs`,
        post({ docId: 'riverbend-sync', sourceUrl: notes, title: 'Riverbend sync' }),
      ),
    );
    docId = made.docId;
    lead = await agentStream(`http://127.0.0.1:${s.handle.port}`, s.board, LEAD);
  });

  afterAll(async () => {
    lead?.close();
    await s.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('hands the lead "Claude, …", "Team Lead, …" and its own name, and its answer joins the meeting', async () => {
    const m = await startMeeting('conversation');
    const claude = 'Claude, can you add some notes to the meeting too?';
    const team = 'Team Lead, what is left on the Riverbend task?';
    const named = 'Harborlight Lead can you price the Saltmarsh slipway?';
    const talk = 'The team lead role rotates every month.';
    const about = 'Harborlight Lead will be out on Friday.';
    // With two voices heard every named ask is the lead's, a notes request too.
    const furniture = 'Claude, add a heading called Ferry.';
    expect(await line(m, 1, claude)).toBeDefined();
    expect(await line(m, 2, team, 'Speaker B')).toBeDefined();
    expect(await line(m, 3, named)).toBeDefined();
    expect(await line(m, 4, furniture, 'Speaker B')).toBeDefined();
    // A mention of a lead, or the lead talked about, is the room talking.
    expect(await line(m, 5, talk)).toBeUndefined();
    expect(await line(m, 6, about)).toBeUndefined();
    await waitFor(() => [claude, team, named, furniture].every((t) => heard(t) > 0), {
      describe: 'the lead got all four asks',
    });
    expect(heard(talk)).toBe(0);
    expect(heard(about)).toBe(0);

    // The lead answers into the meeting, and the room's lines stay in it.
    const res = await say('Two steps are left on Riverbend.');
    expect(await readJson<{ said: boolean }>(res)).toMatchObject({ said: true });
    const joined = await readJson<{ meeting: LeadChatMeeting }>(
      await asOwner({ action: 'join', id: m.id }),
    );
    const texts = joined.meeting.lines.map((l) => l.text);
    expect(texts).toEqual(expect.arrayContaining([claude, team, named, talk, about]));
    expect(joined.meeting.lines.find((l) => l.lead)?.text).toBe('Two steps are left on Riverbend.');
    expect((await asOwner({ action: 'end', id: m.id })).status).toBe(200);
  });

  it('with one voice, leaves a request about the notes to the note-taker and sends the lead the rest', async () => {
    const m = await startMeeting('solo');
    const furniture = 'Claude, add a heading called Risks.';
    const byName = 'Harborlight Lead, add a heading called Permits.';
    const both = 'Claude, add a heading called Fence, and file a task to price the fence.';
    const other = 'Claude, file a task for the ferry. Also add a heading called Ferry.';
    const work = 'Team Lead, what did Riverbend decide?';
    expect(await line(m, 1, furniture)).toBeUndefined();
    expect(await line(m, 2, byName)).toBeUndefined();
    expect(await line(m, 3, both)).toBeDefined();
    expect(await line(m, 4, other)).toBeDefined();
    expect(await line(m, 5, work)).toBeDefined();
    // The last ask arriving is the positive control for the absences.
    await waitFor(() => heard(work) > 0, { describe: 'the lead got the last ask' });
    // Each half of a mixed turn goes to one side: the task to the lead, the
    // heading to the note-taker.
    expect(heard('file a task to price the fence.')).toBe(1);
    expect(heard('Claude, file a task for the ferry.')).toBe(1);
    for (const t of [furniture, byName, both, other]) expect(heard(t)).toBe(0);
    expect((await asOwner({ action: 'end', id: m.id })).status).toBe(200);
  });
});
