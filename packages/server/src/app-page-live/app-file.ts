/**
 * One file of an attached app, read again and again over loopback: the page
 * a reader has open, or a script or stylesheet it names.
 *
 * A reading is a HEAD when the last GET carried an `ETag` or a
 * `Last-Modified`, and a GET otherwise, when the HEAD differs, or when the
 * server answers HEAD badly. `Last-Modified` counts whole seconds, so a file
 * read within two seconds of its own time is read in full again: a second
 * save inside that second would not show in the headers.
 *
 * Every request is bounded in time and in bytes, and a failed one changes
 * nothing. Nothing here reports an outage: a page's own requests do that
 * (`app-outage.ts`).
 */
import { isHtmlResponse } from '../app-proxy.ts';
import { READ_MAX_BYTES, pageStamp, validatorsOf } from './page-stamp.ts';
import { SteadyStamp } from './steady-stamp.ts';

/** The longest one request may take. */
export const CHECK_TIMEOUT_MS = 1500;
const FRESH_MS = 2000;

export type AppFetch = (url: URL, init: RequestInit) => Promise<Response>;

export interface ReadWith {
  fetch: AppFetch;
  now: () => number;
  /** Aborted when the last reader leaves. */
  signal: AbortSignal;
  headers: Record<string, string>;
}

interface Got {
  stamp: string;
  text: string | null;
}

export class AppFile {
  readonly stamp: SteadyStamp;
  /** Failed readings since the last good one. */
  misses = 0;
  private validators: string | null = null;
  private heads = true;

  constructor(
    readonly url: URL,
    private readonly page: boolean,
    holdMs: number,
  ) {
    this.stamp = new SteadyStamp(holdMs);
  }

  /** Read once. The text when a body was read and may be a new version,
   *  null when it is known unchanged, `false` when nothing was learned. */
  async read(w: ReadWith): Promise<string | null | false> {
    if (await this.headSame(w)) {
      this.misses = 0;
      this.stamp.take(this.stamp.last as string, w.now());
      return null;
    }
    const first = await this.get(w);
    if (!first) {
      this.misses += 1;
      return false;
    }
    this.misses = 0;
    if (!this.stamp.take(first.stamp, w.now())) return first.text;
    const second = await this.get(w);
    this.stamp.confirm(first.stamp, second?.stamp ?? null, w.now());
    return (second ?? first).text;
  }

  private async headSame(w: ReadWith): Promise<boolean> {
    if (!this.heads || this.validators === null || this.stamp.last === null) return false;
    const r = await this.ask(w, 'HEAD');
    if (!r) return false;
    await r.body?.cancel().catch(() => {});
    const now = r.ok ? validatorsOf(r.headers) : null;
    if (now === null) this.heads = false;
    return now !== null && now === this.validators;
  }

  private async get(w: ReadWith): Promise<Got | null> {
    const r = await this.ask(w, 'GET');
    if (!r) return null;
    if (!r.ok || (this.page && !isHtmlResponse(r.headers))) {
      await r.body?.cancel().catch(() => {});
      return null;
    }
    let text: string | null;
    try {
      text = await readCapped(r);
    } catch {
      return null;
    }
    // An empty answer is a file caught between its truncation and its write.
    if (text === '') return null;
    const stamp = pageStamp(r.headers, text);
    if (stamp === null) return null;
    const modified = Date.parse(r.headers.get('last-modified') ?? '');
    const sure = r.headers.has('etag') || w.now() - modified > FRESH_MS;
    this.validators = sure ? validatorsOf(r.headers) : null;
    return { stamp, text };
  }

  private async ask(w: ReadWith, method: 'GET' | 'HEAD'): Promise<Response | null> {
    if (w.signal.aborted) return null;
    try {
      return await w.fetch(this.url, {
        method,
        headers: w.headers,
        redirect: 'manual',
        signal: AbortSignal.any([w.signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
      });
    } catch {
      return null;
    }
  }
}

/** The body as text, or null past the cap, where the rest is not read. */
async function readCapped(r: Response): Promise<string | null> {
  if (Number(r.headers.get('content-length') ?? 0) > READ_MAX_BYTES) {
    await r.body?.cancel();
    return null;
  }
  const reader = r.body?.getReader();
  if (!reader) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > READ_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}
