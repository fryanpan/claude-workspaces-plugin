/**
 * What the other tabs of this browser do when one signs out.
 *
 * Each stops showing the old person's page at once, and goes to the list once
 * the server no longer answers as that person, which lands it on the sign-in
 * page or on the next person's list. Going sooner would bring the old person
 * back: an Access token is good for up to half a minute after its session
 * ends.
 *
 * A tab that was asleep for the message, or a page the browser kept for its
 * Back button, learns of it from `SIGNED_OUT_AT` when it is looked at again.
 */
import { pageHasUnsent } from './unsent.ts';

const CHANNEL = 'cw-account';
/** When somebody last signed out of this browser, in ms. Holds no name. */
export const SIGNED_OUT_AT = 'cw.signedOutAt';
/** How long a tab is given to say that it holds unsent words. */
const ASK_MS = 150;
const POLL_MS = 1_500;
/** Past any token's life after its session ended. */
const GIVE_UP_AFTER = 40;

/** A person, nobody, or `unknown`: the server did not say. */
type Who = string | null;
const UNKNOWN = 'unknown';

type Message =
  | { kind: 'signed-out'; who: Who }
  | { kind: 'drafts?'; ask: string }
  | { kind: 'drafts'; ask: string };

export interface OtherTabs {
  /** Does another tab hold unsent words? */
  anyUnsent(): Promise<boolean>;
  /** This tab has signed out: `who` is the person it was. */
  signedOut(who: Who): void;
}

/** Who a session answer names, or null for nobody. */
export function whoOf(body: unknown): string | null {
  const b = body as { authenticated?: unknown; email?: unknown; user?: { id?: unknown } } | null;
  if (b?.authenticated !== true) return null;
  return `${String(b.user?.id ?? '')} ${String(b.email ?? '')}`;
}

/** Ask once. `unknown` is no answer at all, which says nothing. */
export async function askWho(signal?: AbortSignal): Promise<Who> {
  try {
    const res = await fetch('/api/auth/session', {
      redirect: 'manual',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    });
    if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) return null;
    return res.ok ? whoOf(await res.json()) : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

let leaving = false;
let stopped = false;

/** Put the old person's page away, then follow whoever is next. */
function stopThisTab(left: Who): void {
  if (leaving || stopped) return;
  stopped = true;
  try {
    sessionStorage.clear();
  } catch {}
  const panel = document.createElement('div');
  panel.id = 'cw-signed-out';
  panel.setAttribute('role', 'status');
  panel.style.cssText =
    'position:fixed;inset:0;display:flex;flex-direction:column;gap:8px;align-items:center;' +
    'justify-content:center;padding:16px;font:16px/1.5 system-ui,-apple-system,sans-serif';
  const line = document.createElement('p');
  line.textContent = 'You signed out in another tab.';
  line.style.margin = '0';
  const go = document.createElement('a');
  go.href = '/';
  go.textContent = 'Sign in';
  go.style.cssText = 'display:inline-flex;align-items:center;min-height:44px';
  panel.append(line, go);
  document.title = 'Signed out · Workspaces';
  document.body.replaceChildren(panel);
  // What still runs here may write this tab's storage once more on its way out.
  window.addEventListener('pagehide', () => sessionStorage.clear());
  void (async () => {
    let who = left;
    for (let answered = 0; ; ) {
      const now = await askWho();
      if (now !== UNKNOWN) {
        answered++;
        // Whoever still answers first may be the one who left.
        if (who === UNKNOWN) who = now;
        if (now === null || now !== who || answered >= GIVE_UP_AFTER) break;
      }
      await new Promise((ok) => setTimeout(ok, POLL_MS));
    }
    location.replace('/');
  })();
}

/** Did somebody sign out after this page was loaded? */
function signedOutSince(): boolean {
  try {
    return Number(localStorage.getItem(SIGNED_OUT_AT) ?? 0) > performance.timeOrigin;
  } catch {
    return false;
  }
}

let tabs: OtherTabs | null = null;

/** Listen, once per page, and hand back what this page may say. */
export function otherTabs(): OtherTabs {
  if (tabs) return tabs;
  const channel =
    typeof BroadcastChannel === 'function'
      ? (new BroadcastChannel(CHANNEL) as BroadcastChannel & { unref?: () => void })
      : null;
  // Under a test runner an open channel would keep the process alive.
  channel?.unref?.();
  const say = (m: Message): void => channel?.postMessage(m);
  const waiting = new Map<string, () => void>();
  channel?.addEventListener('message', (ev: MessageEvent) => {
    const m = ev.data as Message | null;
    if (m?.kind === 'signed-out') stopThisTab(m.who);
    else if (m?.kind === 'drafts') waiting.get(m.ask)?.();
    else if (m?.kind === 'drafts?' && !stopped && pageHasUnsent()) {
      say({ kind: 'drafts', ask: m.ask });
    }
  });
  const look = (): void => {
    if (signedOutSince()) stopThisTab(null);
  };
  window.addEventListener('pageshow', (ev) => {
    if (!ev.persisted) return;
    // This tab's own sign-out too: Back must not bring the page again.
    leaving = false;
    look();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') look();
  });
  tabs = {
    anyUnsent: () =>
      new Promise((resolve) => {
        if (!channel) return resolve(false);
        const ask = Math.random().toString(36).slice(2);
        const end = (v: boolean) => {
          waiting.delete(ask);
          clearTimeout(timer);
          resolve(v);
        };
        const timer = setTimeout(() => end(false), ASK_MS);
        waiting.set(ask, () => end(true));
        say({ kind: 'drafts?', ask });
      }),
    signedOut(who) {
      leaving = true;
      say({ kind: 'signed-out', who });
    },
  };
  return tabs;
}
