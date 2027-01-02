import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enterFeedbackMode } from '../src/widget-picker.ts';
import type { FeedbackWidgetEl } from '../src/widget.ts';

/**
 * ONE COMMENT AT A TIME.
 *
 * 1. The button arms one pick and opens nothing to type into: the field
 *    arrives, focused, on the tap that picks an element.
 * 2. The pick ends the arming. Only the composer is on screen.
 * 3. A post that lands, Cancel, or one Escape ends everything, at every
 *    width, and the page's taps are the page's again.
 * 4. Enter submits. Shift+Enter makes a newline.
 *
 * It replaced a mode that stayed on after each comment, which the owner found
 * confusing. "Nothing is left" is an absence, so each such case also shows
 * that the button still starts the next comment.
 *
 * Widths are set rather than assumed: happy-dom's default is 1024, which is
 * the PHONE face here, so a test that set nothing would exercise one of the
 * two faces twice and neither on purpose.
 */

const TABLET = 1180;
const PHONE = 430;

function setWidth(px: number): void {
  const hd = (window as unknown as { happyDOM?: { setViewport(v: { width: number }): void } })
    .happyDOM;
  if (hd?.setViewport) hd.setViewport({ width: px });
  else Object.defineProperty(window, 'innerWidth', { value: px, configurable: true });
}

interface Mounted {
  el: FeedbackWidgetEl;
  posts: Array<Record<string, unknown>>;
}

