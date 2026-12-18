/**
 * An agent's own board stream for a voice test: every `voice.request` it is
 * sent, kept in order. Shared by the converse-socket and voice-API tests.
 */

export interface VoiceFrame {
  transcript?: string;
  to?: string;
  queueId?: string;
  conversationId?: string;
  conversation?: Array<{ from: string; text: string }>;
  actor?: { id?: string; name?: string };
  context?: {
    surface?: string;
    link?: string;
    chatOpen?: boolean;
    docId?: string;
    visibleHeading?: string;
  };
}

/** One `heard` call still waiting: the transcript it waits for, as data. */
interface Waiter {
  transcript: string;
  resolve: (frame: VoiceFrame) => void;
  reject: (why: Error) => void;
}

/** An agent's own board stream, keeping every `voice.request` it is sent. */
export async function agentStream(base: string, workspaceId: string, agentId: string) {
  const controller = new AbortController();
  const res = await fetch(
    `${base}/workspaces/${workspaceId}/events:stream?agentId=${encodeURIComponent(agentId)}`,
    { signal: controller.signal, headers: { accept: 'text/event-stream' } },
  );
  if (!res.ok) throw new Error(`stream ${agentId}: HTTP ${res.status}`);
  const voice: VoiceFrame[] = [];
  const waiters: Waiter[] = [];
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  /** Settle every waiter whose transcript `p` carries. Outside the JSON
   *  parse's try, so a waiter that throws is not read as a bad line. */
  const arrived = (p: VoiceFrame): void => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w && w.transcript === p.transcript) {
        waiters.splice(i, 1);
        w.resolve(p);
      }
    }
  };
  /** The stream is over: nothing a waiter waits for can come now. */
  const ended = (why: string): void => {
    for (const w of waiters.splice(0)) w.reject(new Error(`the agent's stream ${why}`));
  };
  void (async () => {
    if (!reader) return ended('had no body');
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return ended('ended');
        buf += decoder.decode(value, { stream: true });
        let cut = buf.indexOf('\n\n');
        while (cut !== -1) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          cut = buf.indexOf('\n\n');
          const data = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('');
          if (!data) continue;
          let p: ({ event?: string } & VoiceFrame) | undefined;
          try {
            p = JSON.parse(data) as { event?: string } & VoiceFrame;
          } catch {
            // A keepalive or a non-JSON line.
          }
          if (p?.event !== 'voice.request') continue;
          voice.push(p);
          arrived(p);
        }
      }
    } catch {
      // Aborted by close().
      ended('was closed');
    }
  })();
  return {
    voice,
    /**
     * The first frame whose transcript is `transcript`, held already or the
     * next to arrive. Rejects after `ms`, or when the stream ends, naming
     * what it holds. The same match a polled `voice.find` makes, checked once
     * per frame as it arrives instead of every 25ms.
     */
    heard(transcript: string, ms = 20_000): Promise<VoiceFrame> {
      for (const v of voice) if (v.transcript === transcript) return Promise.resolve(v);
      return new Promise((resolve, reject) => {
        const w: Waiter = {
          transcript,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
          reject: (why) => {
            clearTimeout(timer);
            reject(why);
          },
        };
        const timer = setTimeout(() => {
          const at = waiters.indexOf(w);
          if (at !== -1) waiters.splice(at, 1);
          reject(
            new Error(
              `the agent never heard ${JSON.stringify(transcript)} within ${ms}ms; it holds ${JSON.stringify(voice.map((v) => v.transcript))}`,
            ),
          );
        }, ms);
        // A waiter alone does not hold the process open.
        timer.unref?.();
        waiters.push(w);
      });
    },
    close: () => controller.abort(),
  };
}
