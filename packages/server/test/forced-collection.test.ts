import { describe, expect, it } from 'bun:test';
import { type ConnectionCounts, SoundTally } from '../src/connection-counts.ts';
import {
  FORCED_COLLECTION_DEFERRED_LOG_MS,
  FORCED_COLLECTION_GAP_MS,
  FORCED_COLLECTION_HEAP_BYTES,
  FORCED_COLLECTION_HELD_GAP_MS,
  ForcedCollection,
  SOUND_RECENT_MS,
} from '../src/forced-collection.ts';

const MB = 1024 * 1024;

/** A process whose heap is `state.heapMb`, and falls to `state.afterMb` when collected. */
function rig(over: { gc?: null } = {}) {
  const state = {
    now: 1_000_000,
    clock: 0,
    heapMb: 1200,
    afterMb: 300,
    arrayBuffersMb: 321,
    collections: 0,
    heapReads: 0,
    recording: 0,
    throws: false,
    sockets: { yjs: 3 } as Record<string, number>,
  };
  const lines: string[] = [];
  const sound = new SoundTally(() => state.now);
  const connections = (): ConnectionCounts => ({
    sockets: state.sockets,
    sse: { streams: 4, queuedChars: 90, maxQueuedChars: 60 },
  });
  const forced = new ForcedCollection({
    recording: () => state.recording,
    gc:
      over.gc === null
        ? null
        : () => {
            state.collections++;
            if (state.throws) throw new Error('no collector');
            state.clock += 140.4;
            state.heapMb = state.afterMb;
            state.arrayBuffersMb = 6;
          },
    readHeapBytes: () => {
      state.heapReads++;
      return state.heapMb * MB;
    },
    readBuffers: () => ({ arrayBuffers: state.arrayBuffersMb * MB, external: 40 * MB }),
    connections,
    soundWithin: (ms) => sound.within(ms),
    now: () => state.now,
    perfNow: () => state.clock,
    write: (line) => lines.push(line),
  });
  return { state, lines, forced, sound };
}

describe('ForcedCollection', () => {
  it('collects a heap over the threshold and says what it freed', () => {
    const r = rig();
    expect(r.forced.check()).toBe(
      '[mem] forced collection heap=1200->300 MB arrayBuffers=321->6 MB external=40->40 MB ' +
        'took=140 ms result=freed baseline=300MB sockets=yjs:3 sseStreams=4 sseQueuedChars=90 sseQueuedMax=60',
    );
    expect(r.lines).toHaveLength(1);
    expect(r.state.collections).toBe(1);
  });

  it('leaves a heap at or under the threshold alone', () => {
    const r = rig();
    r.state.heapMb = FORCED_COLLECTION_HEAP_BYTES / MB;
    expect(r.forced.check()).toBeNull();
    expect(r.state.collections).toBe(0);
    expect(r.lines).toEqual([]);
  });

  it('waits out the gap before the next one, without reading the heap', () => {
    const r = rig();
    r.forced.check();
    r.state.heapMb = 1200;
    const reads = r.state.heapReads;
    r.state.now += FORCED_COLLECTION_GAP_MS - 1;
    expect(r.forced.check()).toBeNull();
    expect(r.state.heapReads).toBe(reads);
    r.state.now += 1;
    expect(r.forced.check()).toContain('result=freed');
    expect(r.state.collections).toBe(2);
  });

  it('says held and waits hours when the collection frees little', () => {
    const r = rig();
    r.state.afterMb = 1100;
    expect(r.forced.check()).toContain('heap=1200->1100 MB');
    expect(r.lines[0]).toContain('result=held');
    r.state.now += FORCED_COLLECTION_HELD_GAP_MS - 1;
    expect(r.forced.check()).toBeNull();
    r.state.now += 1;
    r.state.afterMb = 300;
    expect(r.forced.check()).toContain('result=freed');
    // Having freed memory, it is back to the short gap.
    r.state.heapMb = 1200;
    r.state.now += FORCED_COLLECTION_GAP_MS;
    expect(r.forced.check()).toContain('result=freed');
  });

  it('waits while a meeting records, says so once, and collects at the first quiet check', () => {
    const r = rig();
    r.state.recording = 1;
    expect(r.forced.check()).toBe(
      '[mem] forced collection deferred heap=1200 MB for=meeting:1 waited=0min',
    );
    expect(r.forced.check()).toBeNull();
    expect(r.state.collections).toBe(0);
    r.state.recording = 0;
    expect(r.forced.check()).toContain('result=freed');
    expect(r.lines).toHaveLength(2);
  });

  it('repeats the waiting line each hour, with how long it has waited', () => {
    const r = rig();
    r.state.recording = 1;
    r.forced.check();
    r.state.now += FORCED_COLLECTION_DEFERRED_LOG_MS - 1;
    expect(r.forced.check()).toBeNull();
    r.state.now += 1;
    expect(r.forced.check()).toContain('for=meeting:1 waited=60min');
    expect(r.state.collections).toBe(0);
  });

  it('waits while a socket carries sound, and for a minute after the last frame', () => {
    const r = rig();
    r.sound.heard('spoken');
    r.state.now += SOUND_RECENT_MS - 1;
    expect(r.forced.check()).toContain('for=spoken waited=');
    expect(r.state.collections).toBe(0);
    r.state.now += 1;
    expect(r.forced.check()).toContain('result=freed');
  });

  it('does not wait for sound sockets that are open and silent', () => {
    const r = rig();
    r.state.sockets = { audio: 1, 'app-voice': 1, spoken: 1, voice: 1, yjs: 3 };
    expect(r.forced.check()).toContain('result=freed');
  });

  it('does nothing where there is no collector to call', () => {
    const r = rig({ gc: null });
    expect(r.forced.check()).toBeNull();
    expect(r.state.heapReads).toBe(0);
  });

  it('survives a collector that throws, and does not retry it every check', () => {
    const r = rig();
    r.state.throws = true;
    expect(r.forced.check()).toBeNull();
    expect(r.forced.check()).toBeNull();
    expect(r.state.collections).toBe(1);
  });
});
