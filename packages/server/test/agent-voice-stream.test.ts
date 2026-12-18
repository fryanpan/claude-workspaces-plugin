/**
 * `agentStream(...).heard(transcript)`: the frame for one question, matched
 * as frames arrive. The browser drivers that ask several questions in a row
 * wait on it, so it must hand back each question's own frame, and say so
 * promptly when the stream it waits on goes away.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { agentStream } from './agent-voice-stream.ts';

/** A board stream the test writes frames into by hand. */
function fakeBoard() {
  let push: (frame: Record<string, unknown>) => void = () => {};
  const server = Bun.serve({
    port: 0,
    fetch() {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          const enc = new TextEncoder();
          push = (frame) => c.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
          c.enqueue(enc.encode(': open\n\n'));
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    say: (queueId: string, transcript: string) =>
      push({ event: 'voice.request', queueId, transcript }),
    other: () => push({ event: 'task.updated', transcript: 'not a voice frame' }),
    stop: () => server.stop(true),
  };
}

const open: Array<{ close(): void; stop?(): void }> = [];
afterEach(() => {
  for (const o of open.splice(0)) {
    o.close();
    o.stop?.();
  }
});

describe('agentStream heard', () => {
  it('returns each question’s own frame when earlier questions are held', async () => {
    const board = fakeBoard();
    const lead = await agentStream(board.base, 'board-a', 'harborlight-lead');
    open.push({ close: lead.close, stop: board.stop });
    const asked = ['open', 'closed', 'left', 'open at 430', 'closed at 430', 'left at 430'];
    for (const [i, way] of asked.entries()) {
      const said = `Where is the summary, ${way}?`;
      const waiting = lead.heard(said, 5_000);
      board.other();
      board.say(`vt-${i}`, said);
      const frame = await waiting;
      expect(frame.queueId).toBe(`vt-${i}`);
      expect(frame.transcript).toBe(said);
    }
    expect(lead.voice.map((v) => v.queueId)).toEqual(asked.map((_, i) => `vt-${i}`));
  });

  it('returns a frame that arrived before the call', async () => {
    const board = fakeBoard();
    const lead = await agentStream(board.base, 'board-b', 'harborlight-lead');
    open.push({ close: lead.close, stop: board.stop });
    board.say('vt-early', 'is Riverbend done?');
    // Wait on the stream itself rather than a clock.
    const later = lead.heard('and Saltmarsh?', 5_000);
    board.say('vt-later', 'and Saltmarsh?');
    await later;
    expect((await lead.heard('is Riverbend done?', 5_000)).queueId).toBe('vt-early');
  });

  it('rejects, naming what it holds, when the question never comes', async () => {
    const board = fakeBoard();
    const lead = await agentStream(board.base, 'board-c', 'harborlight-lead');
    open.push({ close: lead.close, stop: board.stop });
    board.say('vt-1', 'is Saltmarsh signed up?');
    await lead.heard('is Saltmarsh signed up?', 5_000);
    await expect(lead.heard('something nobody said', 50)).rejects.toThrow(
      /never heard "something nobody said".*is Saltmarsh signed up\?/,
    );
  });

  it('rejects a pending wait when the stream is closed, rather than at its bound', async () => {
    const board = fakeBoard();
    const lead = await agentStream(board.base, 'board-d', 'harborlight-lead');
    open.push({ close: () => {}, stop: board.stop });
    const waiting = lead.heard('is Harborlight live?', 60_000);
    lead.close();
    await expect(waiting).rejects.toThrow(/stream was closed/);
  });
});
