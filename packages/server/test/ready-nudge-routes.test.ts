/**
 * The wake, end to end: a real board, a real attached lead holding a real
 * stream, and the server's own interval pass.
 *
 * The unit tests next door pin the frugality rules against a fake world.
 * What they cannot see is whether the wake is wired to anything — whether
 * the ready set the server computes is the one the board would draw, whether
 * the frame is ADDRESSED (a browser tab on the same channel must not receive
 * it), and whether `decision.answered` reaches the nudger at all. Every one
 * of those can be perfect in isolation while the feature delivers nothing,
 * which is the failure mode this file exists for.
 *
 * All fixtures are synthetic — invented names in the alice@partner.example
 * register. The repo is public.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { READY_IDLE_EVENT, REVIEW_ANSWERED_EVENT } from '../src/ready-nudge.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { seedGoalsOverHttp } from './goal-seed.ts';
import { signedInPerson } from './signed-in-person.ts';
import { type Frame, listenFrames, streamMarkers, waitForFrames } from './sse-frames.ts';

/** Alice, signed in on the board page: replaced with the signed identity at boot. */
let PERSON: { id: string; name: string; kind?: string; color?: string } = {
  id: '',
  name: 'Alice',
};
/** The proof headers each signed-in person sends, keyed by author id. */
const PROOF = new Map<string, Record<string, string>>();
const proofFor = (body: unknown): Record<string, string> =>
  PROOF.get((body as { author?: { id?: string } } | undefined)?.author?.id ?? '') ?? {};
const LEAD = { id: 'agent-cartographer', name: 'Cartographer', kind: 'agent' };

/** Every nudge pass runs to its end inside the call, so a marker sent after one
 *  is behind any wake that pass sent. */
const markers = streamMarkers();

