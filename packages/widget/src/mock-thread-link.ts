/**
 * A link to one thread (`?thread=`), opened at its pin in a mock's or app's
 * frame. Part of `mock-bridge.ts`, and imported only by it.
 *
 * The widget pins a thread only where the address equals the one it was
 * made on, so `thread` has to leave the address once the widget has read it
 * (it opens a review item's dock with it), at DOMContentLoaded. A review
 * item is the dock's to open; any other thread is opened at its pin.
 */
export function openLinkedThread(window: Window & typeof globalThis): void {
  const { location, document } = window;
  const here = new URL(location.href);
  const linked = here.searchParams.get('thread');
  if (linked) {
    const tap = (pin: HTMLElement): void => {
      const w = document.querySelector('claude-feedback-widget') as any;
      ((window as any).__tr ??= []).push(`tap@${performance.now().toFixed(0)} listHook=${!!w?.listHook} host=${(window as any).cwHostList} state=${pin.dataset.state}`);
      if (pin.dataset.state === 'review') return;
      const b = pin.getBoundingClientRect();
      const at = { clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 };
      pin.dispatchEvent(new MouseEvent('click', { bubbles: true, ...at }));
    };
    const settle = (): void => {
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
    } else settle();
  }
}
