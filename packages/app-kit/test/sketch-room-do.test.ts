/**
 * A shared sketch through one hibernating Durable Object in a real workerd,
 * with the page clients a Worker app's page runs: the components package's
 * sketch model on `connectDoc`, and `connectPresence`.
 *
 *  - a stroke drawn on one page reaches another;
 *  - a stroke outlives every page closing and the object being evicted, and
 *    a page that reconnects gets it back;
 *  - presence shows who joined and drops who left, and a hibernation that
 *    keeps the sockets keeps the spots too.
 */
import { createSketch } from '@claude-workspaces/components/sketch-model';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type PresenceHandle, connectPresence } from '../src/client/presence.ts';
import { type DocSync, connectDoc } from '../src/client/sync.ts';
import { until } from './poll.ts';
import { type LocalWorker, hibernate, startWorker } from './workerd-harness.ts';

let worker: LocalWorker;
const open: Array<{ close(): void }> = [];

const LINE: Array<[number, number]> = [
  [-122.43, 37.76],
  [-122.42, 37.765],
  [-122.41, 37.77],
];

function doc(room: string, user: string): DocSync {
  const sync = connectDoc(`${worker.ws}/rooms/${room}/ws?user=${user}`, {
    retryMs: 50,
    maxRetryMs: 200,
  });
  open.push(sync);
  return sync;
}

function presence(room: string, user: string): PresenceHandle {
  const p = connectPresence(`${worker.ws}/rooms/${room}/presence?user=${user}`, {
    retryMs: 50,
    maxRetryMs: 200,
  });
  open.push(p);
  return p;
}

const get = async (path: string): Promise<string> => (await fetch(`${worker.http}${path}`)).text();
const names = (p: PresenceHandle): string[] => p.here().map((x) => x.name);

beforeAll(async () => {
  worker = await startWorker('sketch-worker.ts', { ROOM: 'SketchRoom' });
}, 60_000);

afterAll(async () => {
  for (const s of open) s.close();
  await worker?.dispose();
});

