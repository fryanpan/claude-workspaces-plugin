#!/usr/bin/env bun
/**
 * Every page and tab of a board has its own address: click it, read the
 * address, reload, and check the same thing is on screen. Headless Chromium
 * against a real server and the real bundles, at 1180x820 and 430x932.
 *
 * Spawned by `board-tabs-browser.test.ts`, which reads the JSON it prints.
 */
import { type Cdp, withTimeout } from '../../../scripts/headless-chrome.ts';
import {
  ADDRESS,
  SIZES,
  bootBoard,
  closePerson,
  deadline,
  navigate,
  openPerson,
  phase,
  shutdown,
  until,
} from './follow-browser-kit.ts';

export interface TabStep {
  width: number;
  name: string;
  /** The address the click left. */
  address: string;
  shown: boolean;
  /** The address and the screen after a reload. */
  reloaded: string;
  shownAfterReload: boolean;
  /** What was on the page when the tab did not show, before or after the
   *  reload: the reading a red CI run needs and cannot reproduce. */
  /** The page state at each point the tab did not show. */
  missing?: Array<{ when: 'click' | 'reload'; page: unknown }>;
}

export interface BoardTabsRun {
  workspaceId: string;
  taskId: string;
  goalId: string;
  steps: TabStep[];
}

const step = (what: string): void => phase('board-tabs-driver', what);

/** A CDP call into the page, bounded and named, so a page that stops
 *  answering fails at this call rather than at the driver's budget. */
const ask = (cdp: Cdp, what: string, expression: string): Promise<unknown> =>
  withTimeout(cdp.evaluate(expression), 15_000, what);

/** The page as the reader saw it: where it is, whether it finished loading,
 *  what the board's main area and the wanted element hold. */
const pageState = (shown: string) => `(() => {
  const main = document.querySelector('#board-main');
  const want = document.querySelector(${JSON.stringify(shown)});
  return {
    address: location.pathname + location.search,
    readyState: document.readyState,
    main: main ? { drawn: main.getClientRects().length > 0, children: main.children.length } : null,
    want: want ? { drawn: want.getClientRects().length > 0, hidden: want.closest('[hidden]') !== null } : null,
    nav: [...document.querySelectorAll('.board-nav-item[data-nav]')].map((e) => [e.getAttribute('data-nav'), e.getAttribute('aria-current')]),
  };
})()`;

const click = (selector: string) => `document.querySelector(${JSON.stringify(selector)})?.click()`;
const nav = (name: string) => click(`.board-nav-item[data-nav="${name}"]`);
const drawn = (selector: string) => `(() => {
  const e = document.querySelector(${JSON.stringify(selector)});
  return !!e && e.getClientRects().length > 0;
})()`;

interface Tab {
  name: string;
  /** A page to start from, for a tab reached from somewhere else. */
  from?: string;
  /** What the reader clicks; without it, the address is a link they opened. */
  act?: string;
  /** What has to be there before the click can land. */
  ready?: string;
  /** Selector for what the tab shows. */
  shown: string;
}

async function reach(cdp: Cdp, base: string, tab: Tab): Promise<void> {
  if (tab.from !== undefined) {
    step(`  load ${tab.from}`);
    await navigate(cdp, `${base}${tab.from}`);
  }
  step('  wait for #board-main');
  await until(`${tab.name} ready`, async () =>
    (await cdp.evaluate(drawn('#board-main'))) ? true : null,
  );
  if (tab.ready) {
    const ready = tab.ready;
    step(`  wait for ${ready}`);
    await until(`${tab.name} can be clicked`, async () =>
      (await cdp.evaluate(`!!document.querySelector(${JSON.stringify(ready)})`)) ? true : null,
    );
  }
  if (tab.act) {
    step('  click');
    await ask(cdp, `the click for ${tab.name}`, tab.act);
  }
}

