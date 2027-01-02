/**
 * Whether what the server says an app's page is on now differs from what this
 * reader was given (`packages/server/src/app-page-live/page-watch.ts` sends it).
 *
 * `stamp` is the page itself. The server wrote the one it served into the
 * page, so the two compare directly. Nobody can say which versions of its
 * scripts and stylesheets the browser got, so each one's first reading after
 * this page loaded (`now`) is taken as this page's own. `files` holds the
 * readings the server believes in, which come later: a file saved in between
 * differs from its first reading.
 */

type Versions = Record<string, string>;

export interface PageFrame {
  stamp?: string;
  now?: Versions;
  files?: Versions;
}

/** Updates this page may take in a minute before it asks the reader instead. */
export const RELOADS_MAX = 10;
const MINUTE_MS = 60_000;

function versions(v: unknown): Versions | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  return Object.fromEntries(Object.entries(v).filter((e) => typeof e[1] === 'string'));
}

/** The frame off the wire, or null for anything else. */
export function readFrame(data: unknown): PageFrame | null {
  if (typeof data !== 'string') return null;
  try {
    const d = JSON.parse(data) as PageFrame | null;
    if (typeof d !== 'object' || d === null) return null;
    const now = versions(d.now);
    const files = versions(d.files);
    return {
      ...(typeof d.stamp === 'string' ? { stamp: d.stamp } : {}),
      ...(now ? { now } : {}),
      ...(files ? { files } : {}),
    };
  } catch {
    return null;
  }
}

export interface PageVersion {
  /** Whether the page differs from what this frame names. */
  changed(f: PageFrame): boolean;
}

/**
 * `seen` is what the server served. `told` is the stamp this page last
 * reloaded for: a dev server whose answer to a browser differs from its
 * answer to this server would otherwise never match, and reload for ever.
 */
export function pageVersion(seen: string, told: string | undefined): PageVersion {
  const own = new Map<string, string>();
  let asked = told;
  return {
    changed(f) {
      for (const [k, v] of Object.entries({ ...f.files, ...f.now })) if (!own.has(k)) own.set(k, v);
      // Heard once under another name, the page has moved on from it.
      if (f.stamp !== undefined && f.stamp !== asked) asked = undefined;
      const page = f.stamp !== undefined && f.stamp !== seen && f.stamp !== asked;
      return page || Object.entries(f.files ?? {}).some(([k, v]) => own.get(k) !== v);
    },
  };
}

/** The reloads of the last minute, out of the times kept. */
export const recent = (at: number[], now: number): number[] =>
  at.filter((t) => t <= now && now - t < MINUTE_MS);
