import { contextMatches } from '@claude-workspaces/core/anchor/context';
import { resolve as resolveElement } from '@claude-workspaces/core/anchor/element';
import { HELD_LABEL, type HeldThread, withHeld } from '@claude-workspaces/core/held-merge';
import type { Comment, Thread } from '@claude-workspaces/core/types';
import { IGNORE_ATTR } from './widget-picker.ts';
import type { ThreadRow } from './widget-threads.ts';
import type { FeedbackWidgetEl } from './widget.ts';

/**
 * A commenter's held comments on a mock or a dev server, and the release.
 *
 * A board member whose level is `comment` has their comments held
 * (`@claude-workspaces/core` `held-threads.ts`): written to the doc's
 * `heldThreads` root, which every person's page syncs and no agent reads,
 * until an editor releases them (`POST …/held/release`). Without this the
 * commenter's own comment vanished from the page the moment they posted it.
 *
 * It rides in `mic.js` and `mockup-live.js`, beside the comment view, and
 * none of it in the budgeted bundle, which sits within bytes of its ceiling.
 * It reaches the render through the hook the comment view already uses
 * (`listHook`): each render's rows gain the held comments — a held reply in
 * its posted thread, a held new thread as a row of its own with a pin where
 * it was made — and the popover's rows for a held comment gain the label.
 *
 * The held root is read as plain JSON (`toJSON`), never through yjs: a second
 * copy of yjs in this chunk would sit on every host page.
 *
 * Calm: one steady label per held comment, no badge, nothing that moves. The
 * release button, at the top of the comment view, is sized for its widest
 * count, so it keeps its size as comments come and go. It is offered only to
 * a reader whose doc socket said `owner` or `edit` (`readLevel`): the server
 * sends that level once, as the socket opens.
 *
 * A thread made only of held comments is one no route knows yet, so its
 * popover keeps the words and the label and drops the reply box and Resolve.
 */

/** The doc's `heldThreads` root as plain data. The same shape `readThread`
 *  reads, held one level deeper in JSON. */
interface RawHeld {
  anchor?: Thread['anchor'];
  status?: Thread['status'];
  createdBy?: Thread['createdBy'];
  createdAt?: number;
  replyTo?: boolean;
  comments?: Comment[];
}

/** The minimum this module needs of the doc: no yjs type at runtime. */
interface HeldDoc {
  getMap(name: string): {
    toJSON(): unknown;
    observeDeep(cb: () => void): void;
  };
}

/** The held threads on `doc`, read as JSON. */
export function heldThreadsOf(doc: HeldDoc): HeldThread[] {
  const raw = doc.getMap('heldThreads').toJSON() as Record<string, RawHeld>;
  const out: HeldThread[] = [];
  for (const [id, h] of Object.entries(raw)) {
    const comments = (h.comments ?? []).filter((c) => c?.id && c.author && c.text != null);
    if (!h.anchor || !h.createdBy || comments.length === 0) continue;
    out.push({
      id,
      anchor: h.anchor,
      status: h.status ?? 'open',
      createdBy: h.createdBy,
      commentCount: comments.length,
      lastActivity: comments[comments.length - 1]?.ts ?? h.createdAt ?? 0,
      comments,
      replyTo: h.replyTo === true,
    });
  }
  return out;
}

const HELD_CSS = [
  '.cw-held{font-size:11px;color:#6e7781;font-weight:400}',
  '.cw-held-bar{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #eaeef2;background:#fafbfc;flex:0 0 auto;flex-wrap:wrap}',
  '.cw-held-bar[hidden]{display:none}',
  // Sized for "Release 99 comments to agents": the button keeps its size.
  '.cw-held-bar button{min-width:29ch;min-height:36px;padding:0 12px;border-radius:6px;border:1px solid #d1d5da;background:#fff;color:#1b1f23;font:inherit;font-size:12px;cursor:pointer;font-variant-numeric:tabular-nums}',
  '.cw-held-bar button:disabled{opacity:.55;cursor:default}',
  '.cw-held-bar .cw-held{flex:1 1 100%}',
].join('');

/** The release button's words for `n` held comments. */
export function releaseText(n: number): string {
  return `Release ${n} ${n === 1 ? 'comment' : 'comments'} to agents`;
}