async function mount(width: number): Promise<Mounted> {
  setWidth(width);
  const posts: Array<Record<string, unknown>> = [];
  (globalThis as unknown as { fetch: unknown }).fetch = (async (
    _url: string,
    init?: RequestInit,
  ) => {
    if (init?.method === 'POST') posts.push(JSON.parse(String(init.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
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
  const el = mod.FeedbackWidget.init({
    workspaceId: 'w-1',
    docId: `d-mode-${width}`,
    user: 'jordan',
  });
  return { el, posts };
}

const composer = (el: FeedbackWidgetEl): HTMLElement | null =>
  el.shadow.querySelector('.composer') as HTMLElement | null;
const field = (el: FeedbackWidgetEl): HTMLTextAreaElement | null =>
  el.shadow.querySelector('.composer textarea') as HTMLTextAreaElement | null;

/** Tap the page the way the armed picker sees a tap. */
function tapPage(el: FeedbackWidgetEl, id = 'hello'): void {
  const target = document.getElementById(id) as HTMLElement;
  (
    document as unknown as { elementFromPoint: (x: number, y: number) => Element }
  ).elementFromPoint = () => target;
  window.dispatchEvent(
    new (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent('pointerup', {
      clientX: 40,
      clientY: 40,
      bubbles: true,
      cancelable: true,
    }) as PointerEvent,
  );
  void el;
}

/** Nothing of a comment is left: not the cue, not the composer, not the
 *  cursor, not the pressed button, and a tap on the page opens nothing. */
function expectOver(el: FeedbackWidgetEl): void {
  expect(el.feedbackMode).toBe(false);
  expect(el.shadow.querySelector('.composer, .picker-banner, .leader')).toBeNull();
  expect(document.body.classList.contains('cfw-feedback-mode')).toBe(false);
  expect(el.shadow.querySelector('.fab')?.getAttribute('aria-pressed')).toBe('false');
  expect(el.shadow.querySelector('.fab.open')).toBeNull();
  expect(document.getElementById('hello')?.style.outline).toBe('');
  tapPage(el, 'other');
  expect(composer(el), 'the page has its taps back').toBeNull();
}

const escape = (): boolean =>
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

describe('one comment at a time', () => {
  beforeEach(() => {
    // Words a case leaves unsent would wait on their element in the next one.
    sessionStorage.clear();
    document.body.innerHTML =
      '<main><button id="hello">Hello</button><button id="other">Goodbye</button></main>';
  });
  afterEach(() => {
    document.querySelectorAll('claude-feedback-widget').forEach((el) => el.remove());
    document.querySelectorAll('.cfw-overlay, #cfw-light-styles').forEach((el) => el.remove());
  });

  describe('1 and 2. the button arms one pick', () => {
    for (const width of [TABLET, PHONE]) {
      it(`at ${width}px, opens as a cue that the pick replaces with a focused field`, async () => {
        const { el } = await mount(width);
        expect(composer(el), 'nothing is composing before the button is pressed').toBeNull();
        enterFeedbackMode(el);
        expect(composer(el), 'no box opens before anything is picked').toBeNull();
        expect(el.shadow.querySelector('.picker-banner')).toBeTruthy();
        expect(document.body.classList.contains('cfw-feedback-mode')).toBe(true);
        tapPage(el);
        expect(el.shadow.activeElement, 'the tap should open the field').toBe(field(el));
        expect(field(el)).toBeTruthy();
        // The pick is over: the composer is the only thing left of it.
        expect(el.feedbackMode).toBe(false);
        expect(el.shadow.querySelector('.picker-banner')).toBeNull();
        expect(document.body.classList.contains('cfw-feedback-mode')).toBe(false);
        expect(el.shadow.querySelector('.fab')?.getAttribute('aria-pressed')).toBe('false');
      });
    }

    it("a second tap on the page is the page's own and leaves the composer alone", async () => {
      const { el } = await mount(TABLET);
      enterFeedbackMode(el);
      tapPage(el);
      tapPage(el, 'other');
      expect(el.shadow.querySelectorAll('.composer')).toHaveLength(1);
      expect(el.shadow.querySelector('.composer-snippet')?.textContent).toContain('Hello');
    });

    it('arming again while writing moves the words to the next element picked', async () => {
      const { el } = await mount(TABLET);
      enterFeedbackMode(el);
      tapPage(el);
      (field(el) as HTMLTextAreaElement).value = 'this is the bit I mean';
      enterFeedbackMode(el);
      tapPage(el, 'other');
      expect(el.shadow.querySelectorAll('.composer')).toHaveLength(1);
      expect(field(el)?.value).toBe('this is the bit I mean');
      expect(el.shadow.querySelector('.composer-snippet')?.textContent).toContain('Goodbye');
    });
  });

  describe('3. a comment that ends leaves nothing behind', () => {
    it('the composer offers Cancel and Post, and nothing else', async () => {
      const { el } = await mount(TABLET);
      enterFeedbackMode(el);
      tapPage(el);
      const actions = Array.from(
        composer(el)?.querySelectorAll('.composer-actions button') ?? [],
      ).map((b) => (b.textContent ?? '').trim());
      expect(actions).toEqual(['Cancel', 'Post']);
    });

    for (const width of [TABLET, PHONE]) {
      it(`at ${width}px, a post that lands`, async () => {
        const { el, posts } = await mount(width);
        enterFeedbackMode(el);
        tapPage(el);
        (field(el) as HTMLTextAreaElement).value = 'the price is bigger than the lemon';
        (composer(el)?.querySelector('.submit') as HTMLButtonElement).click();
        await settle();
        expect(posts.map((p) => p.text)).toEqual(['the price is bigger than the lemon']);
        expectOver(el);
        // And the button starts the next comment, empty.
        enterFeedbackMode(el);
        tapPage(el, 'other');
        expect(field(el)?.value).toBe('');
      });

      it(`at ${width}px, Cancel, which throws the words away`, async () => {
        const { el, posts } = await mount(width);
        enterFeedbackMode(el);
        tapPage(el);
        (field(el) as HTMLTextAreaElement).value = 'the sign is hard to read from the sidewalk';
        (composer(el)?.querySelector('.cancel') as HTMLButtonElement).click();
        expectOver(el);
        enterFeedbackMode(el);
        tapPage(el);
        expect(field(el)?.value).toBe('');
        expect(posts).toEqual([]);
      });

      it(`at ${width}px, one Escape, which keeps the words for that element`, async () => {
        const { el } = await mount(width);
        enterFeedbackMode(el);
        tapPage(el);
        (field(el) as HTMLTextAreaElement).value = 'the sign is hard to read';
        escape();
        expectOver(el);
        enterFeedbackMode(el);
        tapPage(el);
        expect(field(el)?.value).toBe('the sign is hard to read');
      });
    }

    it("before anything is picked: the cue's Cancel, Escape, and the button itself", async () => {
      const { el } = await mount(TABLET);
      enterFeedbackMode(el);
      const cancel = el.shadow.querySelector('.picker-cancel') as HTMLButtonElement;
      expect(cancel.textContent).toBe('Cancel');
      cancel.click();
      expectOver(el);
      enterFeedbackMode(el);
      escape();
      expectOver(el);
      const fab = el.shadow.querySelector('.fab') as HTMLButtonElement;
      fab.click();
      expect(el.feedbackMode).toBe(true);
      fab.click();
      expectOver(el);
    });

    it('while a send is out the page is free, and a failure brings the words back', async () => {
      const { el } = await mount(TABLET);
      let answer = (_r: Response): void => {};
      (globalThis as unknown as { fetch: unknown }).fetch = (() =>
        new Promise<Response>((r) => {
          answer = r;
        })) as unknown as typeof fetch;
      enterFeedbackMode(el);
      tapPage(el);
      (field(el) as HTMLTextAreaElement).value = 'the price is bigger than the lemon';
      (composer(el)?.querySelector('.submit') as HTMLButtonElement).click();
      await settle();
      expect(field(el)?.readOnly).toBe(true);
      escape();
      expectOver(el);
      answer(new Response('{}', { status: 500 }));
      await settle();
      expect(el.shadow.querySelectorAll('.composer')).toHaveLength(1);
      expect(field(el)?.value).toBe('the price is bigger than the lemon');
      expect(composer(el)?.textContent).toContain('Not sent');
    });

    it('CONTROL: a REFUSED post keeps the composer and the words', async () => {
      // "Everything ended" is only meaningful if the widget can tell a
      // refusal from an acceptance.
      const { el } = await mount(TABLET);
      (globalThis as unknown as { fetch: unknown }).fetch = (async () =>
        new Response('{}', { status: 500 })) as unknown as typeof fetch;
      enterFeedbackMode(el);
      tapPage(el);
      const ta = field(el) as HTMLTextAreaElement;
      ta.value = 'the price is bigger than the lemon';
      (composer(el)?.querySelector('.submit') as HTMLButtonElement).click();
      await settle();
      expect(field(el)?.value).toBe('the price is bigger than the lemon');
      expect(composer(el)?.textContent).toContain('Not sent');
      expect(composer(el)?.querySelector('.submit')?.textContent).toBe('Post');
    });
  });

  describe('4. Enter submits, Shift+Enter makes a newline', () => {
    const enter = (ta: HTMLTextAreaElement, shift: boolean): boolean =>
      ta.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          shiftKey: shift,
          bubbles: true,
          cancelable: true,
        }),
      );

    it('Enter posts what is typed', async () => {
      const { el, posts } = await mount(TABLET);
      enterFeedbackMode(el);
      tapPage(el);
      const ta = field(el) as HTMLTextAreaElement;
      ta.value = 'move the jug off the sign';
      const notCancelled = enter(ta, false);
      await settle();
      expect(posts.map((p) => p.text)).toEqual(['move the jug off the sign']);
      // The browser's own newline is suppressed, or the posted line would
      // arrive with a stray one appended.
      expect(notCancelled, 'Enter should be consumed by the composer').toBe(false);
    });

    it('CONTROL: Shift+Enter posts NOTHING and leaves the draft intact', async () => {
      const { el, posts } = await mount(TABLET);
      enterFeedbackMode(el);
      tapPage(el);
      const ta = field(el) as HTMLTextAreaElement;
      ta.value = 'move the jug off the sign';
      const notCancelled = enter(ta, true);
      await settle();
      expect(posts, 'Shift+Enter must not post').toEqual([]);
      expect(field(el)?.value).toBe('move the jug off the sign');
      // Not consumed: the textarea's own newline is what Shift+Enter is for.
      expect(notCancelled).toBe(true);
    });

    it('a held Enter posts ONCE, not once per repeat', async () => {
      // Disabling the Post button stops a second click and nothing else — the
      // textarea's own handler is still live, and a held key auto-repeats. On
      // a slow connection that is the same comment several times over.
      const { el, posts } = await mount(TABLET);
      let release = (): void => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      (globalThis as unknown as { fetch: unknown }).fetch = (async (
        _url: string,
        init?: RequestInit,
      ) => {
        if (init?.method === 'POST') posts.push(JSON.parse(String(init.body ?? '{}')));
        await gate;
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      enterFeedbackMode(el);
      tapPage(el);
      const ta = field(el) as HTMLTextAreaElement;
      ta.value = 'one cup, one comment';
      enter(ta, false);
      enter(ta, false);
      enter(ta, false);
      await settle();
      expect(posts).toHaveLength(1);
      release();
      await settle();
    });

    it('CONTROL: after a REFUSAL the same composer will try again', async () => {
      // The guard has to RELEASE, and the only path where that is observable
      // is a refusal: an accepted post replaces the composer, so a guard that
      // never released would still look fine on the next comment. Without
      // this, "posted once" would pass on a composer that goes dead the
      // moment a post fails — with the words still in it and Post inert.
      const { el, posts } = await mount(TABLET);
      let refuse = true;
      (globalThis as unknown as { fetch: unknown }).fetch = (async (
        _url: string,
        init?: RequestInit,
      ) => {
        if (init?.method === 'POST') posts.push(JSON.parse(String(init.body ?? '{}')));
        return refuse
          ? new Response('{}', { status: 500 })
          : new Response(JSON.stringify({ ok: true }), {
              headers: { 'content-type': 'application/json' },
            });
      }) as unknown as typeof fetch;
      enterFeedbackMode(el);
      tapPage(el);
      const ta = field(el) as HTMLTextAreaElement;
      ta.value = 'one cup, one comment';
      enter(ta, false);
      await settle();
      expect(posts).toHaveLength(1);
      refuse = false;
      enter(field(el) as HTMLTextAreaElement, false);
      await settle();
      expect(posts).toHaveLength(2);
      // The retry was accepted, so the refused draft is gone — not still holding the words it could not send.
      expect(composer(el), 'an accepted post closes the box it was typed in').toBeNull();
      enterFeedbackMode(el);
      tapPage(el, 'other');
      expect(field(el)?.value).toBe('');
    });

    it('CONTROL: an IME Enter picks a candidate and posts nothing', async () => {
      const { el, posts } = await mount(TABLET);
      enterFeedbackMode(el);
      tapPage(el);
      const ta = field(el) as HTMLTextAreaElement;
      ta.value = 'nihongo';
      ta.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
          isComposing: true,
        } as KeyboardEventInit),
      );
      await settle();
      expect(posts).toEqual([]);
    });
  });
});
