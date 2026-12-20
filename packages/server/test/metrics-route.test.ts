/**
 * `GET /api/metrics` — what this process currently costs, on demand.
 *
 * The 2026-08-29 jetsam kill left nothing to read: the server had reached
 * 2.6 GB and the only evidence of how it got there was the absence of the
 * process. The same numbers go to the log every five minutes; this route is
 * what lets the NEXT incident be sampled over time rather than reconstructed
 * afterwards.
 *
 * The two things worth pinning are that the counts track a seeded fixture
 * (a route that always answered zero would look healthy through any storm)
 * and that it stays counts-only — no doc ids, paths or titles, which is what
 * makes it safe to serve.
 *
 * Synthetic fixture, port 0. No production server is touched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeNotesQuality } from '../src/notes-quality-store.ts';
import { type ServerHandle, createServer } from '../src/server.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

interface Metrics {
  rssMb: number;
  residentDocs: number;
  bindings: number;
  activeBindings: number;
  awareness: number;
  timers: number;
  uptimeSec: number;
  activations: { tag: string; count: number }[];
  activationsTotal: number;
  /** The note-taker's week, counts only — see the notes-quality tests for
   *  what each count means. */
  notesQuality?: {
    meetings: number;
    flagged: number;
    byFlag: Record<string, number>;
    totals: Record<string, number>;
    latenessUnknown: number;
    coverageUnknown: number;
  };
}

/** Every leaf value under a nested counts object, in no particular order. */
function numbersUnder(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [value];
  return Object.values(value as Record<string, unknown>).flatMap(numbersUnder);
}

/** The board this file's docs, tasks and reviews are filed under. */
let WS = '';

