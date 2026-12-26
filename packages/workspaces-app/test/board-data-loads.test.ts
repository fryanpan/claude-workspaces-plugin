import { afterEach, describe, expect, it, vi } from 'vitest';
import { coalesced, createBoardLoads } from '../src/board/board-data-loads.ts';
import { boardState } from './support/board-region-harness.ts';

/**
 * The three REST reads the board keeps making after the ydoc projection.
 *
 * They share one rule that is easy to break in isolation: **a read that never
 * reached the server is not an empty answer.** During a restart every fetch
 * fails, and an unguarded refresh empties the presence row, the review strip
 * and the release notices at once — which reads as the fleet going down
 * rather than as the server coming back. The other two rules driven here are
 * the events gate (~590KB nobody is looking at) and the repaint stability the
 * touch guard needs to coalesce.
 */
function loads(over: Partial<Parameters<typeof createBoardLoads>[0]> = {}) {
  const state = boardState();
  const scheduled: Array<() => void> = [];
  const renders = {
    renderBoardRegion: vi.fn(),
    renderHomeRegion: vi.fn(),
    renderDetail: vi.fn(),
    renderActivityRegion: vi.fn(),
    renderPresenceRegion: vi.fn(),
    renderLead: vi.fn(),
  };
  const api = createBoardLoads({
    state,
    workspaceId: 'w-1',
    schedule: (paint) => scheduled.push(paint),
    knownAgentIds: () => state.agents.map((a) => a.agentId),
    ...renders,
    ...over,
  });
  return { state, scheduled, ...renders, ...api };
}