describe('the board wakes its lead over the wire', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;

  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...proofFor(body) },
      body: JSON.stringify(body),
    });
  /** Fail with the server's own words rather than with `undefined` three
   *  lines later — a setup that quietly 400s is how a wake test passes by
   *  never having a board to wake. */
  const jj = async <T>(res: Response): Promise<T> => {
    expect(res.ok, `${res.status} ${await res.clone().text()}`).toBe(true);
    return res.json() as Promise<T>;
  };

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'ready-nudge-'));
    // A zero-length idle window: every ready board is idle the moment it is
    // read. The wall-clock gap is the one input a test cannot wait out, and
    // the arming rules — which are what actually keep this quiet — are
    // unaffected by the window's size.
    handle = createServer({
      port: 0,
      dataDir,
      readyNudgeIdleMs: 0,
      observeBus: markers.observeBus,
    });
    base = `http://127.0.0.1:${handle.port}`;
    const personSigned = signedInPerson(handle, dataDir, base, {
      email: 'alice@harborlight.example',
      name: 'Alice',
    });
    PERSON = personSigned.user;
    PROOF.set(personSigned.user.id, personSigned.headers);
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** A board with one ready, agent-owned todo, led by an attached agent that
   *  is holding its stream — the shape a real session presents. */
  async function boardWithReadyWork(): Promise<{
    workspaceId: string;
    taskId: string;
    lead: ReturnType<typeof listenFrames>;
    tab: ReturnType<typeof listenFrames>;
  }> {
    const { workspace } = await jj<{ workspace: { id: string; leadAgentId?: string } }>(
      await post('/workspaces', { name: 'search-revamp', leadAgentId: LEAD.id }),
    );
    const workspaceId = workspace.id;
    expect(workspace.leadAgentId).toBe(LEAD.id);
    await jj(
      await post(`/workspaces/${workspaceId}/agents`, {
        agentId: LEAD.id,
        runtime: 'claude-code-local',
      }),
    );

    const leadRes = await fetch(
      `${base}/workspaces/${workspaceId}/events:stream?agentId=${encodeURIComponent(LEAD.id)}`,
      { headers: { accept: 'text/event-stream' } },
    );
    // A browser tab on the same channel. Nothing addressed may reach it.
    const tabRes = await fetch(`${base}/workspaces/${workspaceId}/events:stream`, {
      headers: { accept: 'text/event-stream' },
    });
    const lead = listenFrames(leadRes);
    const tab = listenFrames(tabRes);

    // Created AFTER both streams are open, deliberately: the broadcast
    // `task.created` is the positive control for the tab. Without one, "the
    // tab did not receive the wake" would also be satisfied by a tab that
    // was never on the channel at all.
    const { task } = await jj<{ task: { id: string; assignee: string } }>(
      await post(`/workspaces/${workspaceId}/tasks`, {
        title: 'Rank results by recency',
        body: 'Agent can rerank the result list so that fresh pages surface.',
        assignee: LEAD.name,
        assigneeKind: 'agent',
        author: LEAD,
      }),
    );
    // Vetted, because the lead FILED it and an agent's own row starts in
    // `triage` — which no dispatch read returns, so an unvetted row is not
    // ready work and correctly produces no wake.
    //
    // Vetted BY THE LEAD, and that is load-bearing for this whole file: a
    // PERSON moving a row to `todo` now wakes the lead in that tick, with no
    // window (`personQueuedTask`). That is a different event from the timed
    // pass every test below is about, and letting it fire here would put a
    // frame on the stream before the test had done anything. An agent's
    // identical move deliberately fires nothing, so the board these helpers
    // hand back is one whose only wake can come from the tick — which also
    // makes every test in this file a standing control for that rule. The
    // person's path is `ready-nudge-person-queued.test.ts`.
    await post(`/workspaces/${workspaceId}/tasks/${task.id}/transition`, {
      to: 'todo',
      author: LEAD,
      workspaceId,
    });
    await markers.before(lead);
    await markers.before(tab);
    return { workspaceId, taskId: task.id, lead, tab };
  }

  const nudges = (frames: Frame[], event: string) => frames.filter((f) => f.event === event);

  /**
   * A second row on the same board that IS ready — the positive control every
   * suppression test below carries with it.
   *
   * A gate that suppressed every row would satisfy "the held row was not
   * named" perfectly, so each test proves the same pass that stayed silent
   * about the held row still names an unheld one, and still reports what it
   * held. Filed AND vetted by the lead: an
   * agent's own row starts in `triage`, which no dispatch read returns, and
   * the vetting move is the lead's for the reason `boardWithReadyWork` gives
   * — a person's move to `todo` is an immediate wake of its own, and these
   * tests are about the timed pass.
   */
  async function addReadyRow(workspaceId: string, title: string): Promise<string> {
    const { task } = await jj<{ task: { id: string } }>(
      await post(`/workspaces/${workspaceId}/tasks`, {
        title,
        body: `Agent can ${title.toLowerCase()} so that the queue keeps moving.`,
        assignee: LEAD.name,
        assigneeKind: 'agent',
        author: LEAD,
      }),
    );
    await jj(
      await post(`/workspaces/${workspaceId}/tasks/${task.id}/transition`, {
        to: 'todo',
        author: LEAD,
        workspaceId,
      }),
    );
    return task.id;
  }

  /**
   * The gate, over real rows on a real board.
   *
   * The unit tests next door pin each condition against a fake world. What
   * they cannot see is whether a REAL row in that state reaches the gate
   * looking the way the gate expects — whether an `assignee: 'human'` row
   * resolves to a person through the roster, whether a `needs: 'decision'`
   * ticket arrives carrying an open review item, whether a corrupt `reviews`
   * entry is a state the store can actually be in. Every one of those can be
   * right in isolation while the wake still names a row waiting on Bryan.
   */
  describe('a held row is not a stalled row', () => {
    /** Assert the pass stayed silent about the board, then that the SAME rule
     *  still fires for a row that is genuinely free. */
    async function expectHeldThenReady(
      ctx: { workspaceId: string; lead: ReturnType<typeof listenFrames> },
      expectHeld: Record<string, number>,
    ): Promise<Frame> {
      handle.nudgeReadyWork();
      await markers.before(ctx.lead);
      // Named, not counted: a bare length says "1 !== 0" and leaves the next
      // reader to work out WHICH row the gate let through, which is the only
      // fact the failure is about.
      expect(
        nudges(ctx.lead.frames, READY_IDLE_EVENT).map((f) => f.data?.taskId),
        'a held row was named as ready work',
      ).toEqual([]);

      const freeId = await addReadyRow(ctx.workspaceId, 'Cache the facet counts');
      await markers.before(ctx.lead);
      handle.nudgeReadyWork();
      const got = await waitForFrames(ctx.lead.frames, READY_IDLE_EVENT, 1);

      expect(got).toHaveLength(1);
      expect(got[0]?.data?.taskId).toBe(freeId);
      expect(got[0]?.data?.readyCount).toBe(1);
      // The denominator: two rows examined, one named, one held — and the
      // frame says which. Without it "1 task is ready" reads identically on a
      // board with one row and on a board whose other rows all want Bryan.
      expect(got[0]?.data?.consideredCount).toBe(2);
      expect(got[0]?.data?.held).toEqual(expectHeld);
      return got[0] as Frame;
    }

    it('leaves a row owned by a person alone, and still names an agent-owned one', async () => {
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${taskId}/assignee`, {
          assignee: 'human',
          author: PERSON,
          workspaceId,
        }),
      );
      await markers.before(lead);

      await expectHeldThenReady({ workspaceId, lead }, { 'awaiting-person': 1 });

      await lead.stop();
      await tab.stop();
    });

    it('leaves a row with an unanswered decision on it alone', async () => {
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      // The false alarm this whole change exists to remove, in three lines:
      // the agent raised a question, is waiting on Bryan for it, and the row
      // is still `todo`, still agent-owned, still unblocked — so every signal
      // the old wake read said "nobody has picked this up".
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${taskId}/review-items`, {
          author: LEAD,
          workspaceId,
          review: {
            shape: 'decision',
            headline: 'Rank by recency or by dwell time?',
            options: [
              { id: 'o-recency', label: 'Recency' },
              { id: 'o-dwell', label: 'Dwell time' },
            ],
          },
        }),
      );
      await markers.before(lead);

      await expectHeldThenReady({ workspaceId, lead }, { 'awaiting-answer': 1 });

      await lead.stop();
      await tab.stop();
    });

    it('leaves a row alone when its only ask is a comment on the ticket', async () => {
      // The SAME hold, through the other supported door. There are two ways
      // to ask a person on a ticket — the review item above, and a comment on
      // the ticket's own body doc carrying a review payload, which is what
      // `create_thread(docId: 'task:<id>', review)` writes. The gate read only
      // the first, so four rows on the real board sat with an open question on
      // them and produced an idle nudge every pass: the wake said "nobody has
      // picked this up" about work that was waiting on Bryan.
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      await jj(
        await post(
          `/workspaces/${workspaceId}/docs/${encodeURIComponent(`task:${taskId}`)}/threads`,
          {
            author: LEAD,
            workspaceId,
            text: 'Which way should the ranking go?',
            anchor: { kind: 'subject' },
            review: {
              shape: 'decision',
              headline: 'Rank by recency or by dwell time?',
              options: [
                { id: 'o-recency', label: 'Recency' },
                { id: 'o-dwell', label: 'Dwell time' },
              ],
            },
          },
        ),
      );
      await markers.before(lead);

      await expectHeldThenReady({ workspaceId, lead }, { 'awaiting-answer': 1 });

      await lead.stop();
      await tab.stop();
    });

    it('takes the row back once the question has an answer', async () => {
      // The other direction, which is what makes the suppression a HOLD rather
      // than a disappearance: the row returns to the queue on its own when the
      // thing it was waiting for arrives, with nothing to remember to clear.
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      const { item } = await jj<{ item: { id: string } }>(
        await post(`/workspaces/${workspaceId}/tasks/${taskId}/review-items`, {
          author: LEAD,
          workspaceId,
          review: {
            shape: 'decision',
            headline: 'Rank by recency or by dwell time?',
            options: [
              { id: 'o-recency', label: 'Recency' },
              { id: 'o-dwell', label: 'Dwell time' },
            ],
          },
        }),
      );
      await markers.before(lead);
      handle.nudgeReadyWork();
      await markers.before(lead);
      expect(nudges(lead.frames, READY_IDLE_EVENT)).toHaveLength(0);

      await jj(
        await post(
          `/workspaces/${workspaceId}/tasks/${taskId}/review-items/${encodeURIComponent(item.id)}/answer`,
          {
            text: 'Recency. Dwell time is the follow-up.',
            author: PERSON,
          },
        ),
      );
      await markers.before(lead);

      // The answer does NOT produce an idle nudge of its own, and that is the
      // existing frugality rule rather than the gate still holding the row:
      // `reviewAnswered` woke the lead about this very row a moment ago and
      // spends the board's arming so a second frame cannot follow it over the
      // same fact. So the row rejoining the queue is proven on the next pass
      // the board earns — here, when a sibling row arrives.
      const freeId = await addReadyRow(workspaceId, 'Cache the facet counts');
      await markers.before(lead);
      handle.nudgeReadyWork();
      const got = await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);

      expect(got).toHaveLength(1);
      // Two ready rows, nothing held: the answered row is back in the queue
      // alongside the new one, and it leads because it is older.
      expect(got[0]?.data?.readyCount).toBe(2);
      expect(got[0]?.data?.consideredCount).toBe(2);
      expect(got[0]?.data?.taskId).toBe(taskId);
      expect(got[0]?.data?.held).toBeUndefined();
      expect(freeId).not.toBe(taskId);

      await lead.stop();
      await tab.stop();
    });

    it('leaves a row behind an open enforced dependency alone', async () => {
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      const blockerId = await addReadyRow(workspaceId, 'Rebuild the index');
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${taskId}/after`, {
          after: [blockerId],
          afterEnforce: [blockerId],
          author: PERSON,
        }),
      );
      await markers.before(lead);

      handle.nudgeReadyWork();
      const got = await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);

      // The blocker itself is free work, so the pass is not silent — it names
      // the row that can actually be started and reports the one it held.
      expect(got).toHaveLength(1);
      expect(got[0]?.data?.taskId).toBe(blockerId);
      expect(got[0]?.data?.readyCount).toBe(1);
      expect(got[0]?.data?.consideredCount).toBe(2);
      expect(got[0]?.data?.held).toEqual({ blocked: 1 });

      await lead.stop();
      await tab.stop();
    });
  });

  /**
   * "I could not read this row" must not arrive as "there was nothing here".
   *
   * A corrupt entry in a task's `reviews` array is a real state — the store
   * reads rows through `readTaskReviewItem`, which DROPS one that does not
   * parse rather than throwing, so a ticket whose questions are unreadable
   * answers "no open questions" byte-identically to a ticket that has none.
   * Every other reader is right to prefer a short list to an exception inside
   * a card. This one acts on the answer, and would wake somebody about a row
   * that may well be blocked on Bryan.
   */
  describe('a row it could not evaluate is reported, not swallowed', () => {
    it('withholds the row, says so on the frame, and still names a readable one', async () => {
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      const freeId = await addReadyRow(workspaceId, 'Cache the facet counts');
      // Written straight onto the stored row: this is the shape a half-written
      // sidecar leaves behind, and there is no route that produces it on
      // purpose — which is exactly why nothing downstream had ever seen it.
      const corrupt = handle.tasks.getTask(taskId) as { reviews?: unknown[] };
      corrupt.reviews = [{ id: 42, review: { shape: 'decision' } }];
      await markers.before(lead);

      handle.nudgeReadyWork();
      const got = await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);

      expect(got).toHaveLength(1);
      // The readable row is still named — one unreadable row must not turn the
      // whole board into silence, which would trade a wrong answer for an
      // absent one.
      expect(got[0]?.data?.taskId).toBe(freeId);
      expect(got[0]?.data?.readyCount).toBe(1);
      expect(got[0]?.data?.consideredCount).toBe(2);
      // NOT in `held`: a hold is a state the gate read. This is the absence of
      // a reading, and counting it as healthy is the whole failure mode.
      expect(got[0]?.data?.held).toBeUndefined();
      expect(got[0]?.data?.undetermined).toEqual({
        count: 1,
        reasons: ['review-items-unreadable'],
      });

      await lead.stop();
      await tab.stop();
    });

    it('wakes the lead about a board where NOTHING could be evaluated', async () => {
      // The dangerous silence: no ready rows at all. Before this, that was
      // indistinguishable from a quiet, healthy board — the pass returned
      // early on `ready.length === 0` whether it had read every row or none.
      const { taskId, lead, tab } = await boardWithReadyWork();
      const corrupt = handle.tasks.getTask(taskId) as { reviews?: unknown[] };
      corrupt.reviews = [{ id: 42 }];
      await markers.before(lead);

      handle.nudgeReadyWork();
      const got = await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);

      expect(got).toHaveLength(1);
      expect(got[0]?.data?.readyCount).toBe(0);
      expect(got[0]?.data?.consideredCount).toBe(1);
      expect(got[0]?.data?.undetermined).toEqual({
        count: 1,
        reasons: ['review-items-unreadable'],
      });
      // No subject to start with, and the frame does not invent one.
      expect(got[0]?.data?.taskId).toBeUndefined();

      // …and the wake is the CORRUPTION, not a board that would have been
      // woken anyway. Repair the row and the same pass goes back to naming it.
      corrupt.reviews = [];
      handle.nudgeReadyWork();
      const after = await waitForFrames(lead.frames, READY_IDLE_EVENT, 2);
      expect(after).toHaveLength(2);
      expect(after[1]?.data?.taskId).toBe(taskId);
      expect(after[1]?.data?.undetermined).toBeUndefined();

      await lead.stop();
      await tab.stop();
    });

    it('stays silent on a board it read completely and found nothing ready', async () => {
      // The positive control for the clause above: silence must remain the
      // answer on a fully-evaluated quiet board, or the new rule turns every
      // one of them into a wake.
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${taskId}/transition`, {
          to: 'in-progress',
          author: LEAD,
          workspaceId,
        }),
      );
      await markers.before(lead);

      handle.nudgeReadyWork();
      await markers.before(lead);

      expect(nudges(lead.frames, READY_IDLE_EVENT)).toHaveLength(0);

      await lead.stop();
      await tab.stop();
    });
  });

  /**
   * The instrument that can retire this feature, over a real board.
   *
   * The gate ships as a suppressor whose value is unproven, so what settles it
   * is a count of both outcomes. The unit tests pin the arithmetic; what they
   * cannot see is whether the real server's own pass feeds it — a counter
   * wired to nothing reads as a clean bill of health forever, which is the
   * exact shape of failure this whole change was built out of.
   */
  describe('the wake counts what it suppressed against what it delivered', () => {
    it('records a real suppression and a real delivery from the same board', async () => {
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${taskId}/assignee`, {
          assignee: 'human',
          author: PERSON,
          workspaceId,
        }),
      );
      await markers.before(lead);

      handle.nudgeReadyWork();
      await markers.before(lead);
      expect(handle.readyNudgeTally().suppressed).toEqual({ 'awaiting-person': 1 });
      expect(handle.readyNudgeTally().passed).toBe(0);

      // Positive control: the same counter has to move the other way, or
      // "passed: 0" is a statement about the wiring rather than about the gate.
      await addReadyRow(workspaceId, 'Cache the facet counts');
      await markers.before(lead);
      handle.nudgeReadyWork();
      await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);

      expect(handle.readyNudgeTally().passed).toBe(1);
      expect(handle.readyNudgeTally().since).toBeGreaterThan(0);

      await lead.stop();
      await tab.stop();
    });
  });

  /**
   * The nudge, over a board that HAS goals — proving `readyWorkSnapshot`
   * really forwards `goalRows` into the same `buildQueue` call `next_tasks`
   * uses, rather than a `buildQueue` call the unit tests can see but the
   * live wake never reaches.
   *
   * `addReadyRow`'s row cannot serve as the positive control here: it carries
   * no `goal`, and a no-goal row on a board that HAS bands is formal backlog
   * (`inGoalBand: false`), which the gate holds too — so a silent nudge about
   * it would prove nothing about triage specifically. The control row below
   * is moved into the AGREED band before the nudge, so the only way it gets
   * named is the wake actually reading that band's status as clear.
   */
  describe('the wake holds a row whose band is still in triage', () => {
    it('withholds it as goal-triage, and still names a row in an agreed band', async () => {
      const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();

      // One band left in triage, one agreed — the same two-band shape the
      // unit tests pin, so a gate that suppressed every band would still be
      // caught here.
      const G = await seedGoalsOverHttp(
        base,
        workspaceId,
        [
          { key: 'pending', title: 'Rebuild the ranker' },
          { key: 'agreed', title: 'Fix the crawler' },
        ],
        PERSON,
        { leaveInTriage: true },
      );
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${G.agreed}/transition`, {
          to: 'todo',
          author: PERSON,
          workspaceId,
        }),
      );

      // The board's existing ready row moves under the still-triage band...
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${taskId}/goal`, {
          goal: G.pending,
          author: PERSON,
        }),
      );
      // ...and a second, genuinely free row moves under the agreed one. The
      // AGENT places it: a person moving a backlog row into an agreed band is
      // an immediate release wake (`markPersonRelease`), which would spend the
      // arming this timed pass is here to read.
      const freeId = await addReadyRow(workspaceId, 'Cache the facet counts');
      await jj(
        await post(`/workspaces/${workspaceId}/tasks/${freeId}/goal`, {
          goal: G.agreed,
          author: LEAD,
        }),
      );
      await markers.before(lead);

      handle.nudgeReadyWork();
      const got = await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);

      expect(got).toHaveLength(1);
      expect(got[0]?.data?.taskId).toBe(freeId);
      expect(got[0]?.data?.readyCount).toBe(1);
      expect(got[0]?.data?.consideredCount).toBe(2);
      expect(got[0]?.data?.held).toEqual({ 'goal-triage': 1 });

      await lead.stop();
      await tab.stop();
    });
  });

  it('sends one ready-idle nudge to the lead, naming the top ready row', async () => {
    const { taskId, lead, tab } = await boardWithReadyWork();

    handle.nudgeReadyWork();
    await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);
    // Both streams read to a marker, so a duplicate — or a copy broadcast to
    // the tab — would already be in.
    await markers.before(lead);
    await markers.before(tab);

    const got = nudges(lead.frames, READY_IDLE_EVENT);
    expect(got).toHaveLength(1);
    expect(got[0]?.data?.taskId).toBe(taskId);
    expect(got[0]?.data?.readyCount).toBe(1);
    // Addressed, not broadcast: the tab watching the same channel saw the
    // task events and must not have seen the wake.
    expect(nudges(tab.frames, READY_IDLE_EVENT)).toHaveLength(0);
    expect(tab.frames.length).toBeGreaterThan(0);

    await lead.stop();
    await tab.stop();
  });

  it('does not repeat itself on the next pass', async () => {
    const { lead, tab } = await boardWithReadyWork();

    handle.nudgeReadyWork();
    handle.nudgeReadyWork();
    handle.nudgeReadyWork();
    await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);
    await markers.before(lead);

    expect(nudges(lead.frames, READY_IDLE_EVENT)).toHaveLength(1);

    await lead.stop();
    await tab.stop();
  });

  it('goes quiet once the ready row is claimed', async () => {
    const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();
    handle.nudgeReadyWork();
    expect(await waitForFrames(lead.frames, READY_IDLE_EVENT, 1)).toHaveLength(1);

    await post(`/workspaces/${workspaceId}/tasks/${taskId}/transition`, {
      to: 'in-progress',
      author: LEAD,
      workspaceId,
    });
    await markers.before(lead);
    handle.nudgeReadyWork();
    await markers.before(lead);

    // Claimed work is not ready work — no second wake, whatever the clock says.
    expect(nudges(lead.frames, READY_IDLE_EVENT)).toHaveLength(1);

    await lead.stop();
    await tab.stop();
  });

  it('never wakes a retired board', async () => {
    const { workspaceId, lead, tab } = await boardWithReadyWork();

    const { workspace } = await jj<{ workspace: { retiredAt?: number } }>(
      await fetch(`${base}/workspaces/${workspaceId}/retired`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ retired: true, reason: 'search work moved', author: PERSON }),
      }),
    );
    expect(workspace.retiredAt).toBeGreaterThan(0);
    await markers.before(lead);
    handle.nudgeReadyWork();
    await markers.before(lead);

    expect(nudges(lead.frames, READY_IDLE_EVENT)).toHaveLength(0);

    // …and the silence above is RETIREMENT, not a board that could never
    // have been woken. Stand it back up and the same pass fires.
    await jj(
      await fetch(`${base}/workspaces/${workspaceId}/retired`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ retired: false, author: PERSON }),
      }),
    );
    await markers.before(lead);
    handle.nudgeReadyWork();
    expect(await waitForFrames(lead.frames, READY_IDLE_EVENT, 1)).toHaveLength(1);

    await lead.stop();
    await tab.stop();
  });

  // The wake is the board's own `decision.answered`, not an addressed nudge
  // beside it: one answer, one turn (`one-wake-per-answer.test.ts`).
  it('wakes the lead the moment a review item is answered', async () => {
    const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();

    const { item } = await jj<{ item: { id: string } }>(
      await post(`/workspaces/${workspaceId}/tasks/${taskId}/review-items`, {
        author: LEAD,
        workspaceId,
        review: {
          shape: 'decision',
          headline: 'Rank by recency or by dwell time?',
          options: [
            { id: 'o-recency', label: 'Recency' },
            { id: 'o-dwell', label: 'Dwell time' },
          ],
        },
      }),
    );

    // Alice answers. The lead is a different party, so it gets woken.
    await jj(
      await post(
        `/workspaces/${workspaceId}/tasks/${taskId}/review-items/${encodeURIComponent(item.id)}/answer`,
        {
          text: 'Recency. Dwell time is the follow-up.',
          author: PERSON,
        },
      ),
    );
    await waitForFrames(lead.frames, 'decision.answered', 1);
    await markers.before(lead);

    const answered = nudges(lead.frames, 'decision.answered');
    expect(answered).toHaveLength(1);
    expect(answered[0]?.data?.taskId).toBe(taskId);
    expect(answered[0]?.data?.reviewItemId).toBe(item.id);
    expect(nudges(lead.frames, REVIEW_ANSWERED_EVENT)).toHaveLength(0);

    await lead.stop();
    await tab.stop();
  });

  /**
   * The reason parking exists. A lead who defers an unblocked row had, before
   * this, no way to say so that the board understood — so this pass kept
   * finding the row ready and kept spending a wake turn on it. One measured
   * board fired four identical nudges at one deferred row.
   *
   * How it says so changed on 2026-08-27: the row moves to `triage` and the
   * deferral is written as a comment, rather than a `parkedUntil` field the
   * gate had to learn about. The guarantee this fixture protects is the same
   * one, and it now rides on a rule the queue already had.
   */
  it('stops surfacing a row that has been parked', async () => {
    const { workspaceId, taskId, lead, tab } = await boardWithReadyWork();

    // Control: before the park, this board wakes its lead about this row.
    handle.nudgeReadyWork();
    expect(await waitForFrames(lead.frames, READY_IDLE_EVENT, 1)).toHaveLength(1);
    lead.frames.length = 0;

    await jj(
      await post(`/workspaces/${workspaceId}/tasks/${taskId}/park`, {
        parkedUntil: Date.now() + 7 * 86_400_000,
        reason: 'waiting on the index rebuild',
        author: PERSON,
      }),
    );
    await markers.before(lead);
    handle.nudgeReadyWork();
    await markers.before(lead);

    expect(nudges(lead.frames, READY_IDLE_EVENT)).toHaveLength(0);

    // And it is silent for the stated reason — the row is in triage — rather
    // than because the wake broke. `next` drops triage rows entirely.
    const { tasks } = await jj<{ tasks: Array<{ id: string }> }>(
      await fetch(`${base}/workspaces/${workspaceId}/next`),
    );
    expect(tasks.find((t) => t.id === taskId)).toBeUndefined();
    const { tasks: all } = await jj<{ tasks: Array<{ id: string; status: string }> }>(
      await fetch(`${base}/workspaces/${workspaceId}/tasks?format=json`),
    );
    expect(all.find((t) => t.id === taskId)?.status).toBe('triage');

    await lead.stop();
    await tab.stop();
  });

  /**
   * A liveness ping is not board activity, and reading it as activity made the
   * wake self-cancelling: the only lead a nudge can be DELIVERED to is one
   * holding a live stream, and a session holding a live stream is exactly the
   * one attaching and heartbeating — so the clock those pings reset was the
   * clock that decides whether that same lead is owed a wake.
   *
   * It also defeated the persisted stamp below, which is how it was found: a
   * lead reattaching after a deploy moved its board's clock past the stamp,
   * and the wake the stamp existed to suppress fired anyway.
   */
  it('does not treat an agent attach or heartbeat as the board moving', async () => {
    const { workspaceId, lead, tab } = await boardWithReadyWork();
    handle.nudgeReadyWork();
    expect(await waitForFrames(lead.frames, READY_IDLE_EVENT, 1)).toHaveLength(1);

    // The lead pings. Nothing on the board changed, so nothing re-arms —
    // the stamp is still the one that was already spent.
    await jj(
      await post(`/workspaces/${workspaceId}/agents/${LEAD.id}/heartbeat`, {
        toolCallAt: Date.now(),
      }),
    );
    await markers.before(lead);
    handle.nudgeReadyWork();
    await markers.before(lead);

    expect(nudges(lead.frames, READY_IDLE_EVENT)).toHaveLength(1);

    await lead.stop();
    await tab.stop();
  });

  /**
   * The deploy case, which no unit test can reach: prod restarts at every
   * merge, and the armed map used to be process memory — so each release
   * handed every idle board a clean slate and billed its lead one wake turn
   * over a board that had not moved.
   */
  it('does not re-fire an identical wake after the server restarts', async () => {
    const { workspaceId, lead, tab } = await boardWithReadyWork();
    handle.nudgeReadyWork();
    expect(await waitForFrames(lead.frames, READY_IDLE_EVENT, 1)).toHaveLength(1);
    await lead.stop();
    await tab.stop();

    // A deploy: same data dir, new process.
    await handle.stop();
    handle = createServer({
      port: 0,
      dataDir,
      readyNudgeIdleMs: 0,
      observeBus: markers.observeBus,
    });
    base = `http://127.0.0.1:${handle.port}`;
    await jj(
      await post(`/workspaces/${workspaceId}/agents`, {
        agentId: LEAD.id,
        runtime: 'claude-code-local',
      }),
    );
    const revived = listenFrames(
      await fetch(
        `${base}/workspaces/${workspaceId}/events:stream?agentId=${encodeURIComponent(LEAD.id)}`,
        { headers: { accept: 'text/event-stream' } },
      ),
    );
    await markers.before(revived);
    handle.nudgeReadyWork();
    await markers.before(revived);

    expect(nudges(revived.frames, READY_IDLE_EVENT)).toHaveLength(0);

    // The silence is the STAMP, not a wake that could no longer be delivered.
    // Move the board and the same pass fires down the same stream.
    await jj(
      await post(`/workspaces/${workspaceId}/tasks`, {
        title: 'Cache the facet counts',
        body: 'Agent can serve facet counts from cache so that the sidebar stops blocking.',
        assignee: LEAD.name,
        assigneeKind: 'agent',
        author: LEAD,
      }),
    );
    await markers.before(revived);
    handle.nudgeReadyWork();
    expect(await waitForFrames(revived.frames, READY_IDLE_EVENT, 1)).toHaveLength(1);

    await revived.stop();
  });

  /**
   * The parallelism cap, over a real board and a real dispatch — the join the
   * unit tests next door cannot see: whether `readyWorkSnapshot` actually
   * counts THIS board's open dispatches (not the whole server's), and
   * whether closing one frees the slot the very next pass reads.
   */
  describe('the parallelism cap trims what a wake may recommend', () => {
    const put = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    it('holds ready rows past the cap, and says so instead of going silent', async () => {
      const { workspaceId, lead, tab } = await boardWithReadyWork();
      await jj(
        await put(`/workspaces/${workspaceId}/settings`, { author: LEAD, parallelismCap: 1 }),
      );

      // Spend the one slot on a task the wake never names — an in-progress
      // row the ready gate would not have offered anyway, so the count is
      // provably the dispatch's, not a side effect of the held row.
      const { task: busy } = await jj<{ task: { id: string } }>(
        await post(`/workspaces/${workspaceId}/tasks`, {
          title: 'Migrate the search index',
          body: 'Agent can migrate the index so that queries stop timing out.',
          assignee: LEAD.name,
          assigneeKind: 'agent',
          author: LEAD,
        }),
      );
      // The lead's move, like every other vetting move in this file — see
      // `boardWithReadyWork`. A person's would wake the lead about this row
      // before the cap had anything to hold.
      await post(`/workspaces/${workspaceId}/tasks/${busy.id}/transition`, {
        to: 'todo',
        author: LEAD,
        workspaceId,
      });
      await post(`/workspaces/${workspaceId}/tasks/${busy.id}/transition`, {
        to: 'in-progress',
        author: LEAD,
        workspaceId,
      });
      const worktree = mkdtempSync(join(tmpdir(), 'wt-cap-'));
      try {
        await jj(
          await post(`/workspaces/${workspaceId}/dispatches`, {
            taskId: busy.id,
            worktreePath: worktree,
          }),
        );

        handle.nudgeReadyWork();
        const got = await waitForFrames(lead.frames, READY_IDLE_EVENT, 1);
        expect(got).toHaveLength(1);
        // The one open slot is spent; the ready row from `boardWithReadyWork`
        // is held for capacity rather than named.
        expect(got[0]?.data?.taskId).toBeUndefined();
        expect(got[0]?.data?.readyCount).toBe(0);
        // Beside the gate's own hold on the busy row (`claimed`: somebody is
        // already on it), never instead of it — the two are separate facts.
        expect(got[0]?.data?.held).toEqual({ claimed: 1, 'parallelism-cap': 1 });
        // A wake that holds a row for the cap names who set the cap and when
        // — the lead must not have to go and find out.
        expect(got[0]?.data?.parallelismCap).toMatchObject({
          value: 1,
          lastChange: { actor: { id: LEAD.id, name: LEAD.name }, from: 4, to: 1 },
        });

        // Closing the dispatch frees the slot; the SAME row the cap was
        // holding is what the very next pass names.
        await jj(
          await fetch(
            `${base}/workspaces/${workspaceId}/dispatches/${encodeURIComponent(busy.id)}`,
            {
              method: 'DELETE',
            },
          ),
        );
        handle.nudgeReadyWork();
        const freed = await waitForFrames(lead.frames, READY_IDLE_EVENT, 2);
        expect(freed).toHaveLength(2);
        // The busy row is still claimed; only the capacity hold is gone.
        expect(freed[1]?.data?.held).toEqual({ claimed: 1 });
        expect(freed[1]?.data?.readyCount).toBe(1);
      } finally {
        rmSync(worktree, { recursive: true, force: true });
        await lead.stop();
        await tab.stop();
      }
    });
  });
});
