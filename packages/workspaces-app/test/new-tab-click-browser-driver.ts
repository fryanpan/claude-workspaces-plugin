#!/usr/bin/env bun
/**
 * Cmd/Ctrl-click, Shift-click and middle-click on the board's in-app places
 * open a new tab (or window) at the place's address and leave this page where
 * it is; a plain click still moves this page in place. Headless Chromium
 * against a real server and the real bundles, at 1180x820 and 430x932, with
 * trusted mouse input (`Input.dispatchMouseEvent`), so the browser's own
 * link handling is what answers an anchor.
 *
 * Spawned by `new-tab-click-browser.test.ts`, which reads the JSON it prints.
 */
import { type Cdp, sleep, withTimeout } from '../../../scripts/headless-chrome.ts';
import {
  ADDRESS,
  SIZES,
  bootBoard,
  closePerson,
  deadline,
  debugPortOf,
  navigate,
  openPerson,
  phase,
  shutdown,
  until,
} from './follow-browser-kit.ts';

export type ClickKind = 'new-tab' | 'new-window' | 'middle' | 'plain';

export interface ClickStep {
  width: number;
  surface: string;
  kind: ClickKind;
  /** The path and query the click should reach. */
  expected: string;
  /** The address this page was on before the click, and after it. */
  before: string;
  after: string;
  /** Path and query of every page target the click added, or null when the
   *  element was not on screen to click. */
  opened: string[] | null;
}

export interface NewTabRun {
  surfaces: string[];
  steps: ClickStep[];
}

const step = (what: string): void => phase('new-tab-driver', what);

/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. The new-tab modifier is
 *  Cmd on a Mac and Ctrl elsewhere; Ctrl-click on a Mac is a right click. */
const NEW_TAB = process.platform === 'darwin' ? 4 : 2;
const SHIFT = 8;

interface Surface {
  name: string;
  /** The page the surface is on. */
  from: string;
  /** Run in the page before the click: open a folded section. */
  prepare?: string;
  /** What to click: the centre of this element's box. */
  selector: string;
  /** Where a plain click goes, when the selector's own spot does something
   *  else on a plain click (a task's title words rename it). */
  plainSelector?: string;
  /** The path and query a click should reach, or the attribute of the
   *  clicked element that names it. */
  href: string | { attr: 'href' | 'data-href' };
  kinds: ClickKind[];
}

type Target = { id: string; type: string; url: string };

async function pages(port: number): Promise<Target[]> {
  const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Target[];
  return list.filter((t) => t.type === 'page');
}

const pathOf = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
};

/** The element's centre in the viewport, after scrolling it into view; null
 *  when it is not drawn or something else is on top of that point. */
const centreOf = (selector: string) => `(() => {
  const e = document.querySelector(${JSON.stringify(selector)});
  if (!e) return null;
  e.scrollIntoView({ block: 'center' });
  const r = e.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const top = document.elementFromPoint(x, y);
  return top && (top === e || e.contains(top)) ? { x, y } : null;
})()`;

const attrOf = (selector: string, attr: string) =>
  `document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(attr)}) ?? ''`;

async function click(cdp: Cdp, at: { x: number; y: number }, kind: ClickKind): Promise<void> {
  const button = kind === 'middle' ? 'middle' : 'left';
  const modifiers = kind === 'new-tab' ? NEW_TAB : kind === 'new-window' ? SHIFT : 0;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
  for (const type of ['mousePressed', 'mouseReleased'] as const) {
    await cdp.send('Input.dispatchMouseEvent', {
      type,
      x: at.x,
      y: at.y,
      button,
      buttons: type === 'mousePressed' ? (button === 'middle' ? 4 : 1) : 0,
      clickCount: 1,
      modifiers,
    });
  }
}

