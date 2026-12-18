/**
 * The marker that proves a stream silent (`streamMarkers`): it has to answer
 * with every frame sent before it, wait for a stream that is behind, and leave
 * nothing of its own in the list a test counts.
 */
import { describe, expect, it } from 'bun:test';
import { SseBus } from '../src/sse.ts';
import { type Frame, type FrameListener, listenFrames, streamMarkers } from './sse-frames.ts';

const CHANNEL = 'ws~board-1';

/** A stream on the bus whose frames arrive only when `deliver` is called. */
function heldStream(bus: SseBus): FrameListener & { deliver: () => void } {
  const frames: Frame[] = [];
  const held: Frame[] = [];
  bus.add(CHANNEL, {
    write: (event, payload) => {
      held.push({ event, data: payload as Record<string, unknown> });
    },
    close: () => {},
  });
  return {
    frames,
    open: Promise.resolve(),
    channel: CHANNEL,
    deliver: () => {
      frames.push(...held.splice(0));
    },
    stop: async () => {},
  };
}

describe('streamMarkers', () => {
  it('answers with what the stream was sent, and removes its own frame', async () => {
    const bus = new SseBus();
    const markers = streamMarkers();
    markers.observeBus(bus);
    const stream = heldStream(bus);
    bus.broadcastTransient(CHANNEL, { event: 'tide.turned' });
    const seen = markers.before(stream);
    stream.deliver();
    expect((await seen).map((f) => f.event)).toEqual(['tide.turned']);
    expect(stream.frames.map((f) => f.event)).toEqual(['tide.turned']);
  });

  it('does not answer while the stream still owes frames', async () => {
    const bus = new SseBus();
    const markers = streamMarkers();
    markers.observeBus(bus);
    const stream = heldStream(bus);
    bus.broadcastTransient(CHANNEL, { event: 'tide.turned' });
    let answered = false;
    const seen = markers.before(stream).then((frames) => {
      answered = true;
      return frames;
    });
    for (let turn = 0; turn < 20; turn++) await new Promise((r) => setImmediate(r));
    // A fixed wait would have read an empty list here and called it silence.
    expect(answered).toBe(false);
    expect(stream.frames).toEqual([]);
    stream.deliver();
    expect((await seen).map((f) => f.event)).toEqual(['tide.turned']);
  });

  it('leaves out a frame sent after the marker', async () => {
    const bus = new SseBus();
    const markers = streamMarkers();
    markers.observeBus(bus);
    const stream = heldStream(bus);
    const seen = markers.before(stream);
    bus.broadcastTransient(CHANNEL, { event: 'tide.turned' });
    stream.deliver();
    expect(await seen).toEqual([]);
    expect(stream.frames.map((f) => f.event)).toEqual(['tide.turned']);
  });

  it('refuses a stream whose address names no board', async () => {
    const markers = streamMarkers();
    markers.observeBus(new SseBus());
    const stream = listenFrames(new Response('event: tide.turned\ndata: {}\n\n'));
    await expect(markers.before(stream)).rejects.toThrow('a marker needs');
    await stream.stop();
  });
});
