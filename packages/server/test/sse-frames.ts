/**
 * Read a workspace event stream the way a real attached session reads it.
 *
 * A nudge is ADDRESSED — `sendToAgent`, not a broadcast — so nothing short of
 * a held SSE stream can observe one, and three suites had grown their own
 * byte-identical copy of this reader with a comment pointing at the copy next
 * door. One copy, since the thing being read is the wire format rather than
 * anything about a particular wake.
 */
import type { SseBus } from '../src/sse.ts';
import { pollGap, waitFor } from './wait-for.ts';

export type Frame = { event: string; data?: Record<string, unknown> };

export interface FrameListener {
  /** Every non-`message` frame that has arrived so far, oldest first. */
  frames: Frame[];
  /** Resolves on the stream's first bytes, which the server writes as it
   *  registers the stream: from then on a frame sent to it arrives. */
  open: Promise<void>;
  /** The bus channel this stream is on, when its address names one board, one
   *  review or one doc. */
  channel?: string;
  /** Hang up, the way a session ending does. */
  stop: () => Promise<void>;
}

/** A board's and a review's stream are on `ws~<id>`, a doc's on its own id. */
function channelOf(url: string): string | undefined {
  const doc = /\/docs\/([^/?]+)\/events:stream/.exec(url)?.[1];
  if (doc) return decodeURIComponent(doc);
  const board = /\/workspaces\/([^/?]+)\/events:stream/.exec(url)?.[1];
  return board ? `ws~${decodeURIComponent(board)}` : undefined;
}

/** Attach to an already-open `text/event-stream` response. A doc opened by a
 *  readable name is stored, and heard, under another id: pass that one. */
export function listenFrames(res: Response, channel = channelOf(res.url)): FrameListener {
  const frames: Frame[] = [];
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let stopped = false;
  let buf = '';
  let opened: () => void = () => {};
  const open = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const pump = (async () => {
    try {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) return;
        opened();
        buf += decoder.decode(value, { stream: true });
        let sep = buf.indexOf('\n\n');
        while (sep >= 0) {
          const raw = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          sep = buf.indexOf('\n\n');
          const frame: Frame = { event: 'message' };
          for (const line of raw.split('\n')) {
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) frame.event = line.slice(6).trim();
            else if (line.startsWith('data:')) {
              try {
                frame.data = JSON.parse(line.slice(5).trimStart()) as Record<string, unknown>;
              } catch {}
            }
          }
          if (frame.event !== 'message') frames.push(frame);
        }
      }
    } catch {
    } finally {
      // A stream that ended unread has nothing more to wait for.
      opened();
    }
  })();
  return {
    frames,
    open,
    ...(channel ? { channel } : {}),
    stop: async () => {
      stopped = true;
      await reader.cancel().catch(() => {});
      await pump;
    },
  };
}

/**
 * Wait until at least `n` frames of `event` have arrived, or give up.
 *
 * A fixed settle is a bet that this machine delivers an SSE frame inside that
 * window, and under a full-suite load it does not — which shows up as a wake
 * test failing on a branch that never touched the wake. Polling asserts the
 * same thing without the bet, and it cannot make a SILENCE test pass by
 * accident: a test expecting nothing still waits a fixed window and then
 * looks.
 *
 * The default is generous because a poll costs nothing when the answer is
 * already there — it returns on the first pass. The number is sized for this
 * machine under a full parallel agent load, where an HTTP round trip that
 * normally takes 3ms has been seen to take seconds.
 */
export async function waitForFrames(
  frames: readonly Frame[],
  event: string,
  n: number,
  timeoutMs = 15_000,
): Promise<Frame[]> {
  const deadline = Date.now() + timeoutMs;
  for (let retry = 0; ; retry++) {
    const got = frames.filter((f) => f.event === event);
    if (got.length >= n || Date.now() > deadline) return got;
    await new Promise((r) => setTimeout(r, pollGap(retry)));
  }
}

/** Never sent by the server, so finding it can only mean a test put it there. */
const MARKER_EVENT = 'test.marker';

export interface StreamMarkers {
  /** Pass to `createServer`, again for each server a test starts. */
  observeBus: (bus: SseBus) => void;
  /**
   * Everything this stream was sent before now.
   *
   * A marker goes down the stream's own channel and this waits for it. The bus
   * writes each stream in order, so when the marker is in, every frame sent
   * before it is in too, and a frame missing from the answer was never sent.
   * A fixed wait can only say that it had not come yet.
   *
   * It answers for what was sent BEFORE the call. Work the server does later,
   * on a timer or after an await, has to be waited past first.
   */
  before: (stream: FrameListener) => Promise<Frame[]>;
}

/** The marker sender for one test file's servers. */
export function streamMarkers(): StreamMarkers {
  let current: SseBus | undefined;
  let sent = 0;
  return {
    observeBus: (bus) => {
      current = bus;
    },
    before: async (stream) => {
      const { channel, frames } = stream;
      if (!current || !channel) throw new Error('a marker needs a server and a board stream');
      const marker = ++sent;
      const at = () =>
        frames.findIndex((f) => f.event === MARKER_EVENT && f.data?.marker === marker);
      const frame = { event: MARKER_EVENT, marker };
      current.broadcastTransient(channel, frame);
      await waitFor(() => at() >= 0, { describe: `marker ${marker} on ${channel}` });
      const index = at();
      // Taken out again, so a count over the stream is of the server's frames.
      frames.splice(index, 1);
      return frames.slice(0, index);
    },
  };
}
