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
  void (async () => {
    if (!reader) return;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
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
          try {
            const p = JSON.parse(data) as { event?: string } & VoiceFrame;
            if (p.event !== 'voice.request') continue;
            voice.push(p);
            for (let i = waiters.length - 1; i >= 0; i--) {
              const w = waiters[i];
              if (w && w.transcript === p.transcript) {
                waiters.splice(i, 1);
                w.resolve(p);
              }
            }
          } catch {
            // A keepalive or a non-JSON line.
          }
        }
      }
    } catch {
      // Aborted by close().
    }
  })();
  return {
    voice,
    /**
     * The first frame whose transcript is `transcript`, held already or the
     * next to arrive; rejects after `ms`. Matched when a frame arrives, not by
     * a polled closure: a browser driver that polled
     * `voice.find((v) => v.transcript === said)` every 25ms across six loop
     * cases got the FIRST case's frame back on CI, twice at the same case,
     * while the same predicate run once afterwards matched nothing.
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
        waiters.push(w);
      });
    },
    close: () => controller.abort(),
  };
}
