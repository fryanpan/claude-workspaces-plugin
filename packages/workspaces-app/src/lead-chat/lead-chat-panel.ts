/**
 * The lead chat as the first module of the page's right panel
 * (`right-panel/right-panel.ts`): the panel's strip goes at the top of the
 * chat's frame, the chat's body becomes the "Lead chat" module, and the page
 * is told the panel exists (`right-panel/page-panel.ts`) so a doc can add its
 * comments beside it.
 */
import { publishPagePanel, retractPagePanel } from '../right-panel/page-panel.ts';
import { type RightPanel, createRightPanel } from '../right-panel/right-panel.ts';

const CHAT_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z"/></svg>';

export function chatPanel(o: {
  doc: Document;
  /** The chat's frame, which the placer docks or makes a sheet. */
  pane: HTMLElement;
  /** The resize grip, which goes in the frame before the strip. */
  grip: HTMLElement;
  body: HTMLElement;
  /** The shadow host, which a page module's own markup is slotted into. */
  layer: HTMLElement;
  /** A tab asked for the chat while it is closed. */
  want?: (() => void) | undefined;
  /** Moves the frame; another module opening or closing the panel, or a tab
   *  bringing the chat forward, calls it. */
  place: () => void;
  /** The chat came forward, and its list may have been uncovered. */
  shown: () => void;
}): { panel: RightPanel; publish(): void; retract(): void } {
  const panel = createRightPanel({
    doc: o.doc,
    frame: o.pane,
    want: (id) => {
      if (id !== 'chat' || !o.want) return false;
      o.want();
      return true;
    },
  });
  o.pane.append(o.grip, panel.strip);
  panel.add({ id: 'chat', label: 'Lead chat', icon: CHAT_ICON, body: o.body, rank: 2 });
  const page = { panel, host: o.layer };
  let chatShown = false;
  panel.onChange(() => {
    o.pane.hidden = !panel.open();
    o.place();
    const now = panel.showing('chat');
    if (now && !chatShown) o.shown();
    chatShown = now;
  });
  // The caller publishes once `place` exists: a page module waiting on the
  // panel joins it on publish, and that fires the listener above.
  return {
    panel,
    publish: () => publishPagePanel(o.doc, page),
    retract: () => retractPagePanel(o.doc, page),
  };
}
