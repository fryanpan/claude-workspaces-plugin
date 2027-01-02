import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftKey } from '../src/draft-store.ts';
import { enterFeedbackMode } from '../src/widget-picker.ts';
import { showThreadPopover } from '../src/widget-threads.ts';
import type { FeedbackWidgetEl } from '../src/widget.ts';

/**
 * A comment the page gave up on, and what becomes of it: it may land after
 * all, other comments are written after it, or its writer cancels it. The clock and the network are injected.
 */

const DOC = 'd-unsent';
const FIRST = 'Saltmarsh ferry should be first';
const SECOND = 'Riverbend opens at ten now';

interface Send {
  text: string;
  id: unknown;
  land(): void;
  refuse(): void;
}
let sends: Send[];
const realFetch = globalThis.fetch;

const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const draft = (): string | null => {
  const v = sessionStorage.getItem(draftKey('comment', DOC));
  return v ? (JSON.parse(v) as { t: string }).t : null;
};

async function mounted(): Promise<FeedbackWidgetEl> {
  (
    window as unknown as { happyDOM?: { setViewport(v: { width: number }): void } }
  ).happyDOM?.setViewport({ width: 1180 });
  class FakeWS {
    static OPEN = 1;
    readyState = 1;
    binaryType = 'arraybuffer';
    addEventListener(): void {}
    removeEventListener(): void {}
    send(): void {}
    close(): void {}
  }
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;
  const mod = await import('../src/widget.ts');
  const el = mod.FeedbackWidget.init({ workspaceId: 'w-1', docId: DOC, user: 'user' });
  return el;
}

/** Arm a pick, tap `id` and type into the composer that opens. */
function write(el: FeedbackWidgetEl, id: string, text: string): HTMLElement {
  enterFeedbackMode(el);
  document.elementFromPoint = () => document.getElementById(id);
  window.dispatchEvent(
    new PointerEvent('pointerup', { clientX: 40, clientY: 40, bubbles: true, cancelable: true }),
  );
  const cards = el.shadow.querySelectorAll<HTMLElement>('.composer');
  expect(cards, 'never more than one composer').toHaveLength(1);
  const card = cards[0] as HTMLElement;
  const ta = card.querySelector('textarea') as HTMLTextAreaElement;
  ta.value = text;
  ta.dispatchEvent(new Event('input'));
  return card;
}
const press = (card: HTMLElement, button: '.submit' | '.cancel') =>
  (card.querySelector(button) as HTMLButtonElement).click();
