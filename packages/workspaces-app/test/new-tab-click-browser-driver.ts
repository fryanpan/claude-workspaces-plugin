#!/usr/bin/env bun
/**
 * Cmd/Ctrl-click, Shift-click and middle-click on the board's in-app places
 * open a new tab (or window) at the place's address and leave this page where
 * it is; a plain click still moves this page in place. Headless Chromium
 * against a real server and the real bundles, at 1180x820 and 430x932, with
 * trusted mouse input (`Input.dispatchMouseEvent`), so the browser's own
 * link handling is what answers an anchor.
 *
 * Spawned by `new-tab-click-browser.test.ts` once per width, which it takes
 * as its argument; the test reads the JSON it prints.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp, sleep, withTimeout } from '../../../scripts/headless-chrome.ts';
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
import { holdRequests } from './hold-request.ts';
import { readTrace, tracePage } from './page-trace.ts';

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
  /** Whether each opened target sits in a window of its own (Shift), or in
   *  this page's window (a tab). */
  ownWindow: boolean[];
  /** For a surface whose address does its work on arrival: where the opened
   *  tab ended up once it settled. */
  landed?: string;
  /** What the page saw, and every page the browser held, when a click that
   *  should have opened a tab opened none. */
  lost?: string[];
}

/** Where the goal row's title sat before the review queue answered, and once
 *  the banner that answer fills was on screen. */
export interface RowPlace {
  width: number;
  before: number;
  after: number;
}

export interface NewTabRun {
  surfaces: string[];
  steps: ClickStep[];
  rows: RowPlace[];
}

const step = (what: string): void => phase('new-tab-driver', what);

const WIDTH = Number(process.argv[2]);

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
  /** Follow the opened tab until its address names this, and record it. */
  landsOn?: string;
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

