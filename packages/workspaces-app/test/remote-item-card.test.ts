/**
 * The card for an item another server holds, drawn by the board's own
 * walkthrough in Home's page: its words are text whatever they hold, what the
 * reader typed survives a redraw and a failed send, and it is called sent
 * only once that server has confirmed it.
 */
import type { HomeRemoteItem } from '@claude-workspaces/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openRemoteItem, rereadOpenItem } from '../src/reviews/remote-item.ts';

const KEY = 'w-riverbend:task-review:t-1:r-1';
const HREF = 'https://riverbend.harborlight.test/workspaces/w-riverbend?task=t-1';
const base: HomeRemoteItem = {
  key: KEY,
  kind: 'task-review',
  board: 'Riverbend',
  title: 'Riverbend notes',
  ask: 'Friday or Monday?',
  askedBy: 'Riverbend Bot',
  since: 1_790_000_000_000,
  href: HREF,
  content: {
    shape: 'decision',
    detail: 'Both dates work.',
    options: [
      { id: 'fri', label: 'Friday' },
      { id: 'mon', label: 'Monday' },
    ],
    answerable: true,
  },
  reached: true,
  answering: 'here',
};

/** What the server holds now; null when it lists no such item. */
let held: HomeRemoteItem | null;
let reply: () => Promise<Response>;
let posted: unknown[];

const flush = () => new Promise((r) => setTimeout(r, 0));
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i += 1) await flush();
};
const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(`#remote-item ${sel}`);
const box = () => $<HTMLTextAreaElement>('textarea');
const status = () => $('.board-walk-remote-status')?.textContent ?? '';
const rows = () => document.querySelectorAll(`[data-remote-item="${KEY}"]`).length;
const isOpen = () => document.getElementById('remote-item')?.hidden === false;
const type = (words: string) => {
  const ta = box();
  if (!ta) throw new Error('no box');
  ta.value = words;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
};
const submit = () =>
  box()?.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const pick = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('#remote-item .board-walk-option')]
    .find((b) => b.textContent?.includes(label))
    ?.click();
/** A refused send puts the words back a moment after it says so. */
const typed = async (words: string) => {
  await until(() => box()?.value === words);
  return box()?.value;
};
const heldShut = () => box()?.closest('[inert]') !== null;

async function open(over: Partial<HomeRemoteItem> = {}) {
  held = { ...base, ...over };
  expect(await openRemoteItem(KEY)).toBe(true);
  await until(() => $('.board-walk-title') !== null);
}

