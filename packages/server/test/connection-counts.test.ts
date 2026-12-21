import { describe, expect, it } from 'bun:test';
import { SocketTally, formatConnectionCounts, openSockets } from '../src/connection-counts.ts';
import { MemoryLog } from '../src/memory-log.ts';
import { createSocketHandlers } from '../src/socket-handlers.ts';

describe('SocketTally', () => {
  it('counts what is open by kind and forgets a kind with none left', () => {
    const t = new SocketTally();
    t.opened('yjs');
    t.opened('yjs');
    t.opened('audio');
    expect(t.counts()).toEqual({ audio: 1, yjs: 2 });
    t.closed('audio');
    t.closed('yjs');
    expect(t.counts()).toEqual({ yjs: 1 });
  });

  it('is fed by the socket handlers, an unnamed kind counting as yjs', () => {
    const none = {} as never;
    const handlers = createSocketHandlers({
      docStore: { get: () => undefined, notePersonLeft: () => {} } as never,
      meetingRelay: none,
      recallRelay: { onSocketClose: () => {} } as never,
      voiceRelay: none,
      spokenRelay: none,
      appVoiceRelay: none,
      appStateRelay: none,
    });
    type Ws = Parameters<NonNullable<typeof handlers.open>>[0];
    const socket = (kind?: string) =>
      ({ data: { docId: 'riverbend', kind, token: 't' }, close: () => {} }) as unknown as Ws;
    const before = openSockets.counts();
    const recall = socket('recall');
    handlers.open?.(recall);
    handlers.open?.(socket());
    expect(openSockets.counts()).toEqual({
      ...before,
      recall: (before.recall ?? 0) + 1,
      yjs: (before.yjs ?? 0) + 1,
    });
    handlers.close?.(recall, 1000, '');
    expect(openSockets.counts().recall).toBe(before.recall);
    openSockets.closed('yjs');
  });
});

describe('the connection fields', () => {
  const sse = { streams: 2, queuedChars: 70, maxQueuedChars: 50 };

  it('print counts, and none when no socket is open', () => {
    expect(formatConnectionCounts({ sockets: { audio: 1, yjs: 2 }, sse })).toBe(
      'sockets=audio:1,yjs:2 sseStreams=2 sseQueuedChars=70 sseQueuedMax=50',
    );
    expect(formatConnectionCounts({ sockets: {}, sse })).toStartWith('sockets=none ');
  });

  it('end the memory line', () => {
    const log = new MemoryLog({
      stats: () => ({
        rssMb: 100,
        residentDocs: 1,
        bindings: 0,
        activeBindings: 0,
        awareness: 0,
        timers: 0,
        activations: [],
        activationsTotal: 0,
      }),
      readFootprint: () => null,
      write: () => {},
      readHeapBytes: () => 0,
      readHeapTypes: () => null,
      readConnections: () => ({ sockets: { yjs: 2 }, sse }),
    });
    expect(log.sample()).toEndWith(' sockets=yjs:2 sseStreams=2 sseQueuedChars=70 sseQueuedMax=50');
  });
});