const field = (card: HTMLElement) => card.querySelector('textarea') as HTMLTextAreaElement;

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  sends = [];
  document.body.innerHTML =
    '<main><p id="title">Harborlight Ferries</p><p id="lede">Riverbend opens at nine.</p></main>';
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Promise.resolve(new Response('{}'));
    return new Promise<Response>((ok) => {
      const body = JSON.parse(String(init.body ?? '{}'));
      sends.push({
        text: body.text,
        id: body.requestId,
        land: () => ok(new Response('{}')),
        refuse: () => ok(new Response('{}', { status: 500 })),
      });
    });
  }) as typeof fetch;
});
afterEach(() => {
  for (const el of document.querySelectorAll('claude-feedback-widget')) el.remove();
  for (const el of document.querySelectorAll('.cfw-overlay, #cfw-light-styles')) el.remove();
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

/** The first comment, posted and given up on. */
async function unsent(el: FeedbackWidgetEl): Promise<HTMLElement> {
  const card = write(el, 'title', FIRST);
  press(card, '.submit');
  await passes(60_000);
  expect(card.querySelector('.composer-err')?.textContent, 'CONTROL: given up on').toContain(
    'Not sent',
  );
  expect(draft(), 'CONTROL: written down').toBe(FIRST);
  return card;
}

describe('a comment the page gave up on', () => {
  it('goes from the page when one of its sends lands after all', async () => {
    const el = await mounted();
    await unsent(el);
    sends[0]?.land();
    await passes(0);
    expect(el.shadow.querySelector('.composer')).toBeNull();
    expect(el.shadow.querySelector('.composer-err')).toBeNull();
    expect(draft(), 'nothing to bring back on a reload').toBeNull();
  });

  it('keeps the words it was sent with, so posting again is the same comment', async () => {
    const el = await mounted();
    const card = await unsent(el);
    expect(field(card).readOnly).toBe(true);
    const tried = sends.length;
    press(card, '.submit');
    await passes(0);
    expect(sends[tried]).toMatchObject({ text: FIRST, id: sends[0]?.id });
  });

  it('is a new comment when the same words are posted again after it landed', async () => {
    const el = await mounted();
    await unsent(el);
    sends[0]?.land();
    await passes(0);
    const again = sends.length;
    press(write(el, 'title', FIRST), '.submit');
    await passes(0);
    expect(sends[again]?.text).toBe(FIRST);
    expect(sends[again]?.id).not.toBe(sends[0]?.id);
  });

  it.each(['.submit', '.cancel'] as const)(
    'is still written down after another comment ends with %s',
    async (button) => {
      const el = await mounted();
      await unsent(el);
      const other = write(el, 'lede', SECOND);
      expect(draft(), 'CONTROL: the words being typed come first').toBe(SECOND);
      press(other, button);
      await passes(0);
      sends.find((s) => s.text === SECOND)?.land();
      await passes(0);
      expect(draft()).toBe(FIRST);
    },
  );

  it('leaves the other comment written down when it is cancelled', async () => {
    const el = await mounted();
    const card = await unsent(el);
    write(el, 'lede', SECOND);
    press(card, '.cancel');
    expect(draft()).toBe(SECOND);
  });
});

describe('a comment the reader went on from', () => {
  it('waits whole on its element, and goes again as the same comment', async () => {
    const el = await mounted();
    const card = await unsent(el);
    write(el, 'lede', SECOND);
    expect(card.isConnected).toBe(false);
    const again = write(el, 'title', FIRST);
    expect(again).toBe(card);
    expect(again.textContent).toContain('Not sent');
    const tried = sends.length;
    press(again, '.submit');
    await passes(0);
    expect(sends[tried]).toMatchObject({ text: FIRST, id: sends[0]?.id });
  });

  it('comes back when it fails, once the comment being written ends', async () => {
    const el = await mounted();
    const card = write(el, 'title', FIRST);
    press(card, '.submit');
    await passes(0);
    const other = write(el, 'lede', SECOND);
    await passes(60_000);
    expect(other.isConnected, 'the reader is not interrupted').toBe(true);
    expect(card.isConnected).toBe(false);
    press(other, '.cancel');
    expect(card.isConnected).toBe(true);
    expect(card.textContent).toContain('Not sent');
    expect(field(card).value).toBe(FIRST);
  });

  for (const answer of ['land', 'refuse'] as const) {
    it(`leaves a pick armed during the send armed when the answer is: ${answer}`, async () => {
      const el = await mounted();
      const card = write(el, 'title', FIRST);
      press(card, '.submit');
      await passes(0);
      enterFeedbackMode(el);
      expect(card.isConnected, 'CONTROL: still sending, on the page').toBe(true);
      sends[0]?.[answer]();
      await passes(0);
      expect(card.isConnected).toBe(answer === 'refuse');
      expect(el.feedbackMode).toBe(true);
      expect(document.body.classList.contains('cfw-feedback-mode')).toBe(true);
      expect(el.shadow.querySelector('.picker-banner')).not.toBeNull();
      if (answer === 'land') expect(document.getElementById('title')?.style.outline).toBe('');

      document.elementFromPoint = () => document.getElementById('lede');
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 40, clientY: 40 }));
      const open = el.shadow.querySelectorAll<HTMLElement>('.composer');
      expect(open).toHaveLength(1);
      expect(open[0]).not.toBe(card);
      expect(field(open[0] as HTMLElement).value).toBe('');
      // A refused comment waits whole on its own element.
      if (answer === 'refuse') expect(field(write(el, 'title', FIRST))).toBe(field(card));
    });
  }

  it('leaves the comment being written alone when it lands', async () => {
    const el = await mounted();
    press(write(el, 'title', FIRST), '.submit');
    await passes(0);
    const other = write(el, 'lede', SECOND);
    sends[0]?.land();
    await passes(0);
    expect(other.isConnected).toBe(true);
    expect(field(other).value).toBe(SECOND);
    press(other, '.cancel');
    expect(el.shadow.querySelector('.composer')).toBeNull();
  });
});

it('a comment cancelled while it posts does not come back', async () => {
  const el = await mounted();
  const card = write(el, 'title', FIRST);
  press(card, '.submit');
  await passes(0);
  expect(sends, 'CONTROL: on its way').toHaveLength(1);
  press(card, '.cancel');
  await passes(60_000);
  expect(el.shadow.querySelector('.composer')).toBeNull();
  expect(draft()).toBeNull();
});