async function main(): Promise<void> {
  deadline('board-tabs-driver', 170_000);
  const board = await bootBoard('board-tabs');
  const { base, ws } = board;
  const B = `/workspaces/${ws}`;
  const steps: TabStep[] = [];
  try {
    const tabs: Tab[] = [
      { name: 'home', from: B, act: nav('home'), shown: '#board-home' },
      { name: 'tasks', act: nav('tasks'), shown: '#board' },
      { name: 'library', act: nav('library'), shown: '#board-library' },
      // A link, because a board this small has no "all files" button to press;
      // `library-page.test.ts` presses it.
      { name: 'library files', from: `${B}/library?list=files`, shown: '.library-all' },
      { name: 'activity', from: B, act: nav('activity'), shown: '#board-activity' },
      {
        name: 'task comments',
        from: B,
        act: click(`[data-task-id="${board.taskId}"] .board-task-open`),
        ready: `[data-task-id="${board.taskId}"] .board-task-open`,
        shown: '.board-detail-tab-comments[aria-selected="true"]',
      },
      {
        name: 'task activity',
        act: click('.board-detail-tab-activity'),
        ready: '.board-detail-tab-activity',
        shown: '.board-detail-tab-activity[aria-selected="true"]',
      },
      { name: 'goal', from: `${B}?goal=${board.goalId}`, shown: '#board-goal-detail' },
      {
        name: 'settings',
        from: B,
        act: click('#board-settings'),
        ready: '#board-settings',
        shown: '#board-settings-view',
      },
      {
        name: 'settings notifications',
        act: click('.settings-subnav [data-type="notifications"]'),
        ready: '.settings-subnav [data-type="notifications"]',
        shown: '[data-pane="notifications"]',
      },
      {
        name: 'settings prompts',
        act: click('.settings-subnav [data-type="prompts"]'),
        ready: '.settings-subnav [data-type="prompts"]',
        shown: '[data-pane="prompts"]',
      },
    ];
    // Each size and each tab is a call, not a pass of a loop. In Bun 1.3.10 a
    // closure made in a later pass can read an earlier pass's variables
    // (#1699). Here that is the first size's page, already closed, and a wait
    // on it hung this driver at the second size until its deadline.
    const walkAt = async (width: number, height: number): Promise<void> => {
      step(`walking at ${width}`);
      const firstPerson = await openPerson(width, height, {
        anonId: `first-person-tabs${width}`,
        name: 'Alice',
        ws,
      });
      await navigate(firstPerson, `${base}${B}`);
      const openTab = async (tab: Tab): Promise<void> => {
        step(`${width} ${tab.name}`);
        await reach(firstPerson, base, tab);
        const seen = async () =>
          (await until(`${tab.name} on screen`, async () =>
            (await firstPerson.evaluate(drawn(tab.shown))) ? true : null,
          ).catch(() => false)) === true;
        const look = async (when: 'click' | 'reload') => ({
          when,
          page: await ask(
            firstPerson,
            `the page state for ${tab.name}`,
            pageState(tab.shown),
          ).catch((x: Error) => x.message),
        });
        step(`  wait for ${tab.shown}`);
        const shown = await seen();
        const missing = shown ? undefined : await look('click');
        const address = (await ask(firstPerson, 'the address', ADDRESS)) as string;
        step(`  reload ${address}`);
        await navigate(firstPerson, `${base}${address}`);
        step(`  wait for ${tab.shown} after the reload`);
        const shownAfterReload = await seen();
        const missingAfter = shownAfterReload ? undefined : await look('reload');
        const readings = [missing, missingAfter].filter((m) => m !== undefined);
        const reloaded = (await ask(firstPerson, 'the address', ADDRESS)) as string;
        steps.push({
          width,
          name: tab.name,
          address,
          shown,
          reloaded,
          shownAfterReload,
          ...(readings.length > 0 ? { missing: readings } : {}),
        });
      };
      for (const tab of tabs) await openTab(tab);
      await closePerson(firstPerson);
    };
    for (const [width, height] of SIZES) await walkAt(width, height);
    const run: BoardTabsRun = {
      workspaceId: ws,
      taskId: board.taskId,
      goalId: board.goalId,
      steps,
    };
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
  } finally {
    board.lead.close();
    await shutdown();
  }
}

await main();
process.exit(0);
