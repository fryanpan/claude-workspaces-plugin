/**
 * The marker that proves a stream silent (`streamMarkers`): it has to answer
 * with every frame sent before it, wait for a stream that is behind, and leave
 * nothing of its own in the list a test counts.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.ts';
import { SseBus } from '../src/sse.ts';
import { type Frame, type FrameListener, listenFrames, streamMarkers } from './sse-frames.ts';
import { seedBoard } from './workspace-seed.ts';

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

  it('hears a wake the server did send, on an agent stream, a page stream and a doc stream', async () => {
    // Every silence test rests on this: had the wake gone out, the marker
    // behind it would have brought it in. Sent here by the same two bus calls
    // the server's own wakes and broadcasts use.
    const dataDir = mkdtempSync(join(tmpdir(), 'stream-markers-'));
    const markers = streamMarkers();
    let bus: SseBus | undefined;
    const handle = createServer({
      port: 0,
      dataDir,
      observeBus: (b) => {
        bus = b;
        markers.observeBus(b);
      },
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const streams: FrameListener[] = [];
    try {
      const board = await seedBoard(base);
      const path = join(dataDir, 'tide-table.md');
      writeFileSync(path, '# Harborlight tides\n');
      const filed = await fetch(`${base}/workspaces/${board}/docs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ docId: 'tide-table', sourceUrl: path, title: 'tide-table' }),
      });
      expect(filed.status).toBe(200);
      const docId = handle.docStore.get('tide-table')?.docId ?? '';
      const listen = async (path: string, channel?: string) => {
        const stream = listenFrames(await fetch(`${base}/workspaces/${path}`), channel);
        streams.push(stream);
        await stream.open;
        return stream;
      };
      const agent = await listen(`${board}/events:stream?agentId=agent-riverbend`);
      const page = await listen(`${board}/events:stream`);
      const doc = await listen(`${board}/docs/tide-table/events:stream`, docId);
      // Only the two sent below: a page also hears agents come and go.
      const heard = async (stream: FrameListener) =>
        (await markers.before(stream))
          .map((f) => f.event)
          .filter((e) => e === 'workspace.stalled' || e === 'thread.created');

      bus?.sendToAgent(`ws~${board}`, 'agent-riverbend', { event: 'workspace.stalled' });
      expect(await heard(agent)).toEqual(['workspace.stalled']);
      // Addressed to the agent, so the page beside it heard nothing.
      expect(await heard(page)).toEqual([]);

      bus?.broadcast(`ws~${board}`, { event: 'thread.created' });
      expect(await heard(agent)).toEqual(['workspace.stalled', 'thread.created']);
      expect(await heard(page)).toEqual(['thread.created']);

      expect(await heard(doc)).toEqual([]);
      bus?.broadcast(docId, { event: 'thread.created' });
      expect(await heard(doc)).toEqual(['thread.created']);
    } finally {
      for (const stream of streams) await stream.stop();
      await handle.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
