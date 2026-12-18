/**
 * A board's lead joins or goes away, and the machine that follows the board's
 * home feed hears of it: one frame per change, and none for a heartbeat or a
 * tool call. The watch is driven first with a fake board and stepped timers,
 * then across two real servers, where the follower's `GET /api/home-remotes`
 * must move by itself.
 *
 * All fixtures are synthetic — invented names. The repo is public.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HomeFeedLead } from '../src/home-feed.ts';
import { type LeadStreams, createHomeLeadWatch } from '../src/home-lead-watch.ts';
import { parseHomeRemotesConfig } from '../src/home-remotes.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { type AgentStream, openWorkspaceStream } from './agent-stream.ts';
import { waitFor } from './wait-for.ts';

const BOARD = 'w-riverbend';
const LEAD = 'agent-riverbend';
const GRACE = 3000;

describe('the watch on a followed board', () => {
  const world = () => {
    let at = 1000;
    let frames = 0;
    let held = true;
    /** The attachment table: `live` is what the delivery check would say. */
    let lead: HomeFeedLead | undefined = {
      agentId: LEAD,
      live: false,
      lastSeenAt: 500,
      lastToolCallAt: 500,
    };
    const open = new Set<string>();
    const listeners = new Set<(e: { type: string; workspaceId?: string }) => void>();
    const timers = new Set<{ due: number; run: () => void }>();
    const streams: LeadStreams = { onAgentStreams: null, agentsOn: () => open };
    const watch = createHomeLeadWatch({
      holds: () => held,
      status: (id) => (id === BOARD ? lead : undefined),
      streams,
      onEvent: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      onChange: () => {
        frames += 1;
      },
      now: () => at,
      schedule: (run, ms) => {
        const timer = { due: at + ms, run };
        timers.add(timer);
        return () => timers.delete(timer);
      },
      graceMs: GRACE,
      sweepMs: 0,
    });
    return {
      watch,
      timers,
      listeners,
      frames: () => frames,
      deleteBoard: () => {
        held = false;
        lead = undefined;
      },
      set: (patch: Partial<HomeFeedLead> | undefined) => {
        lead = patch === undefined ? undefined : { live: false, ...lead, ...patch };
      },
      emit: (type: string, workspaceId = BOARD) => {
        for (const l of listeners) l({ type, workspaceId });
      },
      stream: (agentId: string, on: boolean) => {
        if (on) open.add(agentId);
        else open.delete(agentId);
        streams.onAgentStreams?.(`ws~${BOARD}`, agentId);
      },
      pass: (ms: number) => {
        at += ms;
        for (const timer of [...timers]) {
          if (timer.due > at) continue;
          timers.delete(timer);
          timer.run();
        }
      },
      now: () => at,
    };
  };

  it('sends one frame when the lead attaches, and none for its heartbeats', () => {
    const w = world();
    expect(w.watch.read(BOARD)?.live).toBe(false);
    w.emit('agent.heartbeat');
    expect(w.frames()).toBe(0);
    w.set({ live: true });
    w.emit('agent.attached');
    expect(w.frames()).toBe(1);
    expect(w.watch.read(BOARD)?.live).toBe(true);
    for (let i = 0; i < 5; i++) {
      w.set({ lastSeenAt: 600 + i, lastToolCallAt: 600 + i });
      w.emit('agent.heartbeat');
      w.watch.sweep();
    }
    expect(w.frames()).toBe(1);
  });

  it('sends nothing for a board whose feed nobody has read', () => {
    const w = world();
    w.set({ live: true });
    w.emit('agent.attached');
    w.stream(LEAD, true);
    w.watch.sweep();
    expect(w.frames()).toBe(0);
  });

  it('reports the lead gone after the grace, though a tab keeps the board deliverable', () => {
    const w = world();
    w.set({ live: true });
    w.stream(LEAD, true);
    w.watch.read(BOARD);
    // The delivery check still says live: the last call was recent.
    w.stream(LEAD, false);
    w.pass(GRACE - 1);
    expect(w.frames()).toBe(0);
    expect(w.watch.read(BOARD)?.live).toBe(true);
    w.pass(1);
    expect(w.frames()).toBe(1);
    expect(w.watch.read(BOARD)?.live).toBe(false);
  });

  it('holds its answer through a reconnect', () => {
    const w = world();
    w.set({ live: true });
    w.stream(LEAD, true);
    w.watch.read(BOARD);
    // No tab: the delivery check drops at once, and the hold covers it.
    w.set({ live: false });
    w.stream(LEAD, false);
    expect(w.watch.read(BOARD)?.live).toBe(true);
    w.pass(GRACE / 2);
    w.set({ live: true });
    w.stream(LEAD, true);
    w.pass(GRACE * 2);
    expect(w.frames()).toBe(0);
    expect(w.timers.size).toBe(0);
  });

  it('believes a lead heard from after its stream closed', () => {
    const w = world();
    w.set({ live: true });
    w.stream(LEAD, true);
    w.watch.read(BOARD);
    w.stream(LEAD, false);
    w.pass(GRACE);
    expect(w.watch.read(BOARD)?.live).toBe(false);
    // A tool call has no event, so the sweep is what finds it.
    w.set({ lastToolCallAt: w.now() });
    w.watch.sweep();
    expect(w.frames()).toBe(2);
    expect(w.watch.read(BOARD)?.live).toBe(true);
  });

  it('finds a lead with no stream whose window closed, and a seat that moved', () => {
    const w = world();
    w.set({ live: true });
    w.watch.read(BOARD);
    w.set({ live: false });
    w.watch.sweep();
    expect(w.frames()).toBe(1);
    w.set({ agentId: 'agent-harborlight' });
    w.emit('workspace.lead_changed');
    expect(w.frames()).toBe(2);
    w.set(undefined);
    w.emit('workspace.lead_changed');
    expect(w.frames()).toBe(3);
    expect(w.watch.read(BOARD)).toBeUndefined();
  });

  it('drops a departure when that agent returns while another holds the seat', () => {
    const w = world();
    w.set({ live: true });
    w.stream(LEAD, true);
    w.watch.read(BOARD);
    w.stream(LEAD, false);
    w.pass(GRACE);
    expect(w.watch.read(BOARD)?.live).toBe(false);
    w.set({ agentId: 'agent-harborlight' });
    w.stream(LEAD, true);
    w.set({ agentId: LEAD });
    w.emit('workspace.lead_changed');
    expect(w.watch.read(BOARD)?.live).toBe(true);
  });

  it('reports an agent gone when it takes the seat after its stream closed', () => {
    const w = world();
    w.set({ live: true });
    w.watch.read(BOARD);
    w.stream('agent-saltmarsh', true);
    w.stream('agent-saltmarsh', false);
    w.pass(GRACE);
    w.set({ agentId: 'agent-saltmarsh' });
    w.emit('workspace.lead_changed');
    expect(w.frames()).toBe(1);
    expect(w.watch.read(BOARD)).toMatchObject({ agentId: 'agent-saltmarsh', live: false });
  });

  it('forgets a deleted board, and cancels what it was waiting on', () => {
    const w = world();
    w.set({ live: true });
    w.stream(LEAD, true);
    w.watch.read(BOARD);
    w.stream(LEAD, false);
    w.deleteBoard();
    w.watch.sweep();
    expect(w.timers.size).toBe(0);
    w.emit('workspace.lead_changed');
    expect(w.frames()).toBe(0);
  });

  it('ignores the streams of an agent that is not the lead', () => {
    const w = world();
    w.set({ live: true });
    w.watch.read(BOARD);
    w.stream('agent-saltmarsh', true);
    w.stream('agent-saltmarsh', false);
    w.pass(GRACE);
    expect(w.frames()).toBe(0);
    expect(w.watch.read(BOARD)?.live).toBe(true);
  });

  it('keeps no timer and no listener once stopped', () => {
    const w = world();
    w.set({ live: true });
    w.stream(LEAD, true);
    w.watch.read(BOARD);
    w.stream(LEAD, false);
    w.watch.stop();
    w.stream(LEAD, true);
    w.stream(LEAD, false);
    expect(w.timers.size).toBe(0);
    expect(w.listeners.size).toBe(0);
    expect(w.frames()).toBe(0);
  });
});

