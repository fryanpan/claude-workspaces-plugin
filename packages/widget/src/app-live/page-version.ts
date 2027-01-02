/**
 * Whether what the server says an app's page is on now differs from what this
 * reader was given (`packages/server/src/app-page-live/page-watch.ts` sends it).
 *
 * `stamp` is the page itself. The server wrote the one it served into the
 * page, so the two compare directly. `files` is its scripts and stylesheets
 * together. Nobody can say which versions of those the browser got, so the
 * first digest heard is taken as this page's own.
 */

export interface PageFrame {
  stamp?: string;
  files?: string;
}

/** Updates this page may take in a minute before it asks the reader instead. */
export const RELOADS_MAX = 10;
const MINUTE_MS = 60_000;

/** The frame off the wire, or null for anything else. */
export function readFrame(data: unknown): PageFrame | null {
  if (typeof data !== 'string') return null;
  try {
    const d = JSON.parse(data) as PageFrame | null;
    if (typeof d !== 'object' || d === null) return null;
    return {
      ...(typeof d.stamp === 'string' ? { stamp: d.stamp } : {}),
      ...(typeof d.files === 'string' ? { files: d.files } : {}),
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
  let own: string | undefined;
  let asked = told;
  return {
    changed(f) {
      own ??= f.files;
      // Heard once under another name, the page has moved on from it.
      if (f.stamp !== undefined && f.stamp !== asked) asked = undefined;
      const page = f.stamp !== undefined && f.stamp !== seen && f.stamp !== asked;
      return page || (f.files !== undefined && f.files !== own);
    },
  };
}

/** The reloads of the last minute, out of the times kept. */
export const recent = (at: number[], now: number): number[] =>
  at.filter((t) => t <= now && now - t < MINUTE_MS);
