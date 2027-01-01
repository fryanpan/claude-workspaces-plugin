/**
 * What a page with links to mocks and a mock's own page leave for each other,
 * in the board origin's `localStorage`.
 *
 * The linking page leaves when a link was followed, so the mock's page can say
 * how long passed before its own clock started
 * (`widget/src/mock-host-report.ts`). The mock's page leaves the origin its
 * frame is on, so the next linking page can connect to it early
 * (`workspaces-app/src/mock-ahead.ts`).
 */
const KEY = 'cw-mock-tap';
const ORIGIN_KEY = 'cw-mock-frame-origin';
/** An older tap was for some other open. */
const FRESH_MS = 30_000;

/** Whether `pathname` is a mock's own page. */
export function isMockPath(pathname: string): boolean {
  return /^\/workspaces\/[^/]+\/mockups\/[^/]+$/.test(pathname);
}

/** A link to the mock at `pathname` was followed just now. */
export function noteTap(
  keep: Pick<Storage, 'setItem'>,
  pathname: string,
  now: number = Date.now(),
): void {
  keep.setItem(KEY, JSON.stringify({ to: pathname, at: now }));
}

/** The ms from the tap that opened this page to the start of its clock, or
 *  null when no link of ours did. A tap is read once. */
export function tapBefore(
  window: Pick<Window, 'localStorage' | 'performance' | 'location'>,
): number | null {
  try {
    const keep = window.localStorage;
    const tap = JSON.parse(keep.getItem(KEY) ?? 'null') as { to?: unknown; at?: unknown } | null;
    if (tap === null || tap.to !== window.location.pathname) return null;
    keep.removeItem(KEY);
    const ms = window.performance.timeOrigin - Number(tap.at);
    return ms >= 0 && ms < FRESH_MS ? Math.round(ms) : null;
  } catch {
    return null;
  }
}

/** Keep the origin of a frame's absolute address; a relative one is this
 *  page's own and clears it. */
export function keepFrameOrigin(
  keep: Pick<Storage, 'setItem' | 'removeItem'>,
  address: string,
): void {
  const origin = originOf(address);
  if (origin === null) keep.removeItem(ORIGIN_KEY);
  else keep.setItem(ORIGIN_KEY, origin);
}

/** The origin the last mock's frame was on, or null for this page's own. */
export function frameOriginKept(keep: Pick<Storage, 'getItem'> | null): string | null {
  try {
    return originOf(keep?.getItem(ORIGIN_KEY) ?? '');
  } catch {
    return null;
  }
}

function originOf(address: string): string | null {
  return /^https?:\/\//.test(address) ? new URL(address).origin : null;
}
