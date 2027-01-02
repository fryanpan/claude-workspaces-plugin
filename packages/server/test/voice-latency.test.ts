/**
 * The time from a spoken request reaching an agent's stream to that agent's
 * `answer_voice`, per board and agent, read on the loopback
 * `GET /api/voice/latency`. Fake engines; every name is a house fixture.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VOICE_LATENCY_PATH, handleVoiceLatencyRoute } from '../src/routes/voice-latency.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import type { TranscriptionEngine } from '../src/transcribe.ts';
import {
  PENDING_MAX,
  PENDING_TTL_MS,
  VOICE_LATENCY_KEEP,
  VoiceLatency,
  type VoiceLatencyRow,
  percentile,
} from '../src/voice-latency.ts';
import { agentStream } from './agent-voice-stream.ts';
import { waitFor } from './wait-for.ts';

setDefaultTimeout(30_000);

describe('VoiceLatency', () => {
  it('keeps each board’s and agent’s answer times, with the median and p90 over them', () => {
    let now = 0;
    const l = new VoiceLatency(() => now);
    for (let i = 1; i <= 10; i++) {
      now = i * 1000;
      l.emitted('w1', `q${i}`);
      now += i * 100;
      expect(l.answered('w1', `q${i}`, 'lead')).toBe(i * 100);
    }
    now = 50_000;
    l.emitted('w2', 'q1');
    now = 50_700;
    l.answered('w2', 'q1', 'helper');
    const rows = l.read();
    expect(rows.find((r) => r.workspaceId === 'w1')).toMatchObject({
      agentId: 'lead',
      count: 10,
      medianMs: 500,
      p90Ms: 900,
      lastMs: 1000,
    });
    expect(rows.find((r) => r.workspaceId === 'w2')).toMatchObject({
      agentId: 'helper',
      count: 1,
      medianMs: 700,
      p90Ms: 700,
    });
  });

  it('counts from the first emit, once per answer, and not a request it never saw', () => {
    let now = 0;
    const l = new VoiceLatency(() => now);
    l.emitted('w1', 'q1');
    now = 400;
    l.emitted('w1', 'q1'); // re-offered: still the same request
    now = 1000;
    expect(l.answered('w1', 'q1', 'lead')).toBe(1000);
    expect(l.answered('w1', 'q1', 'lead')).toBeUndefined();
    expect(l.answered('w1', 'never-sent', 'lead')).toBeUndefined();
    expect(l.read()[0]?.count).toBe(1);
  });

  it('is bounded: the last answers per agent, and pending requests by count and age', () => {
    let now = 0;
    const l = new VoiceLatency(() => now);
    for (let i = 0; i < VOICE_LATENCY_KEEP + 5; i++) {
      l.emitted('w1', `q${i}`);
      l.answered('w1', `q${i}`, 'lead');
    }
    expect(l.read()[0]?.count).toBe(VOICE_LATENCY_KEEP);
    l.emitted('w1', 'old');
    now = PENDING_TTL_MS + 1;
    l.emitted('w1', 'new');
    expect(l.answered('w1', 'old', 'lead')).toBeUndefined();
    for (let i = 0; i <= PENDING_MAX; i++) l.emitted('w1', `flood${i}`);
    expect(l.answered('w1', 'new', 'lead')).toBeUndefined();
    expect(l.answered('w1', `flood${PENDING_MAX}`, 'lead')).toBe(0);
  });

  it('an answer after the pending window is not counted, pruned or not', () => {
    let now = 0;
    const l = new VoiceLatency(() => now);
    l.emitted('w1', 'q1');
    now = PENDING_TTL_MS + 1;
    expect(l.answered('w1', 'q1', 'lead')).toBeUndefined();
    expect(l.read()).toEqual([]);
  });

  it('a request settled silently stops waiting and is not counted', () => {
    let now = 0;
    const l = new VoiceLatency(() => now);
    l.emitted('w1', 'q1');
    now = 300;
    l.settledSilently('w1', 'q1');
    expect(l.answered('w1', 'q1', 'lead')).toBeUndefined();
    expect(l.read()).toEqual([]);
  });

  it('times the first reply apart from the result, and a lone answer is its own first', () => {
    let now = 0;
    const l = new VoiceLatency(() => now);
    l.emitted('w1', 'q1');
    now = 2_000;
    expect(l.firstReply('w1', 'q1', 'lead')).toBe(2_000);
    now = 3_000;
    // A second one is not the first words the person heard.
    expect(l.firstReply('w1', 'q1', 'lead')).toBeUndefined();
    now = 40_000;
    expect(l.answered('w1', 'q1', 'lead')).toBe(40_000);
    l.emitted('w1', 'q2');
    now = 46_000;
    l.answered('w1', 'q2', 'lead');
    expect(l.read()).toEqual([
      {
        workspaceId: 'w1',
        agentId: 'lead',
        count: 2,
        medianMs: 6_000,
        p90Ms: 40_000,
        lastMs: 6_000,
        lastAt: 46_000,
        first: { count: 2, early: 1, medianMs: 2_000, p90Ms: 6_000, lastMs: 6_000 },
      },
    ]);
  });

  it('a first reply restarts the pending window, and the result still counts in full', () => {
    let now = 0;
    const l = new VoiceLatency(() => now);
    l.emitted('w1', 'q1');
    now = PENDING_TTL_MS - 1;
    l.firstReply('w1', 'q1', 'lead');
    now = PENDING_TTL_MS + 1;
    l.emitted('w1', 'other');
    expect(l.answered('w1', 'q1', 'lead')).toBe(PENDING_TTL_MS + 1);
  });

  it('nearest-rank percentiles', () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4], 0.9)).toBe(4);
  });
});

describe('GET /api/voice/latency', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let base: string;
  let boardId = '';
  let lead: Awaited<ReturnType<typeof agentStream>>;
  const listener: TranscriptionEngine = {
    name: 'fake',
    async open() {
      return { send: () => {}, close: async () => {} };
    },
  };
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const read = async (): Promise<VoiceLatencyRow[]> => {
    const r = await fetch(`${base}/api/voice/latency`);
    expect(r.status).toBe(200);
    return ((await r.json()) as { rows: VoiceLatencyRow[] }).rows;
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cw-voice-latency-'));
    handle = createServer({
      port: 0,
      dataDir,
      spokenReply: { listener, voices: { 1: null, 2: null }, gemini: null },
    });
    base = `http://127.0.0.1:${handle.port}`;
    const ws = await post('/workspaces', { name: 'Harborlight' });
    boardId = ((await ws.json()) as { workspace: { id: string } }).workspace.id;
    handle.tasks.attachAgent(boardId, {
      agentId: 'harborlight-lead',
      agentName: 'Harborlight Lead',
      runtime: 'claude-code-local',
    });
    lead = await agentStream(base, boardId, 'harborlight-lead');
    await waitFor(() => handle.tasks.hasLiveAttachment(boardId), { describe: 'lead live' });
  });

  afterAll(async () => {
    lead.close();
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('records the router’s hand-off and a turn said to the agent, once each is answered', async () => {
    expect(await read()).toEqual([]);
    const r = await post(`/workspaces/${boardId}/voice`, {
      transcript: 'check the Riverbend fares',
      author: { id: 'known-alice', name: 'Alice', kind: 'known' },
    });
    const routed = (await r.json()) as { route: string; queueId?: string };
    expect(routed.route).toBe('agent');
    // Asked but not answered: nothing to report yet.
    expect(await read()).toEqual([]);
    const answer = await post(`/workspaces/${boardId}/voice-queue/${routed.queueId}/answer`, {
      agentId: 'harborlight-lead',
      text: 'Twelve dollars.',
    });
    expect(answer.status).toBe(200);
    const rows = await read();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workspaceId: boardId, agentId: 'harborlight-lead', count: 1 });
    expect(rows[0]?.medianMs).toBe(rows[0]?.p90Ms ?? -1);

    // A typed lead-chat message is a voice.request to the lead by name.
    const sent = await post(`/workspaces/${boardId}/lead-chat`, {
      text: 'and Saltmarsh?',
      author: { id: 'known-alice', name: 'Alice', kind: 'known' },
    });
    expect(sent.ok).toBe(true);
    await waitFor(() => lead.voice.some((v) => v.transcript === 'and Saltmarsh?'), {
      describe: 'the lead got the message',
    });
    const queueId = lead.voice.find((v) => v.transcript === 'and Saltmarsh?')?.queueId ?? '';
    await post(`/workspaces/${boardId}/voice-queue/${queueId}/answer`, {
      agentId: 'harborlight-lead',
      text: 'Eight.',
    });
    expect((await read())[0]?.count).toBe(2);
  });

  it('is refused to a peer that is not this machine', () => {
    const ctx = {
      voiceLatency: new VoiceLatency(),
      j: (status: number, body: unknown) => Response.json(body, { status }),
      requestAddress: () => '203.0.113.7',
    };
    const req = new Request('http://127.0.0.1/api/voice/latency');
    const row = { pattern: VOICE_LATENCY_PATH, params: {} };
    expect(handleVoiceLatencyRoute(ctx, { req, row, visitor: null })?.status).toBe(403);
    // Positive control: the same request from loopback is answered.
    const local = { ...ctx, requestAddress: () => '127.0.0.1' };
    expect(handleVoiceLatencyRoute(local, { req, row, visitor: null })?.status).toBe(200);
  });

  it('is refused through the edge and to a browser page', async () => {
    const edge = await fetch(`${base}/api/voice/latency`, { headers: { 'cf-ray': '8a1b-SJC' } });
    expect(edge.status).toBe(403);
    const page = await fetch(`${base}/api/voice/latency`, {
      headers: { origin: base },
    });
    expect(page.status).toBe(403);
    const write = await fetch(`${base}/api/voice/latency`, { method: 'POST' });
    expect(write.status).not.toBe(200);
  });
});