describe('across two servers', () => {
  const MAC_ORIGIN = 'mac-origin.harborlight.test';
  const CLOUD_ORIGIN = 'riverbend-origin.harborlight.test';
  const dirs: string[] = [];
  const open: AgentStream[] = [];
  let cloud: ServerHandle;
  let mac: ServerHandle;
  let board = '';

  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'home-lead-watch-'));
    dirs.push(dir);
    return dir;
  };
  const base = (handle: ServerHandle) => `http://127.0.0.1:${handle.port}`;
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await fetch(`${base(cloud)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  };
  type Row = { boardId: string; reached: boolean | null; lead?: HomeFeedLead };
  const remote = async (): Promise<Row | undefined> => {
    const res = await fetch(`${base(mac)}/api/home-remotes`);
    const { boards } = (await res.json()) as { boards: Row[] };
    return boards.find((b) => b.boardId === board);
  };
  const leadIs = (live: boolean) =>
    waitFor(async () => (await remote())?.lead?.live === live, {
      describe: `the follower says live: ${live}`,
    });

  beforeAll(async () => {
    cloud = createServer({
      port: 0,
      dataDir: tmp(),
      keepMovingCadenceMs: 0,
      leadDepartureGraceMs: 50,
    });
    const made = await post<{ workspace: { id: string } }>('/workspaces', {
      name: 'riverbend',
      leadAgentId: LEAD,
    });
    board = made.workspace.id;
    const { token } = await post<{ token: string }>('/api/board-tokens', {
      agentId: 'agent-harbour-master',
      boardId: board,
      label: 'follower',
    });
    const config = parseHomeRemotesConfig(
      JSON.stringify({
        address: 'https://workspaces.harborlight.test',
        self: MAC_ORIGIN,
        boardOrigins: { [MAC_ORIGIN]: ['w-unused'], [CLOUD_ORIGIN]: [board] },
        boardTokens: { [board]: token },
        addresses: { [CLOUD_ORIGIN]: 'https://riverbend-workspaces.harborlight.test' },
      }),
    );
    if ('error' in config) throw new Error(config.error);
    mac = createServer({
      port: 0,
      dataDir: tmp(),
      keepMovingCadenceMs: 0,
      homeRemotes: {
        config,
        // Straight to the board's server as a caller on its own machine; the
        // edge between them is `remote-escalation-across-servers.test.ts`.
        fetch: (input, init) => {
          const url = new URL(input);
          return fetch(`${base(cloud)}${url.pathname}${url.search}`, init);
        },
        retryMs: 50,
      },
    });
  });

  afterAll(async () => {
    for (const s of open.splice(0)) await s.close();
    await mac?.stop();
    await cloud?.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('shows the lead join, and go away while a tab stays open', async () => {
    await waitFor(async () => (await remote())?.reached === true);
    expect((await remote())?.lead?.live).toBe(false);
    // A person's tab on the board, which is what keeps the delivery check
    // saying yes for fifteen minutes after a lead has left.
    open.push(await openWorkspaceStream(base(cloud), board));

    await post(`/workspaces/${board}/agents`, { agentId: LEAD, runtime: 'claude-code-local' });
    const lead = await openWorkspaceStream(base(cloud), board, {}, LEAD);
    await leadIs(true);

    await lead.close();
    await leadIs(false);
    expect(cloud.tasks.hasLiveAttachmentFor(board, LEAD)).toBe(true);
  });
});