describe('a reply', () => {
  const open = async () => {
    const el = await mounted();
    showThreadPopover(
      el,
      {
        id: 't-1',
        status: 'open',
        anchor: { kind: 'subject' },
        comments: [{ id: 'c-0', author: { name: 'Bob', color: '#1a7f37' }, text: 'x', ts: 1 }],
      } as unknown as Parameters<typeof showThreadPopover>[1],
      10,
      10,
    );
    const pop = el.shadow.querySelector('.thread-popover') as HTMLElement;
    field(pop).value = FIRST;
    press(pop, '.submit');
    await passes(0);
    return pop;
  };

  it('given up on keeps its words locked, and closes its popover when it lands after all', async () => {
    const pop = await open();
    expect(field(pop).readOnly, 'the box holds still while it sends').toBe(true);
    await passes(60_000);
    expect(field(pop).value, 'CONTROL: given up on').toBe(FIRST);
    expect(field(pop).readOnly).toBe(true);
    sends[0]?.land();
    await passes(0);
    expect(pop.isConnected).toBe(false);
  });

  it('is a new reply when the same words are sent again after it landed', async () => {
    await open();
    await passes(60_000);
    sends[0]?.land();
    await passes(0);
    const again = sends.length;
    await open();
    expect(sends[again]?.text).toBe(FIRST);
    expect(sends[again]?.id).not.toBe(sends[0]?.id);
  });

  it('that lands while it is being retried stays closed when the retry gets no answer', async () => {
    const pop = await open();
    await passes(60_000);
    const retry = sends.length;
    press(pop, '.submit');
    await passes(0);
    expect(sends[retry]?.id, 'CONTROL: the same reply').toBe(sends[0]?.id);
    sends[0]?.land();
    await passes(0);
    sends[1]?.land();
    await passes(60_000);
    expect(pop.isConnected).toBe(false);
  });

  it('being edited after a refusal stays open when the first words land', async () => {
    const pop = await open();
    await passes(8_000);
    sends[1]?.refuse();
    await passes(0);
    field(pop).value = SECOND;
    sends[0]?.land();
    await passes(0);
    expect(pop.isConnected).toBe(true);
    expect(field(pop).value).toBe(SECOND);
  });

  it('edited after a refusal stays when the first words land, and comes back if it fails', async () => {
    const pop = await open();
    await passes(8_000);
    sends[1]?.refuse();
    await passes(0);
    expect(field(pop).readOnly, 'CONTROL: refused').toBe(false);
    field(pop).value = SECOND;
    press(pop, '.submit');
    await passes(0);
    sends[0]?.land();
    await passes(0);
    expect(pop.isConnected).toBe(true);
    sends.find((s) => s.text === SECOND)?.refuse();
    await passes(0);
    expect(pop.isConnected).toBe(true);
    expect(field(pop).value).toBe(SECOND);
  });
});

it('an edit posted after a refusal is not taken for the first words when they land', async () => {
  const el = await mounted();
  const card = write(el, 'title', FIRST);
  press(card, '.submit');
  await passes(8_000);
  sends[1]?.refuse();
  await passes(0);
  field(card).value = SECOND;
  press(card, '.submit');
  await passes(0);
  sends[0]?.land();
  await passes(0);
  expect(card.isConnected, 'the server does not hold the edit').toBe(true);
  sends.find((s) => s.text === SECOND)?.refuse();
  await passes(0);
  expect(card.isConnected).toBe(true);
  expect(field(card).value).toBe(SECOND);
});

it('a refused comment left as it was goes when an earlier send lands', async () => {
  const el = await mounted();
  const card = write(el, 'title', FIRST);
  press(card, '.submit');
  await passes(8_000);
  sends[1]?.refuse();
  await passes(0);
  expect(field(card).readOnly, 'CONTROL: refused').toBe(false);
  sends[0]?.land();
  await passes(0);
  expect(el.shadow.querySelector('.composer')).toBeNull();
  expect(draft()).toBeNull();
});

it('a refused comment can be edited, and an earlier send landing leaves the edit alone', async () => {
  const el = await mounted();
  const card = write(el, 'title', FIRST);
  press(card, '.submit');
  await passes(8_000);
  expect(sends, 'CONTROL: sent again').toHaveLength(2);
  sends[1]?.refuse();
  await passes(0);
  expect(field(card).readOnly).toBe(false);
  field(card).value = SECOND;
  sends[0]?.land();
  await passes(0);
  expect(card.isConnected, 'the server does not hold the edit').toBe(true);
  expect(field(card).value).toBe(SECOND);
  // The first words are stored, so sending them is still the same comment.
  const again = sends.length;
  field(card).value = FIRST;
  press(card, '.submit');
  await passes(0);
  expect(sends[again]).toMatchObject({ text: FIRST, id: sends[0]?.id });
});
