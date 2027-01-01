/**
 * A link to one thread (`?thread=`), opened at its pin in a mock's or app's
 * frame. Part of `mock-bridge.ts`; `mockup-live.ts` takes only the event's name.
 *
 * The widget pins a thread only where the address equals the one it was
 * made on, so `thread` has to leave the address once the widget has read it
 * (it opens a review item's dock with it): at DOMContentLoaded, or just before
 * the comment controls of a mock whose pictures are still arriving. A review
 * item is the dock's to open; any other thread is opened at its pin.
 *
 * The comment list opens the thread on that tap, and it loads on its own,
 * sometimes after the pin is drawn. It stops a tap it hears before the pin
 * does, so a tap that reaches the pin was not heard: the thread's id is left on
 * the window for the list, in another bundle, to tap again (`retapLink`).
 */
export function openLinkedThread(window: Window & typeof globalThis): void {
  const { location, document } = window;
  const here = new URL(location.href);
  const linked = here.searchParams.get('thread');
  if (linked) {
    const tap = (pin: HTMLElement): void => {
      if (pin.dataset.state === 'review') return;
      const b = pin.getBoundingClientRect();
      const at = { clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 };
      const unheard = (): void => {
        (window as unknown as { cwLinkTap?: string }).cwLinkTap = linked;
      };
      pin.addEventListener('click', unheard);
      pin.dispatchEvent(new MouseEvent('click', { bubbles: true, ...at }));
      pin.removeEventListener('click', unheard);
    };
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      const rest = here.search
        .replace(/^\?/, '')
        .split('&')
        .filter((part) => part !== '' && part.split('=')[0] !== 'thread');
      const query = rest.length === 0 ? '' : `?${rest.join('&')}`;
      window.history.replaceState(window.history.state, '', here.pathname + query + location.hash);
      const pinOf = () =>
        document.querySelector<HTMLElement>(`.cfw-pin[data-thread-id="${CSS.escape(linked)}"]`);
      const now = pinOf();
      if (now) {
        tap(now);
        return;
      }
      // Pins are drawn once the doc syncs, and a words anchor once edit.js has loaded.
      const watch = new MutationObserver(() => {
        const pin = pinOf();
        if (!pin) return;
        watch.disconnect();
        tap(pin);
      });
      watch.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => watch.disconnect(), 20_000);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', settle, { once: true });
      window.addEventListener(EARLY_START, settle, { once: true });
    } else settle();
  }
}

/** Said on the window before the controls start on a page still arriving. */
export const EARLY_START = 'cw-early-start';