/** The level a doc socket's access frame names (`MSG_ACCESS` = 4, then the
 *  JSON as a length-prefixed string; `yjs-protocol.ts`), or null for any
 *  other frame. Read by hand: lib0's decoder is not worth its bytes here. */
export function accessRole(frame: Uint8Array): string | null {
  if (frame[0] !== 4) return null;
  let len = 0;
  let shift = 0;
  let i = 1;
  for (; i < frame.length; i++) {
    const b = frame[i] as number;
    len += (b & 0x7f) * 2 ** shift;
    shift += 7;
    if (b < 0x80) break;
  }
  try {
    const body = JSON.parse(new TextDecoder().decode(frame.subarray(i + 1, i + 1 + len)));
    return typeof body?.role === 'string' ? body.role : null;
  } catch {
    return null;
  }
}

/** How many held comments `rows` carry. */
const heldCount = (rows: ThreadRow[]): number =>
  rows.reduce((n, r) => n + r.thread.comments.filter((c) => c.held).length, 0);

/**
 * `rows` with the held threads folded in: a held reply into its posted
 * thread's row, a held new thread as a row of its own, pinned on this page
 * when it was made here and its element is found.
 */
function withHeldRows(el: FeedbackWidgetEl, rows: ThreadRow[], held: HeldThread[]): ThreadRow[] {
  const merged = withHeld(
    rows.map((r) => r.thread),
    held,
  );
  // A held reply whose thread is not listed here stands as a row of its own,
  // but under the posted thread's id: a pin would be a second pin for it.
  const replies = new Set(held.filter((h) => h.replyTo).map((h) => h.id));
  const byId = new Map(merged.map((t) => [t.id, t]));
  const out = rows.map((r) => ({ ...r, thread: byId.get(r.thread.id) ?? r.thread }));
  const listed = new Set(rows.map((r) => r.thread.id));
  let pinned = false;
  for (const t of merged) {
    if (listed.has(t.id)) continue;
    const a = t.anchor;
    if (a.kind !== 'element') {
      out.push({ thread: t, status: a.kind === 'orphan' ? 'orphan' : 'open', el: null });
      continue;
    }
    const here = contextMatches(a.context, el.currentContext);
    const res = here ? resolveElement(a, { root: document }) : null;
    if (!res?.ok) {
      out.push({ thread: t, status: here ? 'orphan' : 'open', el: null });
      continue;
    }
    out.push({ thread: t, status: 'open', el: res.element });
    if (!el.pinLayer || replies.has(t.id)) continue;
    // The pin the render draws for a posted thread, for a held one: the
    // comment view takes its tap, as it does every pin's.
    const pin = document.createElement('div');
    pin.setAttribute(IGNORE_ATTR, '');
    pin.className = 'cfw-pin';
    pin.dataset.threadId = t.id;
    pin.dataset.state = 'open';
    pin.title = t.comments[0]?.text ?? '';
    el.pinLayer.appendChild(pin);
    el.threadPositions.set(t.id, { el: res.element, status: 'open', at: a.at });
    pinned = true;
  }
  if (pinned) el.kickPositions();
  return out;
}

const mounted = new WeakSet<FeedbackWidgetEl>();

/**
 * Put held comments and their release on this widget. Call after
 * `mountPageList`, whose `listHook` this wraps.
 */
