/**
 * The page's right panel, for the page's own code to find. The lead chat
 * builds the panel in its own chunk, after the page has booted, so a page
 * module that wants to put its module in the panel — a doc's comments —
 * asks to be told when one exists rather than looking once.
 *
 * `host` is the element the panel's shadow root hangs from: a page module
 * whose body is the page's own markup, styled by the page's stylesheets,
 * appends that body to it under the module's slot name.
 */
import type { RightPanel } from './right-panel.ts';

export interface PagePanel {
  panel: RightPanel;
  host: HTMLElement;
}

const panels = new WeakMap<Document, PagePanel>();
const waiting = new WeakMap<Document, Array<(p: PagePanel) => void>>();

/** The panel is up: tell everyone who asked, now and later. */
export function publishPagePanel(doc: Document, p: PagePanel): void {
  panels.set(doc, p);
  const fns = waiting.get(doc) ?? [];
  waiting.delete(doc);
  for (const fn of fns) fn(p);
}

/** The panel went away with the chat; later asks wait for the next one. */
export function retractPagePanel(doc: Document, p: PagePanel): void {
  if (panels.get(doc) === p) panels.delete(doc);
}

/** Call `fn` once with the page's panel: now, or when the chat builds it. */
export function whenPagePanel(doc: Document, fn: (p: PagePanel) => void): void {
  const p = panels.get(doc);
  if (p) {
    fn(p);
    return;
  }
  const fns = waiting.get(doc) ?? [];
  fns.push(fn);
  waiting.set(doc, fns);
}