/** The board drawn while the review queue's answer is held, then with it. */
async function rowPlace(cdp: Cdp, url: string, width: number, row: string): Promise<RowPlace> {
  const top = async (ready: string) =>
    (await cdp.evaluate(`(() => {
      const row = document.querySelector(${JSON.stringify(row)});
      return row && ${ready} ? row.getBoundingClientRect().top : null;
    })()`)) as number | null;
  const queue = await holdRequests(cdp, '*/review-items');
  await navigate(cdp, url);
  await until('the queue asked for', () => (queue.waiting() > 0 ? true : null));
  // Twice the same, with the queue still held: what else the board paints
  // above its rows is in.
  let last: number | null = null;
  const before = await until('the goal row settled, before the queue', async () => {
    const at = await top('true');
    const settled = at !== null && at === last;
    last = at;
    if (!settled) await sleep(250);
    return settled ? at : null;
  });
  await queue.release();
  const banner = `(() => {
    const b = document.getElementById('board-decisions');
    return b.getBoundingClientRect().height > 0 && getComputedStyle(b).visibility === 'visible';
  })()`;
  const after = await until('the banner the queue fills', () => top(banner));
  return { width, before, after };
}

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
  // A project: a repo with one file the board holds and some it does not.
  // Those are Library rows with no doc yet, whose address opens them on load.
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'new-tab-repo-')));
  const ident = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t' };
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      stdio: 'pipe',
      env: { ...process.env, ...ident, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  git('init', '-q');
  writeFileSync(join(repo, 'handbook.md'), '# Harborlight handbook\n');
  mkdirSync(join(repo, 'notes'));
  // One per click that binds one: each opened tab turns its file into a doc.
  for (let i = 1; i <= 4; i++) {
    writeFileSync(join(repo, 'notes', `survey-${i}.md`), `# Riverbend survey ${i}\n`);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  await board.post(`${B}/docs`, {
    docId: 'handbook',
    type: 'markdown',
    sourceUrl: join(repo, 'handbook.md'),
    title: 'Harborlight handbook',
  });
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
      // No doc yet: the new tab arrives on `library?open=` and binds the file.
      name: 'library project file',
      from: `${B}/library`,
      // The two project files changed together, so the list folds them into
      // one burst line; unfold it.
      prepare: `(() => {
        const t = document.querySelector('#board-library [data-lf-tab=modified]');
        if (t && t.getAttribute('aria-selected') !== 'true') t.click();
        for (const h of document.querySelectorAll('#board-library .library-burst-head[aria-expanded=false]')) h.click();
      })()`,
      selector: '#board-library [data-lf-panel=modified] a[data-open^="notes/survey-"]',
      href: { attr: 'href' },
      kinds: ['new-tab', 'middle'],
      landsOn: `${B}/docs/`,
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
  const rows: RowPlace[] = [];
  try {
    for (const [width, height] of SIZES.filter(([w]) => w === WIDTH)) {
      step(`walking at ${width}`);
      const cdp = await openPerson(width, height, {
        anonId: `new-tab-${width}`,
        name: 'Alice',
        ws,
      });
      await tracePage(cdp);
      const port = debugPortOf(cdp);
      if (port === undefined) throw new Error('no debugging port for the person');
      // The browser's own endpoint says which window each target is in.
      const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
        webSocketDebuggerUrl: string;
      };
      const browser = await Cdp.connect(version.webSocketDebuggerUrl);
      const windowOf = async (targetId: string): Promise<number> =>
        ((await browser.send('Browser.getWindowForTarget', { targetId })) as { windowId: number })
          .windowId;
      const self = (await cdp.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } };
      const home = await windowOf(self.targetInfo.targetId);
      step(`${width} the rows while the queue is on its way`);
      const goalTitle = `.board-goal-row[data-href$="goal=${board.goalId}"] .board-goal-title-text`;
      rows.push(await rowPlace(cdp, `${base}${B}`, width, goalTitle));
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
          const record = (
            after: string,
            opened: string[] | null,
            ownWindow: boolean[] = [],
            landed?: string,
            lost?: string[],
          ): void => {
            const one = {
              width,
              surface: s.name,
              kind,
              expected,
              before,
              after,
              opened,
              ownWindow,
            };
            steps.push({ ...one, ...(landed ? { landed } : {}), ...(lost ? { lost } : {}) });
            process.stderr.write(`  ${JSON.stringify({ ...one, landed })}\n`);
          };
          if (!at) {
            record(before, null);
            continue;
          }
          const had = new Set((await pages(port)).map((t) => t.id));
          await withTimeout(click(cdp, at, kind), 15_000, `the ${kind} click on ${s.name}`);
          let opened: string[] = [];
          const ownWindow: boolean[] = [];
          let landed: string | undefined;
          let lost: string[] | undefined;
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
            if (opened.length === 0) {
              lost = [
                `clicked ${at.x},${at.y}`,
                ...(await readTrace(cdp)),
                ...(await pages(port)).map((t) => `page ${had.has(t.id) ? 'old' : 'NEW'} ${t.url}`),
              ];
            }
            for (const t of added) ownWindow.push((await windowOf(t.id)) !== home);
            const first = added[0];
            if (s.landsOn && first) {
              const want = s.landsOn;
              landed = await until(
                `${s.name}'s tab arriving`,
                async () => {
                  const t = (await pages(port)).find((p) => p.id === first.id);
                  const at = t ? pathOf(t.url) : '';
                  return at.startsWith(want) ? at : null;
                },
                15_000,
              ).catch(async () =>
                pathOf((await pages(port)).find((p) => p.id === first.id)?.url ?? ''),
              );
            }
            for (const t of added) await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
          }
          record((await cdp.evaluate(ADDRESS)) as string, opened, ownWindow, landed, lost);
        }
      }
      browser.close();
      await closePerson(cdp);
    }
    const run: NewTabRun = { surfaces: surfaces.map((s) => s.name), steps, rows };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    board.lead.close();
    await shutdown();
  }
}

if (!SIZES.some(([w]) => w === WIDTH)) {
  step(`name one width: ${SIZES.map(([w]) => w).join(', ')}; got ${process.argv[2] ?? 'none'}`);
  process.exit(2);
}
await main();
process.exit(0);
