/**
 * Opens the lead chat for a browser driver that has already used it on the
 * page before. The tab remembers the chat across pages: an open panel comes
 * back open, and voice comes back as the bar, even when the link was tapped
 * while voice was still starting. With the bar out, a tap on the agent button
 * puts the bar away and opens nothing, so a driver that always taps the button
 * waits for a chat that never opens.
 */
import type { Cdp } from '../../../scripts/headless-chrome.ts';

type Opener = { open: true } | { x: number; y: number };

/** What opens the chat from here: nothing while it is open, the bar when it is
 *  out, else the agent button. Null until the button is drawn, by when the
 *  page has brought back what the tab remembered. */
const OPENER = `(() => {
  const at = (el) => {
    const r = el?.getBoundingClientRect();
    return r && r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  };
  const button = at(document.querySelector('[data-lead-chat="button"]')?.shadowRoot?.querySelector('button'));
  if (!button) return null;
  const layer = document.querySelector('[data-lead-chat="layer"]')?.shadowRoot;
  if (layer?.querySelector('.lc-pane:not([hidden])')) return { open: true };
  return at(layer?.querySelector('.lc-bar:not([hidden])')) ?? button;
})()`;

/** Open the chat on the page as loaded, tapping only what opens it. */
export async function openLeadChat(
  cdp: Cdp,
  until: (what: string, read: () => Promise<Opener | null>) => Promise<Opener>,
  tap: (x: number, y: number) => Promise<void>,
): Promise<void> {
  const at = await until(
    'the agent button',
    async () => (await cdp.evaluate(OPENER)) as Opener | null,
  );
  if (!('open' in at)) await tap(at.x, at.y);
}
