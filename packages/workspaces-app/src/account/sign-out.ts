/**
 * End this browser's session and take what it kept for the person off the
 * device, in that order: a request that fails clears nothing, and the caller
 * says so. Where to go next is the server's answer
 * (`packages/server/src/routes/sign-out.ts`), never built here, except when
 * the request never reached it.
 */
import { SHELL_CACHE } from '@claude-workspaces/core/kept-shell';
import { CACHE_WHO_KEY, clearDocCache } from '../doc-cache-dbs.ts';
import { SIGNED_OUT_AT, otherTabs, whoOf } from './other-tabs.ts';
import { pageHasUnsent } from './unsent.ts';

/** `next`: where to go, or null to load the page again. */
export type LeaveResult = { ok: true; next: string | null } | { ok: false; status: number | null };

/**
 * What stays: how this device lays its panes out, and the two records that
 * say nobody is signed in. Everything else may hold a name, a title, a draft
 * or what somebody read.
 */
const KEPT = new Set([
  'cw-board-nav-collapsed',
  'lfb.editor.width',
  'lf:set-pane',
  'cw.lead-chat.width',
  CACHE_WHO_KEY,
  SIGNED_OUT_AT,
]);

function clearStorage(): void {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '');
    for (const key of keys) if (!KEPT.has(key)) localStorage.removeItem(key);
  } catch {}
  try {
    sessionStorage.clear();
  } catch {}
  // Where this browser is (`device-context.ts`).
  document.cookie = 'cw_geo=; Max-Age=0; Path=/';
}

/** Push messages to this device were for the person who left. */
async function stopPush(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await (await reg?.pushManager?.getSubscription())?.unsubscribe();
  } catch {}
}

/** Everything this device holds of the person. */
export async function forgetPerson(caches: CacheStorage | undefined): Promise<void> {
  try {
    localStorage.setItem(SIGNED_OUT_AT, String(Date.now()));
  } catch {}
  await Promise.all([
    clearDocCache(),
    caches?.delete(SHELL_CACHE).catch(() => false),
    // A push service that does not answer must not hold the sign-out.
    Promise.race([stopPush(), new Promise((ok) => setTimeout(ok, 1_000))]),
  ]);
  clearStorage();
  // A page on its way out writes its scroll and its panes once more.
  window.addEventListener('pagehide', () => {
    clearStorage();
    document.body.replaceChildren();
  });
}

/** `next` only when it is a path on this origin. */
const ownPath = (next: unknown): string | null =>
  typeof next === 'string' && /^\/(?![/\\])/.test(next) ? next : null;

/** Where the sign-out lands when Access's edge answered in the server's place:
 *  its own logout, because `/` would sign the same person straight in. */
const edgeLogout = (): string =>
  `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${location.origin}/`)}`;

async function endSession(stay: boolean): Promise<LeaveResult> {
  let res: Response;
  try {
    res = await fetch('/api/auth/logout', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page: location.pathname + location.search, stay }),
    });
  } catch {
    return { ok: false, status: null };
  }
  if (res.type === 'opaqueredirect') return { ok: true, next: edgeLogout() };
  if (res.status === 401) return { ok: true, next: '/' };
  if (!res.ok) return { ok: false, status: res.status };
  const body = (await res.json().catch(() => null)) as { next?: unknown } | null;
  return { ok: true, next: ownPath(body?.next) };
}

/** Sign out. `stay`: come back to this page after signing in, not to `/`. */
export async function signOutDevice(o: { stay: boolean }): Promise<LeaveResult> {
  // Asked before, because afterwards there is nobody to name.
  const who = await fetch('/api/auth/session', {
    redirect: 'manual',
    signal: AbortSignal.timeout(4_000),
  })
    .then(async (r) => (r.ok ? whoOf(await r.json()) : null))
    .catch(() => null);
  const ended = await endSession(o.stay);
  if (!ended.ok) return ended;
  // The other tabs first: one still open would write its copies back.
  otherTabs().signedOut(who);
  await forgetPerson(globalThis.caches);
  return ended;
}

/** Words typed and not sent, here or in another tab. */
export async function hasUnsent(): Promise<boolean> {
  return pageHasUnsent() || (await otherTabs().anyUnsent());
}
