/**
 * Who may read the names on a meeting's calendar event.
 *
 * The owner, on their own page, sees every event running at that hour. Nobody
 * else does: an editor gets only an event tied to the meeting by its call, a
 * commenter and an agent are refused. Driven over the real routes, with an
 * invented calendar.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MeetingStore } from '../src/meetings.ts';
import {
  OWNER_HOST,
  type ShareProofServer,
  post,
  readJson,
  startShareProofServer,
} from './share-proof-harness.ts';

const EDITOR = 'alice@harborlight.example';
const COMMENTER = 'bob@harborlight.example';

/** A doc on the server's board, titled as the event is, with one meeting. */
async function recorded(s: ShareProofServer): Promise<{ list: string; path: string }> {
  const file = join(s.dataDir, 'standup.md');
  writeFileSync(file, '# Saltmarsh review\n');
  const body = { docId: 'standup', title: 'Saltmarsh review', sourceUrl: file };
  const { docId } = await readJson<{ docId: string }>(await s.local(`${s.scope}/docs`, post(body)));
  const store = new MeetingStore(s.dataDir);
  const meeting = store.start({ docId, engine: 'mock', sampleRate: 16_000, mode: 'solo' });
  if (!meeting) throw new Error('no meeting');
  meeting.stop();
  const list = `${s.scope}/docs/${docId}/meetings`;
  return { list, path: `${list}/${meeting.meetingId}/attendees` };
}

describe('the invited names of a meeting', () => {
  let s: ShareProofServer;
  let path = '';
  let list = '';

  beforeAll(async () => {
    const at = (min: number) => ({ dateTime: new Date(Date.now() + min * 60_000).toISOString() });
    s = await startShareProofServer('Harborlight', {
      ownerCalendar: {
        connected: () => true,
        between: async () => [
          {
            summary: 'Saltmarsh review',
            start: at(-5),
            end: at(25),
            attendees: [{ email: COMMENTER, displayName: 'Bob' }],
          },
        ],
      },
    });
    ({ list, path } = await recorded(s));
    s.handle.shareLinks.addToAudience(s.board, ['@harborlight.example'], 'Alice');
    for (const who of [EDITOR, COMMENTER]) expect(await s.join(who)).toBe(302);
    const role = `${s.scope}/members/${encodeURIComponent(COMMENTER)}/role`;
    expect((await s.local(role, post({ role: 'comment' }))).status).toBe(200);
    const mode = await s.local(`${s.scope}/roles-mode`, post({ mode: 'enforce' }));
    expect(mode.status).toBe(200);
  });

  afterAll(async () => {
    await s.stop();
  });

  it("are whole on the owner's own page, which sends no Origin on a read", async () => {
    const answer = await s.owner(path, {}, { 'sec-fetch-site': 'same-origin' });
    expect(await readJson<unknown>(answer)).toEqual({
      groups: [{ title: 'Saltmarsh review', names: ['Bob'] }],
    });
  });

  it('are only those of the call itself for anybody else, whatever the doc is titled', async () => {
    const elsewhere = { 'sec-fetch-site': 'same-site', origin: `https://other.${OWNER_HOST}` };
    for (const res of [
      await s.owner(path, {}, elsewhere),
      await s.owner(path, {}, {}),
      await s.visitor(EDITOR, path),
      await s.local(path),
      await s.local(path, { headers: { 'sec-fetch-site': 'same-origin' } }),
    ]) {
      expect(await readJson<unknown>(res)).toEqual({ groups: [] });
    }
  });

  it('are refused to a commenter and to an agent, named or on a token', async () => {
    const agent = { 'x-cw-agent': 'agent-riverbend' };
    const token = { authorization: 'Bearer at1.riverbend' };
    for (const res of [
      await s.visitor(COMMENTER, path),
      await s.local(path, { headers: agent }),
      await s.owner(path, { headers: agent }),
      await s.local(path, { headers: token }),
    ]) {
      expect([401, 403]).toContain(res.status);
      expect(await res.text()).not.toContain('Saltmarsh');
    }
  });

  it('are offered by the meeting list only where a calendar is connected', async () => {
    expect(await readJson<object>(await s.local(list))).toMatchObject({ calendar: true });
    const bare = await startShareProofServer('Riverbend');
    try {
      const { list: without } = await recorded(bare);
      const answer = await readJson<object>(await bare.local(without));
      expect(answer).toHaveProperty('meetings');
      expect(answer).not.toHaveProperty('calendar');
    } finally {
      await bare.stop();
    }
  });
});