async function main(): Promise<void> {
  deadline('new-tab-driver', 220_000);
  const board = await bootBoard('new-tab');
  const { base, ws } = board;
  const B = `/workspaces/${ws}`;
  // A doc the Library lists under Recently Created on every run.
  await board.post(`${B}/whiteboards`, { title: 'Saltmarsh sketch' });
  const surfaces: Surface[] = [
    {
      name: 'task row',
      from: B,
      selector: `.board-task-row[data-task-id="${board.taskId}"] .board-task-title-text`,
      plainSelector: `.board-task-row[data-task-id="${board.taskId}"] .board-task-open`,
      href: `${B}?task=${board.taskId}`,
      kinds: ['new-tab', 'new-window', 'middle', 'plain'],
    },
    {
      name: 'goal row',
      from: B,
      selector: `.board-goal-row[data-href$="goal=${board.goalId}"] .board-goal-title-text`,
      plainSelector: `.board-goal-row[data-href$="goal=${board.goalId}"] .board-goal-meta`,
      href: `${B}?goal=${board.goalId}`,
      kinds: ['new-tab', 'middle', 'plain'],
    },
    {
      name: 'nav library',
      from: B,
      selector: '.board-nav-item[data-nav="library"]',
      href: `${B}/library`,
      kinds: ['new-tab', 'middle', 'plain'],
    },
    {
      name: 'home review row',
      from: `${B}/home`,
      selector: '#board-home-review .board-review-row[data-href]',
      href: `${B}/home?item=${encodeURIComponent(board.itemKey)}`,
      kinds: ['new-tab', 'middle', 'plain'],
    },
    {
      // A real link: the browser's own handling answers the modifier click.
      name: 'library file row',
      from: `${B}/library`,
      prepare: `(() => { const t = document.querySelector('#board-library [data-lf-tab=created]'); if (t && t.getAttribute('aria-selected') !== 'true') t.click(); })()`,
      selector: '#board-library [data-lf-panel=created] a.library-main[href]',
      href: { attr: 'href' },
      kinds: ['new-tab', 'middle', 'plain'],
    },
    {
      name: 'library place',
      from: `${B}/library`,
      prepare: `document.querySelector('.library-where-fold')?.setAttribute('open', '')`,
      selector: '#board-library .library-place[data-href]',
      href: { attr: 'data-href' },
      kinds: ['new-tab', 'middle', 'plain'],
    },
  ];
  const steps: ClickStep[] = [];
  try {
    for (const [width, height] of SIZES) {
      step(`walking at ${width}`);
      const cdp = await openPerson(width, height, {
        anonId: `new-tab-${width}`,
        name: 'Alice',
        ws,
      });
      const port = debugPortOf(cdp);
      if (port === undefined) throw new Error('no debugging port for the person');
      for (const s of surfaces) {
        for (const kind of s.kinds) {
          step(`${width} ${s.name} ${kind}`);
          await navigate(cdp, `${base}${s.from}`);
          const selector = kind === 'plain' ? (s.plainSelector ?? s.selector) : s.selector;
          // The board paints in stages (quick actions, the lead strip, the
          // Library's lists), and a row measured mid-paint moves before the
          // click lands. Click only once the same spot reads twice running.
          let last = '';
          const at = await until(`${s.name} on screen at ${width}`, async () => {
            if (s.prepare) await cdp.evaluate(s.prepare);
            const c = (await cdp.evaluate(centreOf(selector))) as { x: number; y: number } | null;
            const key = JSON.stringify(c);
            const settled = c !== null && key === last;
            last = key;
            if (!settled) await sleep(250);
            return settled ? c : null;
          }).catch(() => null);
          const before = (await cdp.evaluate(ADDRESS)) as string;
          const expected =
            typeof s.href === 'string'
              ? s.href
              : pathOf(`${base}${(await cdp.evaluate(attrOf(s.selector, s.href.attr))) as string}`);
          const record = (after: string, opened: string[] | null): void => {
            steps.push({ width, surface: s.name, kind, expected, before, after, opened });
            process.stderr.write(`  ${JSON.stringify({ expected, before, after, opened })}\n`);
          };
          if (!at) {
            record(before, null);
            continue;
          }
          const had = new Set((await pages(port)).map((t) => t.id));
          await withTimeout(click(cdp, at, kind), 15_000, `the ${kind} click on ${s.name}`);
          let opened: string[] = [];
          if (kind === 'plain') {
            // The page moves in place; wait for the address to name the place.
            await until(
              `${s.name} reached in place`,
              async () => ((await cdp.evaluate(ADDRESS)) === expected ? true : null),
              5_000,
            ).catch(() => null);
          } else {
            const added = await until(
              `a tab for ${s.name}`,
              async () => {
                const now = (await pages(port)).filter((t) => !had.has(t.id));
                // A tab opened by `window.open` reads about:blank for a beat.
                const named = now.filter((t) => t.url !== '' && t.url !== 'about:blank');
                return named.length > 0 ? named : null;
              },
              5_000,
            ).catch(() => [] as Target[]);
            opened = added.map((t) => pathOf(t.url));
            for (const t of added) await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
          }
          record((await cdp.evaluate(ADDRESS)) as string, opened);
        }
      }
      await closePerson(cdp);
    }
    const run: NewTabRun = { surfaces: surfaces.map((s) => s.name), steps };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    board.lead.close();
    await shutdown();
  }
}

await main();
process.exit(0);
