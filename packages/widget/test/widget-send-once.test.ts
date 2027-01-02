import type { Anchor } from '@claude-workspaces/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showThreadPopover } from '../src/widget-threads.ts';
import { FeedbackWidgetEl } from '../src/widget.ts';

/**
 * A comment or reply nobody answers is sent again under the same id, a bounded
 * number of times; an answer, whatever it says, ends it.
 *
 * The clock is injected, so "within ten seconds" is the clock's ten seconds.
 */

const anchor = { kind: 'element', snippet: { text: 'Saltmarsh' } } as unknown as Anchor;
const WORDS = 'Saltmarsh ferry should be first';

interface Sent {
  url: string;
  id: unknown;
  answer(status: number, body?: unknown): void;
  drop(): void;
}
let sent: Sent[];
const realFetch = globalThis.fetch;

/** The element's own posting methods, over state a mounted widget would hold. */
function widget(): FeedbackWidgetEl {
  const host = document.createElement('div');
  return Object.assign(Object.create(FeedbackWidgetEl.prototype), {
    shadow: host.attachShadow({ mode: 'open' }),
    user: { id: 'u-1', name: 'Alice', kind: 'known', color: '#1a7f37' },
    authToken: null,
    opts: { serverUrl: 'ws://board.test', workspaceId: 'w-1', docId: 'd-1' },
  }) as FeedbackWidgetEl;
}

const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    new Promise<Response>((ok, no) => {
      sent.push({
        url: String(url),
        id: JSON.parse(String(init?.body ?? '{}')).requestId,
        answer: (status, body = {}) => ok(new Response(JSON.stringify(body), { status })),
        drop: () => no(new TypeError('Load failed')),
      });
    })) as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

const sends = {
  comment: (el: FeedbackWidgetEl) => el.postNewThread(anchor, WORDS),
  reply: (el: FeedbackWidgetEl) => el.postReply('t-1', WORDS),
};

describe.each(['comment', 'reply'] as const)('a %s nobody answers', (kind) => {
  it('is sent again within ten seconds, under the same id, and the first answer settles it', async () => {
    const done = sends[kind](widget());
    await passes(0);
    expect(sent, 'CONTROL: sent once at first').toHaveLength(1);
    await passes(10_000);
    expect(sent).toHaveLength(2);
    expect(typeof sent[0]?.id).toBe('string');
    expect(sent[1]?.id).toBe(sent[0]?.id);
    // The FIRST send's answer, arriving late, still counts.
    sent[0]?.answer(200);
    expect(await done).toBe(true);
    await passes(120_000);
    expect(sent, 'no send after an answer').toHaveLength(2);
  });

  it('gives up after a few sends, and the same words sent by hand keep the id', async () => {
    const el = widget();
    const done = sends[kind](el).catch(() => false);
    await passes(120_000);
    expect(await done).toBe(false);
    const tried = sent.length;
    expect(tried).toBeGreaterThan(1);
    expect(tried).toBeLessThanOrEqual(4);

    const byHand = sends[kind](el);
    await passes(0);
    expect(sent[tried]?.id).toBe(sent[0]?.id);
    sent[tried]?.answer(200);
    expect(await byHand).toBe(true);

    // Landed: the same words again are another comment.
    void sends[kind](el);
    await passes(0);
    expect(typeof sent[tried + 1]?.id).toBe('string');
    expect(sent[tried + 1]?.id).not.toBe(sent[0]?.id);
  });

  it('is sent again when the network drops it', async () => {
    const done = sends[kind](widget());
    await passes(0);
    sent[0]?.drop();
    await passes(10_000);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent[1]?.id).toBe(sent[0]?.id);
    sent[1]?.answer(200);
    expect(await done).toBe(true);
  });

  it('is sent again when the tunnel answers for a server it could not reach', async () => {
    const done = sends[kind](widget());
    await passes(0);
    sent[0]?.answer(524);
    await passes(10_000);
    expect(sent.length).toBeGreaterThan(1);
    sent[1]?.answer(200);
    expect(await done).toBe(true);
  });

  it.each([400, 403, 404, 409, 500])('is not sent again after a %i', async (status) => {
    const done = sends[kind](widget());
    await passes(0);
    sent[0]?.answer(status);
    expect(await done).toBe(false);
    await passes(120_000);
    expect(sent).toHaveLength(1);
  });

  it('asked to sign in, it stops: signing in sends it', async () => {
    const el = Object.assign(widget(), { signInToWrite: true });
    const done = sends[kind](el);
    await passes(0);
    sent[0]?.answer(401, { error: 'sign_in_required' });
    expect(await done).toBe(false);
    await passes(120_000);
    expect(sent).toHaveLength(1);
  });
});

describe('what is not sent again', () => {
  it('a write the server does not de-duplicate goes once', async () => {
    const el = widget();
    void el.setStatus('t-1', 'resolved');
    void el.postAnswer('t-1', 'c-1', 'Yes').catch(() => {});
    await passes(120_000);
    expect(sent.map((s) => s.url.split('/').pop())).toEqual(['resolve', 'answer']);
  });
});

describe('a reply that fails after its popover was redrawn', () => {
  it('comes back with its words and says it was not sent', async () => {
    const el = widget();
    let refuse: (ok: boolean) => void = () => {};
    el.postReply = () => new Promise<boolean>((r) => (refuse = r));
    const thread = {
      id: 't-1',
      status: 'open',
      anchor: { kind: 'subject' },
      comments: [{ id: 'c-0', author: { name: 'Alice', color: '#1a7f37' }, text: 'x', ts: 1 }],
    } as unknown as Parameters<typeof showThreadPopover>[1];
    showThreadPopover(el, thread, 10, 10);
    const pop = el.shadow.querySelector('.thread-popover') as HTMLElement;
    (pop.querySelector('textarea') as HTMLTextAreaElement).value = WORDS;
    (pop.querySelector('.submit') as HTMLElement).click();
    (pop.querySelector('.close') as HTMLElement).click();
    expect(el.shadow.querySelector('.thread-popover'), 'CONTROL: closed').toBeNull();
    refuse(false);
    await passes(0);
    const back = el.shadow.querySelector('.thread-popover');
    expect(back?.querySelector('textarea')?.value).toBe(WORDS);
    expect(back?.querySelector('.composer-err')?.textContent).toContain('Not sent');
  });
});