describe('a shared sketch in a Durable Object', { timeout: 20_000 }, () => {
  it('gives a stroke drawn on one page to another', async () => {
    const a = doc('harborlight', 'alice');
    const b = doc('harborlight', 'bob');
    await Promise.all([a.synced, b.synced]);
    const alice = createSketch(a.doc, { me: { id: 'alice', name: 'Alice' } });
    const bob = createSketch(b.doc, { me: { id: 'bob', name: 'Bob' } });
    const layer = alice.addLayer({ name: 'Ideas' });
    const id = alice.addStroke({
      layerId: layer,
      color: '#4269d0',
      kind: 'freehand',
      coordinates: LINE,
    });
    await until('bob to see alice’s stroke', () => bob.stroke(id as string) !== null);
    expect(bob.stroke(id as string)?.coordinates).toEqual(LINE);
    expect(bob.stroke(id as string)?.createdByName).toBe('Alice');
    // And back: bob erases it, alice sees it go.
    bob.deleteStrokes([id as string]);
    await until('alice to see the stroke erased', () => alice.strokes().length === 0);
  });

  it('keeps a stroke when every page has gone and the object is evicted', async () => {
    const a = doc('riverbend', 'alice');
    await a.synced;
    const alice = createSketch(a.doc, { me: { id: 'alice' } });
    const id = alice.addStroke({
      layerId: alice.ensureLayer(),
      color: '#3ca951',
      kind: 'line',
      coordinates: LINE,
    });
    await until(
      'the server to hold the stroke',
      async () => (await get('/rooms/riverbend/strokes')) === '1',
    );
    a.close();
    const before = await get('/rooms/riverbend/instance');
    await hibernate(worker, 'SketchRoom', 'riverbend');
    expect(await get('/rooms/riverbend/instance')).not.toBe(before);

    const again = doc('riverbend', 'alice');
    await again.synced;
    const reopened = createSketch(again.doc, { me: { id: 'alice' } });
    expect(reopened.stroke(id as string)?.kind).toBe('line');
  });

  it('shows who joined and drops who left', async () => {
    const alice = presence('saltmarsh', 'alice');
    alice.publish({ layer: 'L1' });
    await until('alice to be in the room', async () =>
      (await get('/rooms/saltmarsh/here')).includes('alice'),
    );
    const bob = presence('saltmarsh', 'bob');
    bob.publish({ layer: 'L2' });
    await until('alice to see bob join', () => names(alice).includes('bob'));
    await until('bob to see alice', () => names(bob).includes('alice'));
    expect(bob.here().find((p) => p.id === 'alice')?.spot).toEqual({ layer: 'L1' });
    expect(alice.role()).toBe('edit');
    expect(names(alice)).not.toContain('alice');

    bob.close();
    await until('alice to see bob leave', () => !names(alice).includes('bob'));
  });

  it('keeps presence across a hibernation that keeps the sockets', async () => {
    const alice = presence('harborlight-presence', 'alice');
    const bob = presence('harborlight-presence', 'bob');
    alice.publish({ layer: 'L1' });
    bob.publish({ layer: 'L2' });
    await until('both in the room', async () => {
      const here = JSON.parse(await get('/rooms/harborlight-presence/here')) as unknown[];
      return here.length === 2;
    });
    await until('alice to see bob', () => names(alice).includes('bob'));

    await hibernate(worker, 'SketchRoom', 'harborlight-presence');

    // A woken object put both back, with the spots they announced.
    const here = JSON.parse(await get('/rooms/harborlight-presence/here')) as Array<{
      id: string;
      spot: unknown;
    }>;
    expect(here.map((p) => [p.id, p.spot])).toEqual([
      ['alice', { layer: 'L1' }],
      ['bob', { layer: 'L2' }],
    ]);
    // And it still announces: bob moves, alice hears it from the new instance.
    bob.publish({ layer: 'L3' });
    await until(
      'alice to see bob’s new spot',
      () => (alice.here().find((p) => p.id === 'bob')?.spot as { layer?: string })?.layer === 'L3',
    );
    expect(alice.status()).toBe('synced');
  });

  it('shows each person once, at the spot of the tab that moved last', async () => {
    const tab1 = presence('twotabs', 'alice');
    const tab2 = presence('twotabs', 'alice');
    tab1.publish({ layer: 'A' });
    await until('tab 1 in the room', async () =>
      (await get('/rooms/twotabs/here')).includes('"A"'),
    );
    tab2.publish({ layer: 'B' });
    await until('tab 2 moved', async () => (await get('/rooms/twotabs/here')).includes('"B"'));
    await new Promise((r) => setTimeout(r, 250)); // past the per-person rate
    tab1.publish({ layer: 'C' });
    await until('tab 1 moved last', async () => (await get('/rooms/twotabs/here')).includes('"C"'));
    const here = JSON.parse(await get('/rooms/twotabs/here')) as Array<{ spot: unknown }>;
    expect(here.map((p) => p.spot)).toEqual([{ layer: 'C' }]);

    // And after the object sleeps and wakes, the same tab still wins.
    await hibernate(worker, 'SketchRoom', 'twotabs');
    const woken = JSON.parse(await get('/rooms/twotabs/here')) as Array<{ spot: unknown }>;
    expect(woken.map((p) => p.spot)).toEqual([{ layer: 'C' }]);
  });

  it('saves a doc larger than one SQLite value, and a smaller one over it', async () => {
    const res = (await (
      await fetch(`${worker.http}/rooms/bigroom/bigstore?bytes=${5_000_000}`)
    ).json()) as {
      same?: boolean;
      after?: number;
      error?: string;
    };
    expect(res).toEqual({ same: true, after: 10 });
  });

  it('keeps the saved state when a write fails partway through its pieces', async () => {
    const res = await (await fetch(`${worker.http}/rooms/failroom/failstore`)).json();
    expect(res).toEqual({ threw: true, length: 10, same: true });
  });
});