export function mountHeld(el: FeedbackWidgetEl): void {
  const shadow = el.shadow;
  if (!shadow || mounted.has(el)) return;
  mounted.add(el);
  const style = document.createElement('style');
  style.textContent = HELD_CSS;
  shadow.append(style);

  const bar = document.createElement('div');
  bar.className = 'cw-held-bar';
  bar.hidden = true;
  const button = document.createElement('button');
  button.type = 'button';
  const note = document.createElement('span');
  note.className = 'cw-held';
  bar.append(button, note);
  const panel = shadow.querySelector('.panel');
  const after = panel?.querySelector('.cw-pages') ?? panel?.querySelector('.panel-header');
  after?.after(bar);

  let threads = new Map<string, Thread>();
  /** Label each held comment's row in the open popover. Idempotent: the
   *  observer that calls it hears its own writes. */
  const label = (): void => {
    const t = el.activeThread ? threads.get(el.activeThread) : undefined;
    if (!t) return;
    const heldOnly = t.comments.length > 0 && t.comments.every((c) => c.held);
    for (const pop of shadow.querySelectorAll('.thread-popover')) {
      // Reply, Resolve and Reopen would name a thread no route knows.
      const actions = pop.querySelector<HTMLElement>('.actions');
      if (actions && heldOnly && !actions.hidden) actions.hidden = true;
      const rows = pop.querySelectorAll('.comments > .comment');
      rows.forEach((row, i) => {
        if (!t.comments[i]?.held || row.querySelector('.cw-held')) return;
        // It has reached no agent yet: the label says so, not a tick.
        row.querySelector('.cw-receipt')?.remove();
        const tag = document.createElement('span');
        tag.className = 'cw-held';
        tag.textContent = ` · ${HELD_LABEL}`;
        row.querySelector('.author')?.append(tag);
      });
    }
  };
  new MutationObserver(label).observe(shadow, { childList: true, subtree: true });

  button.addEventListener('click', async () => {
    button.disabled = true;
    note.textContent = '';
    const base = el.opts.serverUrl.replace(/^ws/, 'http');
    const ws = encodeURIComponent(el.opts.workspaceId ?? '');
    const doc = encodeURIComponent(el.opts.docId ?? '');
    let ok = false;
    let status = 0;
    try {
      const res = await fetch(`${base}/workspaces/${ws}/docs/${doc}/held/release`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(el.authToken ? { authorization: `Bearer ${el.authToken}` } : {}),
        },
        body: JSON.stringify({ author: el.user }),
      });
      ok = res.ok;
      status = res.status;
    } catch {}
    // A release repaints from the socket: the comments move into the
    // threads and the bar goes with them. Only a refusal needs words.
    button.disabled = false;
    if (!ok) {
      note.textContent =
        status === 403 ? 'Only an editor can release these.' : 'Releasing failed — try again.';
    }
  });

  /** This reader's level, once the doc socket has said it. */
  let role: string | null = null;
  let asked = false;
  const heard = new WeakSet<EventTarget>();
  const listen = (ws: EventTarget | undefined): void => {
    if (!ws || heard.has(ws)) return;
    heard.add(ws);
    ws.addEventListener('message', (ev) => {
      const data = (ev as MessageEvent).data;
      if (!(data instanceof ArrayBuffer)) return;
      const said = accessRole(new Uint8Array(data));
      if (said === null) return;
      role = said;
      el.scheduleRender();
    });
  };
  let client: FeedbackWidgetEl['client'] = null;
  /** Follow the doc socket's level frames. The server sends one as each
   *  socket opens, so a chunk that loaded after the socket opened has missed
   *  it: then, and only while comments wait, it reopens the socket once to
   *  hear it. */
  const followLevel = (held: number): void => {
    const c = el.client;
    if (!c) return;
    if (c !== client) {
      client = c;
      listen(c.ws);
      c.onStatus((st) => {
        if (st === 'open') listen(c.ws);
      });
    }
    if (role === null && held > 0 && !asked && c.status === 'open') {
      asked = true;
      c.reconnect();
    }
  };
  const mayRelease = (): boolean => role === 'owner' || role === 'edit';

  let watched: HeldDoc | null = null;
  const inner = el.listHook;
  el.listHook = (rows, open) => {
    const doc = el.client?.ydoc as HeldDoc | undefined;
    if (doc && doc !== watched) {
      watched = doc;
      doc.getMap('heldThreads').observeDeep(() => el.scheduleRender());
    }
    const held = doc ? heldThreadsOf(doc) : [];
    const all = held.length > 0 ? withHeldRows(el, rows, held) : rows;
    threads = new Map(all.map((r) => [r.thread.id, r.thread]));
    const n = heldCount(all);
    followLevel(n);
    bar.hidden = n === 0 || !mayRelease();
    if (n > 0) button.textContent = releaseText(n);
    else note.textContent = '';
    inner?.(all, open);
    label();
  };
  // The first render may have run before this chunk loaded.
  el.scheduleRender();
}
