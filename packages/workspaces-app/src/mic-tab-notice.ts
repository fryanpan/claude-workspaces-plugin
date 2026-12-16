/**
 * The notice that another tab of this browser has the microphone on too.
 *
 * Core's `mic-tabs.ts` keeps the facts; this draws them. A tab that turns the
 * mic on while another already has it gets the warning, naming that tab's
 * meeting or page. The tab that had it first gets a smaller note. Neither
 * blocks anything: the owner asked to be warned (2026-12-16).
 *
 * Fixed beside the agent button (styles.css "MIC IN ANOTHER TAB"), so showing
 * it moves nothing on the page, and steady: no motion, no badge. Close hides it until the set of tabs
 * changes. Mounted once per page by the lead chat, whose meeting and voice are
 * the page's microphones.
 */
import {
  type MicTabHolder,
  type MicTabs,
  type MicTabsState,
  micTabs,
} from '@claude-workspaces/core';

export const MIC_ALREADY_ON = 'The mic is already on in another tab:';
export const MIC_ALSO_ON = 'Another tab also turned the mic on:';

export interface MicTabNotice {
  element: HTMLElement;
  destroy(): void;
}

/** One notice per page, however many callers mount it; the last
 *  `destroy` removes it. */
const mounted = new WeakMap<Document, { notice: MicTabNotice; users: number }>();

function names(holders: MicTabHolder[]): string {
  return [...new Set(holders.map((h) => h.label))].join(', ');
}

/** The sentence for a state, or null when there is nothing to say. */
export function micTabText(s: MicTabsState): { kind: 'warn' | 'note'; text: string } | null {
  if (!s.holding) return null;
  if (s.before.length > 0) return { kind: 'warn', text: `${MIC_ALREADY_ON} ${names(s.before)}` };
  if (s.after.length > 0) return { kind: 'note', text: `${MIC_ALSO_ON} ${names(s.after)}` };
  return null;
}

export function mountMicTabNotice(
  opts: { document?: Document; tabs?: MicTabs } = {},
): MicTabNotice {
  const doc = opts.document ?? document;
  const existing = mounted.get(doc);
  if (existing) {
    existing.users += 1;
    return handle(doc, existing);
  }
  const tabs = opts.tabs ?? micTabs();
  const el = doc.createElement('div');
  el.className = 'mic-tabs';
  el.setAttribute('role', 'status');
  el.hidden = true;
  const text = doc.createElement('span');
  text.className = 'mic-tabs__text';
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'mic-tabs__dismiss';
  close.setAttribute('aria-label', 'Dismiss');
  close.textContent = '✕';
  el.append(text, close);
  doc.body.append(el);

  let shown = '';
  let dismissed = '';
  const render = (s: MicTabsState): void => {
    const said = micTabText(s);
    // Keyed on WHICH tabs, not the words: a renamed tab is not news, a new one is.
    const ids = [...s.before, ...s.after].map((h) => h.id).sort();
    shown = said ? `${said.kind}:${ids.join(',')}` : '';
    if (shown !== dismissed) dismissed = '';
    el.hidden = !said || dismissed !== '';
    if (!said) return;
    el.dataset.kind = said.kind;
    text.textContent = said.text;
  };
  close.addEventListener('click', () => {
    dismissed = shown;
    el.hidden = true;
  });
  const off = tabs.subscribe(render);
  render(tabs.state());

  const entry = {
    notice: {
      element: el,
      destroy() {
        off();
        el.remove();
        mounted.delete(doc);
      },
    },
    users: 1,
  };
  mounted.set(doc, entry);
  return handle(doc, entry);
}

function handle(doc: Document, entry: { notice: MicTabNotice; users: number }): MicTabNotice {
  let done = false;
  return {
    element: entry.notice.element,
    destroy() {
      if (done) return;
      done = true;
      entry.users -= 1;
      if (entry.users === 0 && mounted.get(doc) === entry) entry.notice.destroy();
    },
  };
}
