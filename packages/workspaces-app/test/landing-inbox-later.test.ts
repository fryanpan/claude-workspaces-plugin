/**
 * The lines under "Show N later" on the front page: they open, snooze and
 * remove exactly as the list's lines do, and nothing in the shut fold takes
 * the cursor. The markup is the shape `inbox/section.ts` draws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startInbox, swapInboxFrom } from '../src/landing-inbox.ts';

const LINE = (id: string, purpose: string) =>
  `<div class="inbox-row" data-row="${id}" data-channel="Email"><div class="inbox-line"><div class="inbox-swipe-under"></div><button type="button" class="board-review-row" aria-expanded="false"><span class="board-review-row-title">${purpose}</span></button><div class="inbox-line-acts"><button type="button" class="inbox-snooze-btn" data-act="snooze" aria-label="Snooze"></button></div></div></div>`;

const MAIN = 'ib-aaaaaaaaaaaa';
const LATER = 'ib-bbbbbbbbbbbb';
const YES = LINE(MAIN, 'Wants a yes on the Saltmarsh dates');
const FORM = LINE(LATER, 'Says the Harborlight form is in');
const section = (main: string, later: string) =>
  `<section id="inbox" class="inbox-front" tabindex="-1"><div class="inbox-rows">${main}</div><button type="button" class="inbox-fold-line" data-fold="later" aria-expanded="false">Show 1 later</button><div class="inbox-fold" data-fold-body="later" hidden>${later}</div><div class="inbox-foot"><span class="inbox-count">1 open</span></div></section>`;
const SECTION = section(YES, FORM);

type Call = { url: string; init?: RequestInit };
let calls: Call[];

beforeEach(() => {
  document.body.innerHTML = SECTION;
  calls = [];
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/body')) return new Response(JSON.stringify({ body: 'Form', link: null }));
      if (url === '/') return new Response(`<html><body>${SECTION}</body></html>`);
      return new Response(JSON.stringify({ ok: true }));
    }),
  );
  startInbox();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const until = async (check: () => boolean) => {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(check()).toBe(true);
};
const key = (k: string) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k }));
const toggle = () => document.querySelector('[data-fold="later"]') as HTMLButtonElement;
const body = () => document.querySelector('[data-fold-body="later"]') as HTMLElement;
const line = () => document.querySelector(`[data-row="${LATER}"]`) as HTMLElement;
const cursor = () => document.querySelector<HTMLElement>('.inbox-row-cursor')?.dataset.row ?? null;
const posted = (action: string) =>
  calls.filter(
    (c) =>
      c.url === `/inbox/rows/${LATER}/state` &&
      (JSON.parse(String(c.init?.body)) as { action: string }).action === action,
  );

/** Another device's change: the section as the server draws it now. */
const redrawn = (main: string, later: string) =>
  swapInboxFrom(new DOMParser().parseFromString(section(main, later), 'text/html'));

describe('the "later" fold', () => {
  it('opens on a tap, and a line inside opens and shows its message', async () => {
    toggle().click();
    expect(body().hidden).toBe(false);
    expect(toggle().textContent).toBe('Hide 1 later');
    line().querySelector<HTMLButtonElement>('.board-review-row')?.click();
    await until(() => line().querySelector('.inbox-msg')?.textContent === 'Form');
    expect(calls[0]?.url).toBe(`/inbox/rows/${LATER}/body`);
  });

  it('a line inside snoozes from its clock', async () => {
    toggle().click();
    line().querySelector<HTMLButtonElement>('.inbox-snooze-btn')?.click();
    document.querySelector<HTMLButtonElement>('.inbox-modal .inbox-modal-opt')?.click();
    await until(() => posted('snooze').length === 1);
  });

  it('j reaches a line inside only while the fold is open, and `e` removes it', async () => {
    key('j');
    key('j');
    expect(cursor()).toBe(MAIN);
    toggle().click();
    key('j');
    expect(cursor()).toBe(LATER);
    key('e');
    await until(() => posted('remove').length === 1);
  });

  it('shutting it puts away the open line and the cursor with it', async () => {
    toggle().click();
    line().querySelector<HTMLButtonElement>('.board-review-row')?.click();
    await until(() => line().querySelector('.inbox-msg') !== null);
    toggle().click();
    expect(body().hidden).toBe(true);
    expect(line().classList.contains('inbox-row-open')).toBe(false);
    expect(cursor()).toBeNull();
  });

  it('a line he is reading opens the fold with it when it moves under "later"', async () => {
    document.body.innerHTML = section(YES + FORM, '');
    line().querySelector<HTMLButtonElement>('.board-review-row')?.click();
    await until(() => line().querySelector('.inbox-msg')?.textContent === 'Form');
    expect(redrawn(YES, FORM)).toBe(true);
    expect(body().hidden).toBe(false);
    expect(line().querySelector('.inbox-msg')?.textContent).toBe('Form');
  });

  it('after a chosen line moves out of sight, keys act on no line until j or k', async () => {
    document.body.innerHTML = section(YES + FORM, '');
    key('j');
    key('j');
    expect(cursor()).toBe(LATER);
    redrawn(YES, FORM);
    expect(cursor()).toBeNull();
    key('e');
    key('b');
    expect(document.querySelector('.inbox-modal')).toBeNull();
    key('j');
    expect(cursor()).toBe(MAIN);
    key('e');
    await until(() => calls.some((c) => c.url.endsWith('/state')));
    // The one state call is the line chosen after the move.
    expect(calls.filter((c) => c.url.endsWith('/state')).map((c) => c.url)).toEqual([
      `/inbox/rows/${MAIN}/state`,
    ]);
  });
});

describe('a line pushed past the fifth by a change elsewhere', () => {
  const others = ['c', 'd', 'e', 'f'].map((c) => LINE(`ib-${c.repeat(12)}`, 'Asks')).join('');
  const MORE = '<button type="button" class="inbox-more" data-more>1 more</button>';

  it('stays on show while he reads it, and "Show fewer" puts it away', async () => {
    document.body.innerHTML = section(FORM + others, '');
    line().querySelector<HTMLButtonElement>('.board-review-row')?.click();
    await until(() => line().querySelector('.inbox-msg')?.textContent === 'Form');
    redrawn(YES + others + FORM + MORE, '');
    expect(line().hidden).toBe(false);
    expect(line().querySelector('.inbox-msg')?.textContent).toBe('Form');
    document.querySelector<HTMLButtonElement>('[data-more]')?.click();
    expect(line().hidden).toBe(true);
    expect(line().classList.contains('inbox-row-open')).toBe(false);
  });

  it('is no longer the chosen line when he was not reading it', () => {
    document.body.innerHTML = section(FORM + others, '');
    key('j');
    expect(cursor()).toBe(LATER);
    redrawn(YES + others + FORM + MORE, '');
    expect(line().hidden).toBe(true);
    expect(cursor()).toBeNull();
  });
});