describe('GET /api/metrics', () => {
  let handle: ServerHandle;
  let dataDir: string;
  let srcDir: string;
  let base: string;

  const local = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        host: `localhost:${handle.port}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metrics-route-'));
    srcDir = mkdtempSync(join(tmpdir(), 'metrics-route-src-'));
    handle = createServer({ port: 0, dataDir });
    base = `http://127.0.0.1:${handle.port}`;
    WS = await seedBoard(base);
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(srcDir, { recursive: true, force: true });
  });

  async function metrics(): Promise<Metrics> {
    const res = await local('/api/metrics');
    expect(res.status).toBe(200);
    return (await res.json()) as Metrics;
  }

  it('counts the docs and bindings a seeded fixture actually creates', async () => {
    const before = await metrics();

    for (let i = 0; i < 5; i++) {
      const path = join(srcDir, `m-${i}.md`);
      writeFileSync(path, `# Doc ${i}\n\nbody\n`);
      const res = await local(`/workspaces/${WS}/docs`, {
        method: 'POST',
        body: JSON.stringify({ docId: `metrics-${i}`, type: 'markdown', sourceUrl: path }),
      });
      expect(res.status).toBe(200);
    }

    const after = await metrics();
    // The positive control: the numbers MOVE. A route hard-wired to zero, or
    // reading a DocStore that is not the serving one, would pass every shape
    // assertion below and fail this one.
    // Five docs plus the board workspace doc they get filed under, so the
    // doc count moves by more than five — but the BINDING count is exact:
    // a board-owned doc is never file-bound.
    expect(after.residentDocs).toBeGreaterThanOrEqual(before.residentDocs + 5);
    expect(after.bindings).toBe(before.bindings + 5);
    // Creating a doc reaches for it, so those five are in the fast lane; the
    // count is bounded by the bindings that exist either way.
    expect(after.activeBindings).toBeLessThanOrEqual(after.bindings);
    // Nobody has opened a websocket, so no doc has built an Awareness.
    expect(after.awareness).toBe(0);
    // Timers do NOT scale with the corpus — the point of the change. Right
    // after five creates the count is briefly higher: each doc has a 200ms
    // debounced `.ydoc` write pending, and those are counted honestly. What
    // must be true is that they DRAIN, leaving a constant that does not grow
    // with the number of docs.
    expect(after.timers).toBeGreaterThan(0);
    // Draining IS the assertion: poll until the count comes back to the
    // constant, and fail by timeout (naming the last count seen) if it never
    // does, which is exactly what "timers scale with the corpus" would look
    // like.
    const settled = await waitFor(
      async () => {
        const m = await metrics();
        return m.timers <= before.timers + 1 ? m : false;
      },
      { describe: 'the per-doc persist timers to drain back to a constant' },
    );
    expect(settled.residentDocs).toBe(after.residentDocs);
  });

  it('reports plausible memory and uptime', async () => {
    const m = await metrics();
    expect(m.rssMb).toBeGreaterThan(0);
    expect(m.uptimeSec).toBeGreaterThanOrEqual(0);
  });

  it('is counts only — no doc ids, paths or titles', async () => {
    const path = join(srcDir, 'secret-name.md');
    writeFileSync(path, '# Confidential heading\n\nbody\n');
    await local(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({ docId: 'metrics-leak-probe', type: 'markdown', sourceUrl: path }),
    });

    const res = await local('/api/metrics');
    const body = await res.text();
    // Control first: the doc really is on this server, so a body that leaked
    // would have something to leak.
    const docs = await (await local(`/workspaces/${WS}/docs`)).text();
    expect(docs).toContain('metrics-leak-probe');

    expect(body).not.toContain('metrics-leak-probe');
    expect(body).not.toContain('secret-name');
    expect(body).not.toContain(srcDir);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'activations' || key === 'loads') continue;
      // `notesQuality`, `blockingWait`, `residentBy`, `coldThreads` and
      // `uncollected` are
      // nested counts; every leaf under them is still a number, which is what
      // keeps the no-identifiers promise true as the rollups grow fields.
      const nested = ['notesQuality', 'blockingWait', 'residentBy', 'coldThreads', 'uncollected'];
      if (nested.includes(key)) {
        for (const leaf of numbersUnder(value)) expect(typeof leaf).toBe('number');
        continue;
      }
      expect(typeof value).toBe('number');
    }
    // `activations` is the one non-scalar field: source locations and counts.
    // A tag is a repo-relative path into `packages/` and nothing else — never
    // an absolute host path, and never anything derived from a doc.
    // `loads` is the same shape for the same reason: who loaded each doc.
    const activations = parsed.activations as { tag: string; count: number }[];
    const loads = parsed.loads as { tag: string; count: number }[];
    expect(Array.isArray(activations)).toBe(true);
    expect(Array.isArray(loads)).toBe(true);
    // Control: the doc posted above was loaded, so `loads` has a row to judge.
    expect(loads.length).toBeGreaterThan(0);
    for (const row of [...activations, ...loads]) {
      expect(typeof row.count).toBe('number');
      expect(row.tag).toMatch(/^(packages\/[\w./-]+:\d+|external|unknown|other)$/);
      expect(row.tag.startsWith('/')).toBe(false);
    }
  });

  it('names the caller that put a binding in the fast lane', async () => {
    const path = join(srcDir, 'attributed.md');
    writeFileSync(path, '# Doc\n\nbody\n');
    await local(`/workspaces/${WS}/docs`, {
      method: 'POST',
      body: JSON.stringify({ docId: 'metrics-attributed', type: 'markdown', sourceUrl: path }),
    });
    handle.docStore.resetDerivedCaches();

    const before = await metrics();
    // Reading a doc over HTTP is a genuine access, and the route that serves
    // it lives in routes/docs.ts — so that is the file the tag must name.
    // (It read `server.ts` until the doc routes were extracted; the tag
    // follows the route, which is the whole point of attributing by file.)
    expect((await local(`/workspaces/${WS}/docs/metrics-attributed?format=json`)).status).toBe(200);
    const after = await metrics();

    // Positive control: the read really did activate something. Without it,
    // an attribution map that never records anything would pass every shape
    // assertion below.
    expect(after.activeBindings).toBeGreaterThan(before.activeBindings);
    expect(after.activationsTotal).toBeGreaterThan(before.activationsTotal);
    const top = after.activations[0];
    expect(top).toBeDefined();
    expect(top?.tag).toContain('packages/server/src/routes/docs.ts:');
    expect(top?.count).toBeGreaterThan(0);
  });

  it('counts a meeting whose notes could not be read as unknown coverage', async () => {
    // THE OTHER SIDE of the field above, and the reason it exists. This
    // meeting's uncovered count is null rather than 262, so it adds nothing
    // to the totals — and without `coverageUnknown` its absence from them
    // would be indistinguishable from a week in which it went well.
    writeNotesQuality(dataDir, {
      docId: 'd-mtg',
      meetingId: 'm-mtg-2',
      at: Date.now(),
      bullets: 0,
      duplicateBulletLines: 0,
      duplicateHeadings: 0,
      longRuns: 0,
      unknownVoices: 0,
      ideas: 262,
      coverageSource: 'unreadable',
      uncoveredIdeas: null,
      uncoveredShare: null,
      lateShare: null,
      lateMedianMs: null,
      flags: ['notes-unread'],
    });

    const m = await metrics();
    expect(m.notesQuality?.meetings).toBe(1);
    expect(m.notesQuality?.coverageUnknown).toBe(1);
    expect(m.notesQuality?.byFlag['notes-unread']).toBe(1);
    expect(m.notesQuality?.totals.ideas).toBe(0);
    expect(m.notesQuality?.totals.uncoveredIdeas).toBe(0);
  });

  it('carries the note-taker’s week, and names no meeting in it', async () => {
    // A meeting that went badly, as its stop would have left it.
    writeNotesQuality(dataDir, {
      docId: 'd-mtg',
      meetingId: 'm-mtg-1',
      at: Date.now(),
      bullets: 5,
      duplicateBulletLines: 4,
      duplicateHeadings: 0,
      longRuns: 1,
      unknownVoices: 2,
      ideas: 12,
      uncoveredIdeas: 9,
      uncoveredShare: 0.75,
      lateShare: null,
      lateMedianMs: null,
      flags: ['duplicate-bullets', 'unknown-speakers'],
    });

    const m = await metrics();
    // Positive control: the field is not a constant zero — it read the
    // record this test just wrote.
    expect(m.notesQuality?.meetings).toBe(1);
    expect(m.notesQuality?.flagged).toBe(1);
    expect(m.notesQuality?.byFlag['duplicate-bullets']).toBe(1);
    expect(m.notesQuality?.totals.uncoveredIdeas).toBe(9);
    expect(m.notesQuality?.latenessUnknown).toBe(1);
    // This meeting's notes WERE read, so nothing is unknown about its
    // coverage. The field has to be here and has to be zero: a route that
    // dropped it would leave a reader unable to tell a week of good coverage
    // from a week the checker could not see.
    expect(m.notesQuality?.coverageUnknown).toBe(0);

    // And it names neither the doc nor the meeting: the route promises a body
    // with no identifiers in it, and a bad meeting reaches a person on the
    // row its doc belongs to instead.
    const body = await (await local('/api/metrics')).text();
    expect(body).not.toContain('d-mtg');
    expect(body).not.toContain('m-mtg-1');
  });
});
