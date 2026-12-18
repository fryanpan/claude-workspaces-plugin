/**
 * The lead chat voice's ties to the page: the server's voice routes, the
 * page's error reporting and its audio context. Kept apart from
 * `lead-chat-voice.ts`, which decides when to listen and what to send.
 */
import type { SpokenSetup } from '@claude-workspaces/core/spoken-reply';
import type { PlaybackFacts } from '../board/spoken-reply-audio.ts';
import type { LeadVoiceOpts } from './lead-chat-voice-api.ts';

function voiceBase(workspaceId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/voice`;
}

/** The voices this server has: none is an answer, and a request that failed
 *  throws instead. */
async function defaultSetups(workspaceId: string): Promise<SpokenSetup[]> {
  const res = await fetch(`${voiceBase(workspaceId)}/timings`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`voices request answered ${res.status}`);
  const body = (await res.json()) as { setups?: SpokenSetup[] } | null;
  if (!Array.isArray(body?.setups)) throw new Error('voices request answered with no list');
  return body.setups;
}

/** How long a failed voices request waits before it counts. Following a link
 *  ends the request before the page hears its own `pagehide`, so a failure
 *  may be the page leaving; in that case the wait never ends. */
const SETUPS_WAIT_MS = 1_000;

/** Ask which voices there are, once more if the first try fails, while
 *  `wanted`. Throws once the last failure has waited too. */
export async function askSetups(
  opts: Pick<LeadVoiceOpts, 'workspaceId' | 'fetchSetups'>,
  wanted: () => boolean,
): Promise<SpokenSetup[]> {
  for (let left = 1; ; left--) {
    try {
      return await (opts.fetchSetups ?? (() => defaultSetups(opts.workspaceId)))();
    } catch (err) {
      await new Promise((r) => setTimeout(r, SETUPS_WAIT_MS));
      if (left === 0 || !wanted()) throw err;
    }
  }
}

/** What a websocket's close event says, as far as a fake or a browser gives it. */
export interface SocketCloseFacts {
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

/**
 * One socket's clock, for the line a drop is reported with: the close code,
 * the reason, whether it was clean, and how long after it opened. A server
 * close carries a code and a reason; a path that went away (a tunnel, a
 * network) reads 1006, not clean, with none.
 */
export function closeClock(now: () => number = Date.now) {
  const made = now();
  let opened: number | null = null;
  return {
    opened: (): void => {
      opened = now();
    },
    detail: (ev?: SocketCloseFacts): string => {
      const secs = (from: number): number => Math.round((now() - from) / 1000);
      return [
        `code ${ev?.code ?? '?'}`,
        `reason ${ev?.reason ? JSON.stringify(ev.reason) : 'none'}`,
        `wasClean ${ev?.wasClean ?? '?'}`,
        opened === null
          ? `before it opened, ${secs(made)}s after it was made`
          : `${secs(opened)}s after it opened`,
      ].join(', ');
    },
  };
}

export function socketUrl(workspaceId: string): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}${voiceBase(workspaceId)}/converse`;
}

/** Raise a voice failure where the page's error reporting sees it, without
 *  throwing into the caller. `reportError` fires the window's `error` event,
 *  which Sentry's handler (or the shell's early buffer) files. */
export function reportToPage(err: Error): void {
  const w = window as unknown as { reportError?: (e: unknown) => void };
  if (typeof w.reportError === 'function') w.reportError(err);
  else
    setTimeout(() => {
      throw err;
    }, 0);
}

export function audioContext(): AudioContext | undefined {
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return Ctor ? new Ctor() : undefined;
}

/** How many spoken answers one page reports: enough for a try on a phone to
 *  name what its playback met, without an event per answer all day. */
export const PLAYBACK_REPORTS = 3;

const ms = (s: number | null): string => (s === null ? '?' : `${Math.round(s * 1000)} ms`);

/** The playback report's one line: what the context ran at, how far ahead
 *  the queue stayed, and whether the microphone was live while it played. */
export function playbackError(f: PlaybackFacts, mic: 'live' | 'released' | 'off'): Error {
  const err = new Error(
    `Lead chat voice said an answer (${[
      `context ${f.state} at ${f.sampleRate} Hz`,
      `base latency ${ms(f.baseLatency)}, output latency ${ms(f.outputLatency)}`,
      `${f.chunks} chunks, ${f.underruns} underruns`,
      `least ahead ${f.leastAheadMs === null ? '?' : `${f.leastAheadMs} ms`}, lead ${f.leadMs} ms`,
      `mic ${mic} while it played`,
    ].join('; ')})`,
  );
  err.name = 'LeadVoicePlayback';
  return err;
}

/** Call `fn` each time the page is shown again: visible after being hidden
 *  (iOS backgrounding the tab or the app), or restored from the
 *  back-forward cache. Returns the unsubscribe. */
export function onPageReturn(fn: () => void): () => void {
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') fn();
  };
  const onShow = (ev: Event): void => {
    if ((ev as PageTransitionEvent).persisted) fn();
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pageshow', onShow);
  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pageshow', onShow);
  };
}
