/** What `account-menu-browser-driver.ts` asks a page, as expressions to run in it. */
export const SIGN_OUT = '.board-me-signout';

export interface MenuReading {
  page: string;
  width: number;
  /** The menu's words, as a reader sees them. */
  signedInAs: string;
  items: string[];
  /** How far the page scrolls sideways with the menu open. */
  sideways: number;
  /** What in the top bar changed place or size when the menu opened. */
  moved: string[];
  /** The opener and the menu are wholly on screen. */
  onScreen: boolean;
  /** Nothing lies over the menu, at its middle or near any corner. */
  onTop: boolean;
  /** What in the bar the opener lies over. */
  covers: string[];
}

/** What a browser holds of the person who used it. */
export interface DeviceReading {
  copies: number;
  localKeys: string[];
  sessionKeys: string[];
}

/** Whether a board and a doc started from the copies the service worker kept. */
interface FromCopy {
  board: boolean;
  doc: boolean;
}

/** One person's kept pages, a sign-out, then the next person's first visit. */
export interface KeptPagesReading {
  first: { fromCopy: FromCopy; keys: string[]; name: string };
  /** What the cache of kept pages holds once the first has signed out. */
  keysAfter: string[];
  next: { fromCopy: FromCopy; name: string };
}

/** What the driver prints. */
export interface AccountMenuReading {
  menus: MenuReading[];
  failed: { said: string; path: string; copies: number };
  unsent: { asked: string; afterCancel: { path: string; drafts: number } };
  switched: {
    before: DeviceReading;
    after: DeviceReading;
    returnTo: string;
    /** The other tab: what it says at once, and whether the doc is gone. */
    otherTab: { said: string; showsDoc: boolean };
    /** Both tabs once Bob is signed in. */
    thenSignedInAs: string[];
  };
  refused: { heading: string; returnTo: string };
  kept: KeptPagesReading;
  errors: string[];
}

/** In the page: find through open shadow roots, and say what is drawn. */
export const PAGE_HELPERS = `(() => {
  const all = (sel, root = document) => [
    ...root.querySelectorAll(sel),
    ...[...root.querySelectorAll('*')].flatMap((e) => (e.shadowRoot ? all(sel, e.shadowRoot) : [])),
  ];
  const drawn = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden';
  };
  const find = (sel) => all(sel).find(drawn) ?? null;
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const name = (e) => e.id || e.className || e.tagName.toLowerCase();
  // The bar on show: a settings page can lie over the board's own.
  const bar = () => [...document.querySelectorAll('[data-top-bar], header.top, .settings-topbar')].filter(drawn).at(-1) ?? null;
  const MENUS = '#board-me-menu, #more-menu, cw-account';
  const inBar = () => [...(bar()?.querySelectorAll('*') ?? [])].filter((e) => drawn(e) && !(e.parentElement ?? e).closest(MENUS));
  window.__am = { find, box, name, bar, inBar };
})()`;
/** What opens the menu: a doc's More, the board's chip, or the shared chip. */
export const OPENER = `(__am.find('#doc-more') ?? __am.find('#board-me') ?? __am.find('button.me'))`;
const MENU = `(__am.find('${SIGN_OUT}')?.closest('#board-me-menu, .menu') ?? null)`;

/** The open menu, for `MenuReading`. */
export const READ_MENU = `(() => {
        const menu = ${MENU}, opener = ${OPENER}, o = __am.box(opener);
        const inside = (b) => b.x >= 0 && b.y >= 0 && b.x + b.w <= innerWidth + 0.5 && b.y + b.h <= innerHeight + 0.5;
        const m = __am.box(menu), root = menu.getRootNode();
        const points = [[0.5, 0.5], [0.05, 0.1], [0.95, 0.1], [0.05, 0.9], [0.95, 0.9]];
        const host = opener.getRootNode().host ?? opener;
        return {
          signedInAs: menu.querySelector('b')?.textContent ?? '',
          items: [...menu.querySelectorAll('${SIGN_OUT}')].map((e) => e.textContent.trim()),
          sideways: document.scrollingElement.scrollWidth - innerWidth,
          onScreen: inside(o) && inside(m),
          onTop: points.every(([x, y]) => menu.contains(root.elementFromPoint(m.x + m.w * x, m.y + m.h * y))),
          covers: __am.inBar().filter((e) => e !== host && !host.contains(e) && !e.contains(host) && !e.children.length)
            .filter((e) => { const b = __am.box(e); return b.x < o.x + o.w - 0.5 && b.x + b.w > o.x + 0.5 && b.y < o.y + o.h - 0.5 && b.y + b.h > o.y + 0.5; })
            .map(__am.name),
        };
      })()`;

/** What this browser still holds, for `DeviceReading`. */
export const DEVICE = `(async () => {
        const db = await new Promise((ok) => { const r = indexedDB.open('cw-doc-cache'); r.onsuccess = () => ok(r.result); r.onerror = () => ok(null); });
        const copies = db?.objectStoreNames.contains('docs')
          ? await new Promise((ok) => { const r = db.transaction('docs').objectStore('docs').count(); r.onsuccess = () => ok(r.result); })
          : 0;
        db?.close();
        return { copies, localKeys: Object.keys(localStorage).sort(), sessionKeys: Object.keys(sessionStorage).sort() };
      })()`;
