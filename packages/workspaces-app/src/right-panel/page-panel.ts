/**
 * The page's right panel, for the page's own code to find. The lead chat
 * builds the panel in its own chunk, after the page has booted, so a page
 * module that wants to put its module in the panel — a doc's comments —
 * asks to be told when one exists rather than looking once.
 *
 * `host` is the element the panel's shadow root hangs from: a page module
 * whose body is the page's own markup, styled by the page's stylesheets,
 * appends that body to it under the module's slot name.
 *
 * The chat can be torn down — the host goes with it — so whoever adopts a
 * panel hands back how to undo that, and is asked again for the next panel.
 */
import type { RightPanel } from './right-panel.ts';

export interface PagePanel {
  panel: RightPanel;
  host: HTMLElement;
}

/** Adopts a panel and returns how to give back what it moved into it. */
type Adopt = (p: PagePanel) => () => void;

const panels = new WeakMap<Document, PagePanel>();
const waiting = new WeakMap<Document, Adopt[]>();
const adopted = new WeakMap<PagePanel, Array<{ fn: Adopt; undo: () => void }>>();

function adoptInto(p: PagePanel, fn: Adopt): void {
  const list = adopted.get(p) ?? [];
  list.push({ fn, undo: fn(p) });
  adopted.set(p, list);
}

/** The panel is up: tell everyone who asked, now and later. */
export function publishPagePanel(doc: Document, p: PagePanel): void {
  panels.set(doc, p);
  const fns = waiting.get(doc) ?? [];
  waiting.delete(doc);
  for (const fn of fns) adoptInto(p, fn);
}

/** The panel is going away with the chat: everyone who adopted it gives
 *  back what they moved in, and waits for the next one. */
export function retractPagePanel(doc: Document, p: PagePanel): void {
  if (panels.get(doc) === p) panels.delete(doc);
  const list = adopted.get(p) ?? [];
  adopted.delete(p);
  for (const { fn, undo } of list) {
    undo();
    whenPagePanel(doc, fn);
  }
}

/** Call `fn` with the page's panel: now, or when the chat builds it, and
 *  again for each panel built after one is retracted. */
export function whenPagePanel(doc: Document, fn: Adopt): void {
  const p = panels.get(doc);
  if (p) {
    adoptInto(p, fn);
    return;
  }
  const fns = waiting.get(doc) ?? [];
  fns.push(fn);
  waiting.set(doc, fns);
}