beforeEach(() => {
  posted = [];
  reply = async () => Response.json({ recorded: 'answered', open: false });
  document.body.innerHTML = `<ul><li><a href="${HREF}" data-remote-item="${KEY}">Riverbend notes</a></li></ul>
    <section id="remote-item" data-css="" hidden></section>`;
  vi.stubGlobal('scrollTo', () => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push([url, JSON.parse(String(init.body))]);
        return reply();
      }
      return held && url.startsWith('/api/home-remote-item?key=')
        ? Response.json(held)
        : new Response('{}', { status: 404 });
    }),
  );
});
afterEach(async () => {
  // The card closes as it would on the browser's Back.
  window.dispatchEvent(new PopStateEvent('popstate'));
  await flush();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('what the card shows', () => {
  it('has the question, the detail, the options and the link to its own board', async () => {
    await open();
    const card = document.getElementById('remote-item');
    expect(card?.hidden).toBe(false);
    expect($('.board-walk-title')?.textContent).toBe('Friday or Monday?');
    expect($('.board-walk-body')?.textContent).toContain('Both dates work.');
    expect(card?.querySelectorAll('.board-walk-option')).toHaveLength(2);
    const link = $<HTMLAnchorElement>('.board-walk-where-link');
    expect(link?.getAttribute('href')).toBe(HREF);
    expect(link?.rel).toContain('noopener');
  });

  it('draws hostile words as the characters they are', async () => {
    const hostile =
      '<script>window.hit=1</script><img src="https://evil.harborlight.test/x"> [go](https://evil.harborlight.test) ![p](https://evil.harborlight.test/p) <form action="https://evil.harborlight.test"><input></form>';
    await open({
      ask: hostile,
      title: hostile,
      askedBy: hostile,
      board: hostile,
      content: {
        shape: 'decision',
        detail: hostile,
        options: [{ id: 'a', label: hostile, detail: hostile }],
        answerable: true,
      },
    });
    const card = document.getElementById('remote-item');
    for (const tag of ['script', 'img', 'input', 'iframe']) {
      expect(card?.querySelector(tag), tag).toBeNull();
    }
    expect([...(card?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href'))).toEqual([
      HREF,
    ]);
    for (const form of card?.querySelectorAll('form') ?? []) {
      expect(form.getAttribute('action')).toBeNull();
    }
    expect($('.board-walk-body')?.textContent).toBe(hostile);
  });

  it.each(['secret', 'grant'] as const)(
    'gives a %s no box and no button to press',
    async (shape) => {
      await open({ content: { shape, answerable: true } });
      expect($('.board-walk-title')?.textContent).toBe('Friday or Monday?');
      expect($('textarea')).toBeNull();
      expect($('input')).toBeNull();
      expect($('form')).toBeNull();
      expect(status()).toBe('Answer it on its own board.');
      expect($('.board-walk-where-link')?.getAttribute('href')).toBe(HREF);
    },
  );

  it('says when its server was not reached, and keeps the link', async () => {
    await open({ reached: false });
    expect($('.board-walk-remote-note')?.textContent).toContain('was not reached');
    expect($('.board-walk-where-link')?.getAttribute('href')).toBe(HREF);
  });

  it('opens nothing for an item this server does not hold', async () => {
    held = null;
    expect(await openRemoteItem(KEY)).toBe(false);
    expect(isOpen()).toBe(false);
  });
});

describe('an answer', () => {
  it('is a tapped option by its id, and takes the row off and closes once confirmed', async () => {
    let confirm: (r: Response) => void = () => {};
    reply = () =>
      new Promise<Response>((resolve) => {
        confirm = resolve;
      });
    await open();
    pick('Friday');
    await until(() => posted.length === 1);
    expect(posted).toEqual([
      ['/api/home-remote-item/answer', { key: KEY, since: base.since, optionId: 'fri' }],
    ]);
    await until(() => status() === 'Sending…');
    // Nothing has come back, so nothing is called sent.
    expect(status()).toBe('Sending…');
    expect(rows()).toBe(1);
    expect(isOpen()).toBe(true);
    confirm(Response.json({ recorded: 'answered', open: false }));
    await until(() => !isOpen());
    expect(isOpen()).toBe(false);
    expect(rows()).toBe(0);
  });

  it('that was not sent keeps the words and can be tried again', async () => {
    reply = async () => Response.json({ error: 'not-sent' }, { status: 502 });
    await open();
    type('Friday, after lunch');
    submit();
    await until(() => status().startsWith('Not sent'));
    expect(status()).toContain('Not sent');
    expect(await typed('Friday, after lunch')).toBe('Friday, after lunch');
    expect(heldShut()).toBe(false);
    expect(rows()).toBe(1);
    expect($('.board-walk-where-link')?.getAttribute('href')).toBe(HREF);
  });

  it('that may have landed is held until the item has been read again', async () => {
    reply = async () => {
      // The server marks the item until it has read that board's feed.
      held = { ...base, answering: 'unconfirmed' };
      return Response.json({ error: 'unconfirmed' }, { status: 504 });
    };
    await open();
    type('Friday, after lunch');
    submit();
    await until(() => status().startsWith('Not confirmed'));
    expect(status()).toContain('Not confirmed');
    expect(await typed('Friday, after lunch')).toBe('Friday, after lunch');
    expect(heldShut()).toBe(true);
    held = { ...base };
    await rereadOpenItem();
    await until(() => !heldShut());
    expect(status()).toContain('still open');
    expect(await typed('Friday, after lunch')).toBe('Friday, after lunch');
  });

  it('to an item already answered there says so and stays shut', async () => {
    reply = async () => {
      held = null;
      return Response.json({ error: 'answered' }, { status: 409 });
    };
    await open();
    type('Monday');
    submit();
    await until(() => status().includes('already answered'));
    expect(status()).toContain('already answered');
    await rereadOpenItem();
    await flush();
    expect(status()).toContain('already answered');
    expect(heldShut()).toBe(true);
    expect(await typed('Monday')).toBe('Monday');
  });
});

describe('a redraw of the list underneath', () => {
  it('leaves the card, its box and the typed words alone', async () => {
    await open();
    type('Half a sen');
    const ta = box();
    held = { ...base, reached: false };
    await rereadOpenItem();
    await until(() => $('.board-walk-remote-note')?.textContent !== '');
    expect($('.board-walk-remote-note')?.textContent).toContain('was not reached');
    expect(box()).toBe(ta);
    expect(box()?.value).toBe('Half a sen');
  });

  it('says when the item closed there, and when its question changed', async () => {
    await open();
    type('Half a sen');
    held = { ...base, since: base.since + 1, ask: 'Saturday or Sunday?' };
    await rereadOpenItem();
    await until(() => status() !== '');
    expect(status()).toContain('changed');
    expect($('.board-walk-title')?.textContent).toBe('Saturday or Sunday?');
    expect(box()?.value).toBe('Half a sen');
    held = null;
    await rereadOpenItem();
    await until(() => heldShut());
    expect(status()).toContain('no longer open');
    expect(box()?.value).toBe('Half a sen');
  });

  it('keeps the card as it is when the read itself fails', async () => {
    await open();
    vi.stubGlobal('fetch', async () => new Response('', { status: 500 }));
    await rereadOpenItem();
    await flush();
    expect(status()).toBe('');
    expect(heldShut()).toBe(false);
  });
});
