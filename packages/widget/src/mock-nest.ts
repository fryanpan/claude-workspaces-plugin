/**
 * Pages of one attached app inside each other. Part of `mock-bridge.ts`, and
 * imported only by it.
 *
 * The server frames an app's page for the board alone, so an app that frames
 * another of its own pages would show an empty box. The server writes a
 * token into every page of an app (`server/src/nested-frame-token.ts`), and
 * this module does the two halves the page owes it:
 *
 * - Outer: a frame whose address is under this app's door gets the token and
 *   the frame flag on that address. An app's script reading the frame's `src`
 *   back sees the address it wrote.
 * - Nested: the token leaves this page's own address before the app's scripts
 *   run, and a navigation to another page of the app gets this page's own.
 *   The page's relay calls go to the page holding it, carrying the token they
 *   came with, and that page passes on the ones that name its own app. The
 *   token is what tells such a call from one posted by somebody else's page
 *   in a frame: in an opaque frame every page's origin reads `null`.
 */

const FRAME = 'cw-frame';
const TOKEN = 'cw-nest';
const APP_DOOR = /^\/workspaces\/[^/]+\/apps\/[^/]+\//;

/** A query without the two parameters, every other byte as it was. */
const without = (search: string): string => {
  const rest = search
    .replace(/^\?/, '')
    .split('&')
    .filter((p) => p !== '' && ![FRAME, TOKEN].includes(p.split('=')[0] ?? ''));
  return rest.length === 0 ? '' : `?${rest.join('&')}`;
};

type Send = (msg: Record<string, unknown>, transfer: Transferable[]) => void;

export interface Nest {
  /** The token this page was framed with; unset on the board's own frame. */
  up: string | undefined;
  /** Whether an address is inside this app. */
  inDoor(u: URL): boolean;
  /** Start marking frames, and passing on nested pages' calls through `send`. */
  install(send: Send): void;
}

/** The navigation API's event, as much of it as is read here. */
interface NavigateEvent extends Event {
  destination: { url: string; sameDocument: boolean };
  formData: FormData | null;
  downloadRequest: string | null;
}

/** This app page's nesting, or null for a page that is not an app's. Takes
 *  the token off the address as it reads it. */
export function nestOf(window: Window & typeof globalThis, token: string | undefined): Nest | null {
  const { location, document, history } = window;
  const door = APP_DOOR.exec(location.pathname)?.[0];
  if (!token || !door) return null;
  const up = new URLSearchParams(location.search).get(TOKEN) ?? undefined;
  if (up) {
    const clean = location.pathname + without(location.search) + location.hash;
    history.replaceState(history.state, '', clean);
  }
  const host = location.host;
  const inDoor = (u: URL): boolean => u.host === host && u.pathname.startsWith(door);

  /** `raw` with a token on it, or null when it is not the app's: this page's
   *  own for a frame it holds, the one it came with for its own next page. */
  const marked = (raw: string, t = token): string | null => {
    try {
      const u = new URL(raw, document.baseURI);
      if (!inDoor(u)) return null;
      const rest = without(u.search);
      u.search = `${rest}${rest ? '&' : '?'}${FRAME}=1&${TOKEN}=${t}`;
      return u.href;
    } catch {
      return null;
    }
  };

  const markFrames = (): void => {
    const proto = window.HTMLIFrameElement.prototype;
    const src = Object.getOwnPropertyDescriptor(proto, 'src');
    const { get, set } = src ?? {};
    if (get && set) {
      Object.defineProperty(proto, 'src', {
        ...src,
        get(this: HTMLIFrameElement): string {
          const v: string = get.call(this);
          return v.replace(/\?[^#]*/, (q) => (q.includes(`${TOKEN}=`) ? without(q) : q));
        },
        set(this: HTMLIFrameElement, v: unknown) {
          set.call(this, marked(String(v)) ?? v);
        },
      });
    }
    // Frames the parser, `innerHTML` or `setAttribute` made.
    const check = (f: Element): void => {
      const raw = f.matches('iframe') ? f.getAttribute('src') : null;
      if (!raw) return;
      const to = marked(raw);
      if (to && to !== raw) f.setAttribute('src', to);
    };
    new window.MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes') check(r.target as Element);
        for (const n of Array.from(r.addedNodes)) {
          if (!(n instanceof window.Element)) continue;
          check(n);
          n.querySelectorAll('iframe').forEach(check);
        }
      }
    }).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['src'],
    });
  };

  /** A nested page's own links, reloads and `location` writes. The browser
   *  would ask for them with no token, and refuse the answer. An opaque
   *  frame has no navigation API, so there only its links are caught. */
  const markNavigations = (): void => {
    window.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const a = e
        .composedPath()
        .find((n): n is HTMLAnchorElement => n instanceof window.HTMLAnchorElement && !!n.href);
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
      const to = marked(a.href, up);
      if (!to || a.href.split('#')[0] === location.href.split('#')[0]) return;
      e.preventDefault();
      location.replace(to);
    });
    const nav = (window as unknown as { navigation?: EventTarget }).navigation;
    nav?.addEventListener('navigate', (ev) => {
      const e = ev as NavigateEvent;
      if (!e.cancelable || e.destination.sameDocument || e.formData || e.downloadRequest !== null)
        return;
      const to = marked(e.destination.url, up);
      if (!to || to === e.destination.url) return;
      e.preventDefault();
      location.replace(to);
    });
  };

  return {
    up,
    inDoor,
    install(send) {
      markFrames();
      if (up) markNavigations();
      window.addEventListener('message', (ev) => {
        const d = ev.data as { cw?: unknown; nest?: unknown; url?: unknown } | null;
        if (d?.cw !== 'relay' || d.nest !== token || ev.source === window.parent) return;
        ev.stopImmediatePropagation();
        if (typeof d.url !== 'string' || ev.ports.length === 0) return;
        if (inDoor(new URL(d.url, location.href))) send({ ...d, nest: up }, [...ev.ports]);
      });
    },
  };
}