function serve(body: unknown, ok = true) {
  vi.stubGlobal('fetch', () =>
    ok
      ? Promise.resolve(
          new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
        )
      : Promise.reject(new Error('server restarting')),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createBoardLoads', () => {
  it('tells a queue that answered from one that could not be reached', async () => {
    const l = loads();
    expect(l.state.reviewItemsRead).toBeUndefined();
    serve(null, false);
    await l.loadReviewItems();
    expect(l.state.reviewItemsRead).toBe('unreachable');
    serve({ items: [] });
    await l.loadReviewItems();
    expect(l.state.reviewItemsRead).toBe('answered');
    serve(null, false);
    await l.loadReviewItems();
    expect(l.state.reviewItemsRead).toBe('answered');
  });

  it('reads an unstamped roster row as NOT listening', async () => {
    // A server too old to stamp the field cannot say whether anybody is on
    // the wire, and "cannot say" must not become a presence circle — the
    // strip's whole claim is that a circle means somebody is there. This is
    // the one place that can still tell silence from an answer.
    const l = loads();
    serve({ attachments: [{ agentId: 'agent-riverbend', lastToolCallAt: 5 }] });
    await l.loadAgents();
    expect(l.state.agents[0]?.listening).toBe(false);
  });

  it('carries a stamped roster row’s answer through unchanged', async () => {
    // The positive control for the case above: the mapping does pass a `true`
    // along, so the `false` there is the server's silence and not a constant.
    const l = loads();
    serve({
      attachments: [{ agentId: 'agent-riverbend', lastToolCallAt: 5, listening: true }],
    });
    await l.loadAgents();
    expect(l.state.agents[0]?.listening).toBe(true);
  });

  it('keeps the last good agent list when the server is unreachable', async () => {
    const l = loads();
    serve({ attachments: [{ agentId: 'a-1', lastToolCallAt: 5 }] });
    await l.loadAgents();
    expect(l.state.agents.map((a) => a.agentId)).toEqual(['a-1']);

    serve(null, false);
    await l.loadAgents();
    expect(l.state.agents.map((a) => a.agentId)).toEqual(['a-1']);
  });

  it('repaints the pickers only when the agent SET actually changed', async () => {
    // agent.heartbeat arrives constantly; a board re-render on every one
    // would close a picker somebody is reading.
    const l = loads();
    serve({ attachments: [{ agentId: 'a-1', lastToolCallAt: 5 }] });
    await l.loadAgents();
    const afterFirst = l.scheduled.length;
    await l.loadAgents();
    expect(l.scheduled.length).toBe(afterFirst);

    serve({
      attachments: [
        { agentId: 'a-1', lastToolCallAt: 5 },
        { agentId: 'a-2', lastToolCallAt: 6 },
      ],
    });
    await l.loadAgents();
    expect(l.scheduled.length).toBe(afterFirst + 1);
  });

  it('fetches no activity log while nothing on screen reads it', async () => {
    const l = loads();
    const fetched = vi.fn(() => Promise.resolve(new Response('{"events":[]}')));
    vi.stubGlobal('fetch', fetched);
    await l.loadEvents();
    expect(fetched).not.toHaveBeenCalled();
  });

  it('fetches it once a reader is up — the Activity view or an open panel', async () => {
    for (const open of [
      { view: 'activity' as const },
      { detailTaskId: 't-1' },
      { detailGoalId: 'g-1' },
    ]) {
      const l = loads();
      Object.assign(l.state, open);
      const fetched = vi.fn(() =>
        Promise.resolve(
          new Response('{"events":[{"id":"e-1"}],"uptime":null}', {
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );
      vi.stubGlobal('fetch', fetched);
      await l.loadEvents();
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(l.state.events).toHaveLength(1);
    }
  });

  it('repaints the queue’s three regions through ONE stable closure', () => {
    // The touch guard coalesces a burst during a press only when the closure
    // it is handed is the same reference every time; a fresh arrow per call
    // would defeat it silently.
    const l = loads();
    l.repaintQueueRegions();
    expect(l.renderBoardRegion).toHaveBeenCalledTimes(1);
    expect(l.renderHomeRegion).toHaveBeenCalledTimes(1);
    expect(l.renderDetail).toHaveBeenCalledTimes(1);
  });

  it('schedules the same closure object for every review-items load', async () => {
    const l = loads();
    serve({ items: [] });
    await l.loadReviewItems();
    await l.loadReviewItems();
    expect(l.scheduled).toHaveLength(2);
    expect(l.scheduled[0]).toBe(l.scheduled[1]);
  });

  /**
   * A server that answers only when told to, so a burst of calls can land
   * while one read is still out. Each answer names the request it answers.
   */
  function heldServer(bodyFor: (n: number) => unknown) {
    const pending: Array<() => void> = [];
    let requests = 0;
    vi.stubGlobal('fetch', () => {
      const n = ++requests;
      return new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(
            new Response(JSON.stringify(bodyFor(n)), {
              headers: { 'content-type': 'application/json' },
            }),
          ),
        );
      });
    });
    return {
      requests: () => requests,
      /** Answer everything out now, and let the reads that follow start. */
      async answer() {
        for (const next of pending.splice(0)) next();
        await new Promise((r) => setTimeout(r, 0));
      },
    };
  }

  for (const burst of [6, 60]) {
    it(`makes two /agents reads for a burst of ${burst} events, not ${burst + 1}`, async () => {
      // Six heartbeats landing together were six reads on staging. The count
      // must not grow with the burst: one read out, one more after it.
      const l = loads();
      const server = heldServer((n) => ({
        attachments: [{ agentId: `a-${n}`, lastToolCallAt: n }],
      }));
      const first = l.loadAgents();
      const waits = Array.from({ length: burst }, () => l.loadAgents());
      expect(server.requests()).toBe(1);
      await server.answer();
      await server.answer();
      await Promise.all([first, ...waits]);
      expect(server.requests()).toBe(2);
      // The trailing read is the one on screen, so the last event's answer
      // postdates it.
      expect(l.state.agents.map((a) => a.agentId)).toEqual(['a-2']);
    });
  }

  it('reads /review-items once more, not once per event, when a burst lands mid-read', async () => {
    const l = loads();
    const server = heldServer(() => ({ items: [] }));
    const calls = [l.loadReviewItems(), l.loadReviewItems(), l.loadReviewItems()];
    await server.answer();
    await server.answer();
    await Promise.all(calls);
    expect(server.requests()).toBe(2);
  });

  it('reads again for a call made after the last read landed', async () => {
    // Positive control: coalescing joins calls that overlap a read. It is
    // not a cache, and a later event still reaches the server.
    const l = loads();
    const server = heldServer(() => ({ attachments: [] }));
    const one = l.loadAgents();
    await server.answer();
    await one;
    const two = l.loadAgents();
    await server.answer();
    await two;
    expect(server.requests()).toBe(2);
  });
});

describe('an event-driven read is paced to one a second', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A read that answers at once and counts itself. */
  function counted() {
    let reads = 0;
    const load = coalesced(async () => {
      reads++;
    }, 1000);
    return { load, reads: () => reads };
  }

  it('answers ten events spread over half a second with two reads', async () => {
    vi.useFakeTimers();
    const { load, reads } = counted();
    for (let i = 0; i < 10; i++) {
      void load.paced();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(reads()).toBe(1);
    // The last events still get a read that postdates them, a gap later.
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads()).toBe(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads()).toBe(2);
  });

  it('reads at once for a lone event just after the reader’s own read', async () => {
    // The boot read, or an answer the reader just sent, is not an event: the
    // next agent event still reaches the page without waiting out a gap.
    vi.useFakeTimers();
    const { load, reads } = counted();
    await load();
    void load.paced();
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toBe(2);
  });

  it('reads at once for the reader, even inside the gap', async () => {
    // The control: the reader's own action (an answer, a withdraw) waits on
    // this read to show its result, so the pace must not hold it.
    vi.useFakeTimers();
    const { load, reads } = counted();
    await load.paced();
    expect(reads()).toBe(1);
    void load.paced();
    await vi.advanceTimersByTimeAsync(10);
    expect(reads()).toBe(1);
    await load();
    expect(reads()).toBe(2);
  });
});
