import { contextMatches } from '@claude-workspaces/core/anchor/context';
import type { AnchorContext, Thread } from '@claude-workspaces/core/types';
import { contextOf } from './comment-view-model.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * Going to the page state a thread was made in.
 *
 * A site that keeps its controls in the address (`?o=ss`, `?all=1`) has a
 * state per address, and a thread made in one is only where it was put once
 * the page is back in it. So the widget loads that address with `cw-goto=<id>`
 * on the end, and the page list (`widget-page-list.ts`) takes it off again and
 * shows the thread once the page has it.
 *
 * A load rather than `pushState`: a page that renders on the server, or a
 * router that ignores a `popstate` it did not push, would move the address
 * and leave the page as it was. The id rides in the address rather than in
 * session storage because an app on the board runs in a sandboxed frame whose
 * storage is a stand-in that a load throws away (`mock-bridge.ts`).
 *
 * Added and removed as text, never through `URLSearchParams`: that would
 * re-encode the rest of the query (`%20` as `+`), and the address would no
 * longer be the one the thread was made at.
 */
export function goTo(url: string, threadId: string): void {
  // The address is a commenter's, stored on the thread: only a path on this
  // page's own origin is loaded. `javascript:` would run in the host page,
  // and `//` or `/\` would leave it.
  if (!/^\/(?![/\\])/.test(url)) return;
  const [path = '', hash] = url.split(/#(.*)/s);
  const sep = path.includes('?') ? '&' : '?';
  location.assign(
    `${path}${sep}cw-goto=${encodeURIComponent(threadId)}${hash === undefined ? '' : `#${hash}`}`,
  );
}

/** The thread `goTo` asked for in `url`, and `url` without it; or null. */
export function takeGoTo(url: string): { id: string; rest: string } | null {
  const m = /[?&]cw-goto=([^&#]*)/.exec(url);
  if (!m) return null;
  const rest = url.replace(m[0], '').replace(/^([^?#]*)&/, '$1?');
  try {
    return { id: decodeURIComponent(m[1] ?? ''), rest };
  } catch {
    return { id: '', rest };
  }
}

/**
 * A thread made in another state of this page, opened in the comment view
 * (`widget-page-list.ts`): one plain action that loads that state. Asked for,
 * never done by the tap that opened it, because the load throws away the
 * state the reader is in. When this state does not draw its element, a note
 * says which state it was made in.
 */
export function offerItsState(
  el: FeedbackWidgetEl,
  pop: HTMLElement,
  t: Thread,
  cur: AnchorContext,
): void {
  const url = contextOf(t)?.url;
  if (!url || contextMatches(contextOf(t), cur)) return;
  // A resolved thread is not pinned while resolved ones are hidden, so its
  // missing spot says nothing about this state.
  if (t.status !== 'resolved' && !el.threadPositions.get(t.id)?.el?.isConnected) {
    const note = document.createElement('div');
    note.className = 'cw-made-at';
    note.textContent = `Made at ${madeAt(url)}`;
    pop.querySelector('.actions')?.before(note);
  }
  const b = document.createElement('button');
  b.className = 'goto';
  b.textContent = 'Show where this was made';
  b.addEventListener('click', () => goTo(url, t.id));
  pop.querySelector('.actions')?.append(b);
}

/** The part of a thread's address that names its state, less the board's
 *  own flags, decoded to read: the path is this page's. */
export function madeAt(url: string): string {
  const [path = '', rest = ''] = url.split(/([?#].*)/s);
  const [query = '', hash] = rest.split(/#(.*)/s);
  const kept = query
    .replace(/^\?/, '')
    .split('&')
    .filter((part) => part !== '' && !/^cw-(?:frame|goto)=/.test(part));
  const state = `${kept.length ? `?${kept.join('&')}` : ''}${hash === undefined ? '' : `#${hash}`}`;
  try {
    return decodeURIComponent(state) || path;
  } catch {
    return state || path;
  }
}

/** Tap the pin a link to a thread tapped before the list was there to hear it
 *  (`mock-thread-link.ts`), once. */
export function retapLink(el: FeedbackWidgetEl): void {
  const w = window as unknown as { cwLinkTap?: string };
  const id = w.cwLinkTap;
  if (!id) return;
  w.cwLinkTap = undefined;
  el.pinLayer?.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(id)}"]`)?.click();
}
