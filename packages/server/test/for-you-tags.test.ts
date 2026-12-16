/**
 * Tags and "For you", end to end on a real server (the tags design, part 1):
 *
 *  - a tag picked from a composer's @ list is stored on the comment, and an
 *    id that is nobody on the board is dropped while the comment still posts;
 *  - a tagged agent is woken even when it is neither the lead nor a watcher;
 *  - every review item has one assignee, a person or @all; an @all item is in
 *    every human member's For you until one of them answers it; an item filed
 *    with no assignee — every item that existed before this — reads as @all;
 *  - a tag and a reply reach the person's For you, and leave as designed:
 *    opening the thread clears its tag for that reader alone, every open
 *    page hears it, and a newer comment brings the tag back.
 *
 * Alice and Bob are board members proving themselves with Access tokens on
 * the share host (`share-proof-harness.ts`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { TEAM_ADDRESSEE, emailIdentityId } from '@claude-workspaces/core';
import { LEAD } from './doc-activity-stall-harness.ts';
import {
  SHARE_HOST,
  type ShareProofServer,
  post,
  readJson,
  startShareProofServer,
} from './share-proof-harness.ts';
import { listenFrames } from './sse-frames.ts';
import { waitFor } from './wait-for.ts';

const ALICE = 'alice@harborlight.example';
const BOB = 'bob@riverbend.example';
const OWNER = { id: 'known-owner', name: 'Saltmarsh', kind: 'known' };
const HELPER = { id: 'agent-riverbend-helper', name: 'Riverbend Helper', kind: 'agent' };
const aliceId = emailIdentityId(ALICE);
const bobId = emailIdentityId(BOB);

interface ForYouRead {
  items: Array<{ threadId?: string; review?: { assignee?: { id: string } } }>;
  forYou?: { viewer: { id: string }; rows: Array<{ kind: string; threadId: string; team?: true }> };
}

describe('tags and For you', () => {
  let s: ShareProofServer;
  let taskId = '';
  const threads = () => `${s.scope}/docs/task:${taskId}/threads`;
  const ask = (headline: string, extra: Record<string, unknown> = {}) => ({
    review_type: 'question',
    headline,
    detail: 'The Harborlight intake form needs a default; say which and why.',
    ...extra,
  });
  const threadIdOf = async (res: Response) => {
    expect(res.status).toBe(200);
    return (await readJson<{ thread: { id: string } }>(res)).thread.id;
  };
  const forYou = async (email: string) =>
    readJson<ForYouRead>(await s.visitor(email, `${s.scope}/review-items`));
  const asked = (r: ForYouRead, threadId: string) => r.items.some((i) => i.threadId === threadId);
  const rowOf = (r: ForYouRead, threadId: string) =>
    r.forYou?.rows.find((row) => row.threadId === threadId);

  beforeAll(async () => {
    s = await startShareProofServer('Harborlight tags');
    s.handle.shareLinks.addToAudience(s.board, [ALICE, BOB], 'Saltmarsh');
    expect(await s.join(ALICE)).toBe(302);
    expect(await s.join(BOB)).toBe(302);
    // A member is on the roster once they have signed in and made a request.
    for (const who of [ALICE, BOB]) await s.visitor(who, `${s.scope}/review-items`);
    for (const agent of [LEAD, HELPER]) {
      await readJson(
        await s.local(
          `${s.scope}/agents`,
          post({ agentId: agent.id, agentName: agent.name, runtime: 'claude-code-local' }),
        ),
      );
    }
    s.handle.tasks.setLeadAgent(s.board, LEAD.id, { actor: OWNER });
    taskId = (
      await readJson<{ task: { id: string } }>(
        await s.local(
          `${s.scope}/tasks`,
          post({
            title: 'Harborlight intake form',
            body: 'Agent can file the intake form so that the first clinic can start.',
            author: LEAD,
          }),
        ),
      )
    ).task.id;
  });

  afterAll(async () => {
    await s.stop();
  });

  it('offers the @ list: the owner, members, attached agents with the lead marked, and the team', async () => {
    const read = await readJson<{
      targets: Array<{ id: string; kind: string; lead?: true }>;
    }>(await s.visitor(BOB, `${s.scope}/mentions`));
    const ids = read.targets.map((t) => t.id);
    expect(ids).toContain(aliceId);
    // The reader is not offered to themself.
    expect(ids).not.toContain(bobId);
    expect(ids).toContain(HELPER.id);
    expect(read.targets.find((t) => t.id === LEAD.id)?.lead).toBe(true);
    expect(read.targets.at(-1)).toEqual(TEAM_ADDRESSEE);
    expect(ids).not.toContain(emailIdentityId('saltmarsh@nowhere.example'));
  });

  it('stores a tag picked from the @ list and drops an id that is nobody on the board', async () => {
    const stranger = emailIdentityId('saltmarsh@nowhere.example');
    const res = await s.visitor(
      ALICE,
      threads(),
      post({
        text: '@Bob can you check the country list?',
        anchor: { kind: 'subject' },
        mentions: [bobId, stranger, 'all'],
      }),
    );
    const id = await threadIdOf(res);
    const read = await readJson<{ thread: { comments: Array<{ addressedTo?: unknown }> } }>(
      await s.local(`${threads()}/${id}`),
    );
    expect(read.thread.comments[0]?.addressedTo).toEqual([
      { id: bobId, kind: 'person', name: expect.any(String) },
      TEAM_ADDRESSEE,
    ]);
  });

  it('wakes a tagged agent that is neither the lead nor a watcher, and not the lead', async () => {
    const id = await threadIdOf(
      await s.visitor(
        ALICE,
        threads(),
        post({
          text: '@Riverbend Helper take this',
          anchor: { kind: 'subject' },
          mentions: [HELPER.id],
        }),
      ),
    );
    const rows = s.handle.tasks.listQueuedComments(s.board).filter((r) => r.threadId === id);
    expect(rows.map((r) => r.agentId)).toEqual([HELPER.id]);
  });

  it('a tag of a person, or of @all, reaches the agents exactly as an untagged comment does', async () => {
    const post_ = async (text: string, mentions?: string[]) =>
      threadIdOf(
        await s.visitor(
          BOB,
          threads(),
          post({ text, anchor: { kind: 'subject' }, ...(mentions ? { mentions } : {}) }),
        ),
      );
    const plain = await post_('Check the export totals.');
    const toAlice = await post_('@Alice check this', [aliceId]);
    const toAll = await post_('@all check this', ['all']);
    const agentsOf = (id: string) =>
      s.handle.tasks
        .listQueuedComments(s.board)
        .filter((r) => r.threadId === id)
        .map((r) => r.agentId)
        .sort();
    expect(agentsOf(plain).length).toBeGreaterThan(0);
    expect(agentsOf(toAlice)).toEqual(agentsOf(plain));
    expect(agentsOf(toAll)).toEqual(agentsOf(plain));
  });

  it("a review item for Bob is in his For you and not in Alice's", async () => {
    const id = await threadIdOf(
      await s.local(
        threads(),
        post({
          text: 'Bob, which country?',
          anchor: { kind: 'subject' },
          author: LEAD,
          review: ask('Pick the intake form default country', { assignee: BOB }),
        }),
      ),
    );
    const bob = await forYou(BOB);
    expect(asked(bob, id)).toBe(true);
    expect(bob.items.find((i) => i.threadId === id)?.review?.assignee?.id).toBe(bobId);
    expect(asked(await forYou(ALICE), id)).toBe(false);
    // The brief over each list agrees with it: Bob's ask is queued for Bob only.
    const brief = async (email: string) =>
      (
        await readJson<{ brief: { markdown: string } }>(
          await s.visitor(email, `${s.scope}/home?format=json`),
        )
      ).brief.markdown;
    expect(await brief(BOB)).toContain('What needs your review is queued below.');
    expect(await brief(ALICE)).toContain('Nothing is queued for your review right now.');
  });

  it('refuses an assignee who is an agent or nobody on the board', async () => {
    for (const assignee of [HELPER.id, 'saltmarsh@nowhere.example']) {
      const res = await s.local(
        threads(),
        post({
          text: 'Who answers?',
          anchor: { kind: 'subject' },
          author: LEAD,
          review: ask('Pick the clinic hours', { assignee }),
        }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'bad_assignee' });
    }
  });

  it("an @all item is in every member's For you until one answers; an item with no assignee is @all", async () => {
    const teamRes = await readJson<{ thread: { id: string; comments: Array<{ id: string }> } }>(
      await s.local(
        threads(),
        post({
          text: 'Anyone: which hours?',
          anchor: { kind: 'subject' },
          author: LEAD,
          review: ask('Pick the clinic opening hours', { assignee: 'all' }),
        }),
      ),
    );
    const team = teamRes.thread.id;
    // Filed the way every item before assignees existed was: no assignee.
    const legacy = await threadIdOf(
      await s.local(
        threads(),
        post({
          text: 'Which signup copy?',
          anchor: { kind: 'subject' },
          author: LEAD,
          review: ask('Pick the Riverbend signup copy'),
        }),
      ),
    );
    const stored = await readJson<{
      thread: { comments: Array<{ review?: { assignee?: unknown } }> };
    }>(await s.local(`${threads()}/${legacy}`));
    expect(stored.thread.comments[0]?.review?.assignee).toBeUndefined();
    for (const who of [ALICE, BOB]) {
      const r = await forYou(who);
      expect(asked(r, team)).toBe(true);
      expect(asked(r, legacy)).toBe(true);
    }
    // Bob answers the @all item: it leaves Alice's For you too.
    const answer = await s.visitor(BOB, `${threads()}/${team}/answer`, {
      ...post({ text: 'Eight to six on weekdays.', commentId: teamRes.thread.comments[0]?.id }),
      // From Bob's own page on the share host: a person's answer counts
      // only from that person's own browser (`answer-proof.ts`).
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
        origin: `https://${SHARE_HOST}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(answer.status).toBe(200);
    expect(asked(await forYou(ALICE), team)).toBe(false);
    expect(asked(await forYou(BOB), team)).toBe(false);
  });

  it('opening a tag clears it for its reader alone, on every open page, until somebody writes again', async () => {
    const SSE = { headers: { accept: 'text/event-stream' } };
    const page = listenFrames(await s.local(`${s.scope}/events:stream`, SSE));
    const agent = listenFrames(
      await s.local(`${s.scope}/events:stream?agentId=${encodeURIComponent(LEAD.id)}`, SSE),
    );
    try {
      const id = await threadIdOf(
        await s.local(
          threads(),
          post({
            text: '@Alice @Bob the hours page wraps',
            anchor: { kind: 'subject' },
            // A person's tag: an agent's makes no For you row.
            author: OWNER,
            mentions: [aliceId, bobId],
          }),
        ),
      );
      expect(rowOf(await forYou(ALICE), id)).toMatchObject({ kind: 'tag' });
      expect(rowOf(await forYou(BOB), id)).toMatchObject({ kind: 'tag' });
      // Positive control: the page stream is live before the mark.
      await waitFor(() => page.frames.some((f) => f.event === 'thread.created'), {
        describe: 'the new thread on the page stream',
      });
      const seen = await s.visitor(
        ALICE,
        `${s.scope}/home/seen`,
        post({ docId: `task:${taskId}`, threadId: id }),
      );
      expect(seen.status).toBe(200);
      expect(rowOf(await forYou(ALICE), id)).toBeUndefined();
      // Bob's copy is his own, and stays until he opens it.
      expect(rowOf(await forYou(BOB), id)).toMatchObject({ kind: 'tag' });
      // A page already open hears the mark and re-reads; it names nobody.
      const frame = await waitFor(() => page.frames.find((f) => f.event === 'thread.seen'), {
        describe: 'thread.seen on the open page',
      });
      expect(JSON.stringify(frame)).not.toContain(aliceId);
      expect(JSON.stringify(frame)).not.toContain(id);
      expect(agent.frames.some((f) => f.event === 'thread.seen')).toBe(false);
      // A newer comment brings Alice's tag back.
      const res = await s.visitor(BOB, `${threads()}/${id}/comments`, post({ text: 'Mine too.' }));
      expect(res.status).toBe(200);
      expect(rowOf(await forYou(ALICE), id)).toMatchObject({ kind: 'tag' });
      // Replying ends it for good.
      expect(
        (await s.visitor(ALICE, `${threads()}/${id}/comments`, post({ text: 'Fixing it.' })))
          .status,
      ).toBe(200);
      expect(rowOf(await forYou(ALICE), id)).toBeUndefined();
      // An open that takes no row off sends nothing; Bob's, which takes his
      // tag off, sends the next frame. The stream is ordered, so exactly two
      // frames means Alice's second open sent none.
      const mark = (who: string) =>
        s.visitor(who, `${s.scope}/home/seen`, post({ docId: `task:${taskId}`, threadId: id }));
      expect((await mark(ALICE)).status).toBe(200);
      expect((await mark(BOB)).status).toBe(200);
      expect(rowOf(await forYou(BOB), id)).toBeUndefined();
      const seenFrames = () => page.frames.filter((f) => f.event === 'thread.seen').length;
      await waitFor(() => (seenFrames() >= 2 ? true : undefined), {
        describe: "Bob's thread.seen",
      });
      expect(seenFrames()).toBe(2);
    } finally {
      await page.stop();
      await agent.stop();
    }
  });

  it('a reply row leaves when its reader opens the thread', async () => {
    const id = await threadIdOf(
      await s.visitor(
        BOB,
        threads(),
        post({ text: 'The footer overlaps', anchor: { kind: 'subject' } }),
      ),
    );
    expect(
      (await s.visitor(ALICE, `${threads()}/${id}/comments`, post({ text: 'Looking.' }))).status,
    ).toBe(200);
    expect(rowOf(await forYou(BOB), id)).toMatchObject({ kind: 'reply' });
    await s.visitor(BOB, `${s.scope}/home/seen`, post({ docId: `task:${taskId}`, threadId: id }));
    expect(rowOf(await forYou(BOB), id)).toBeUndefined();
  });

  it('a team tag stays for each member until that member opens it', async () => {
    const id = await threadIdOf(
      await s.local(
        threads(),
        post({
          text: '@all the launch moved',
          anchor: { kind: 'subject' },
          author: OWNER,
          to: ['all'],
        }),
      ),
    );
    expect(rowOf(await forYou(ALICE), id)).toMatchObject({ kind: 'tag', team: true });
    await s.visitor(ALICE, `${s.scope}/home/seen`, post({ docId: `task:${taskId}`, threadId: id }));
    expect(rowOf(await forYou(ALICE), id)).toBeUndefined();
    expect(rowOf(await forYou(BOB), id)).toMatchObject({ kind: 'tag', team: true });
  });

  it('marks only a thread on this board, and only for a signed-in person', async () => {
    const other = await s.visitor(
      ALICE,
      `${s.scope}/home/seen`,
      post({ docId: 'd-elsewhere', threadId: 'x' }),
    );
    expect(other.status).toBe(404);
    const nobody = await s.local(
      `${s.scope}/home/seen`,
      post({ docId: `task:${taskId}`, threadId: 'x' }),
    );
    expect(nobody.status).toBe(403);
  });
});
