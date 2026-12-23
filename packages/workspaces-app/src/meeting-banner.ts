/**
 * <meeting-banner> — the calendar meeting offer, in flow at the top of a page.
 *
 * Two hosts, one element: the workspace board (first thing in the content
 * column, above the New task row) and the landing page (above the workspace
 * list). Shadow DOM like the widget's, not the board's light-DOM classes,
 * because the landing page carries its own tiny inline stylesheet and must
 * not load the whole app CSS for one banner; the shadow styles read the
 * host page's tokens through custom properties with literal fallbacks.
 *
 * Two states (approved mockup, round 4):
 *  - OFFER: 📅 title, "Starts in N min · start–end", [Join + send bot]
 *    primary and [Not this one] quiet. Dismissal is per-occurrence and
 *    local to this browser.
 *  - JOINED: 📝 green tint, "Bot in call · transcribing to a new discussion
 *    doc", one quiet [Pull bot out]. Deliberately NO "open notes" button —
 *    the join click itself opened both the meeting (new tab) and the doc.
 *
 * Two ways to stay current. On the board, data is polled: a 60s poll while
 * the tab is visible. With the `pushed` attribute (the workspaces list),
 * the page calls `refresh` when the server says a meeting was joined or
 * left or the calendar synced (`landing-live.ts`), and the element never
 * polls; what moves with the clock alone, the countdown and the offer's
 * window, it redraws from the events it holds, on a timer aimed at the next
 * minute or the next window edge. Both re-read when the tab is shown. A 503
 * (not configured) or 404 (not connected) answer stops every read — the
 * feature is off, and the element stays empty.
 *
 * The join POST answers `{meetingUrl, docUrl}` and the click opens BOTH: the
 * meeting in a new tab — pre-opened synchronously so the popup blocker sees
 * a user gesture, then pointed once the response lands — and the discussion
 * doc in this one.
 */

import { calendarReadSettled, readCalendarEvents } from './calendar-events-source.ts';
import { api } from './doc-path.ts';
import {
  type BannerPick,
  type CalendarBannerEvent,
  bannerTimeLine,
  bannerWindow,
  pickBanner,
  readDismissed,
  writeDismissal,
} from './meeting-banner-model.ts';

/** Calendar events change at vendor pace; a minute keeps the countdown and
 *  the joined flag honest without hammering the vendor-backed route. */
export const POLL_MS = 60_000;

const STYLES = `
:host { display: block; }
.banner {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin: 10px 0;
  padding: 10px 14px;
  border: 1px solid var(--border, #e4e7eb);
  border-radius: 10px;
  background: var(--cw-banner-bg, #f8f9fb);
  font: 14px/1.45 system-ui, -apple-system, sans-serif;
  color: var(--fg, #1b1f23);
}
.banner.joined {
  background: var(--cw-banner-joined-bg, #e8f5ed);
  border-color: var(--cw-banner-joined-line, #b7e0c4);
}
.glyph { flex-shrink: 0; font-size: 16px; }
.text { flex: 1; min-width: 180px; }
.title {
  display: block;
  font-weight: 650;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
a.title { color: inherit; text-decoration: underline; text-underline-offset: 3px; }
.caption { color: var(--fg-muted, #57606a); font-size: 12.5px; margin-top: 1px; }
.actions { display: flex; gap: 8px; flex-shrink: 0; }
button {
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  min-height: 36px;
  padding: 6px 14px;
  border-radius: 8px;
  border: 1px solid var(--border, #d6dade);
  background: var(--bg, #fff);
  color: inherit;
  cursor: pointer;
}
button.primary {
  background: var(--accent, #2e7dd7);
  border-color: var(--accent, #2e7dd7);
  color: var(--cw-on-fill, #fff);
}
button:disabled { opacity: 0.6; cursor: default; }
.error { flex-basis: 100%; color: var(--cw-banner-error, #b3261e); font-size: 12.5px; }
/* A phone: the actions become their own full-width row with thumb-sized
   targets (design-mobile.md's 44px floor for primary actions). */
@media (max-width: 640px) {
  .actions { flex-basis: 100%; }
  .actions button { flex: 1; min-height: 44px; }
}
`;

export class MeetingBannerEl extends HTMLElement {
  /** Test seams — a test replaces these before the element connects. */
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = (url, init) =>
    fetch(url, init);
  openWindow: (url?: string) => { location: string | Location; close(): void } | null = (url) =>
    window.open(url ?? '', '_blank');
  navigate: (url: string) => void = (url) => location.assign(url);
  storage: { getItem(k: string): string | null; setItem(k: string, v: string): void } =
    localStorage;
  now: () => number = () => Date.now();

  private shadow!: ShadowRoot;
  private events: CalendarBannerEvent[] = [];
  private stopped = false;
  private busy = false;
  private error: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private clockTimer: ReturnType<typeof setTimeout> | null = null;
  private onVisibility = (): void => {
    if (document.visibilityState === 'visible') void this.refresh();
  };

  connectedCallback(): void {
    this.shadow = this.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLES;
    this.shadow.append(style);
    document.addEventListener('visibilitychange', this.onVisibility);
    void this.refresh();
    if (this.hasAttribute('pushed')) return;
    // The board mounts one instance per pane and only one pane shows at a
    // time, so a hidden instance skips its ticks — every poll is a vendor
    // list call. It catches up on its next tick once shown, the same ≤60s
    // freshness the visible one has. `checkVisibility` is absent in the
    // test DOM; absent means poll.
    this.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && (this.checkVisibility?.() ?? true)) {
        void this.refresh();
      }
    }, POLL_MS);
  }

  disconnectedCallback(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.clockTimer) clearTimeout(this.clockTimer);
    document.removeEventListener('visibilitychange', this.onVisibility);
  }

  /**
   * Exposed so a test can drive a poll without faking timers.
   *
   * The read itself is `calendar-events-source.ts`, not this element: the
   * board mounts two banners and they used to ask the same question twice per
   * page open. Whether the calendar is worth asking about at all is a fact
   * about the deployment, so it lives there too — one instance learning "no
   * calendar here" settles it for every instance, which is what
   * `calendarReadSettled` is asked before a round rather than after it.
   */
  async refresh(): Promise<void> {
    if (this.stopped || calendarReadSettled()) return;
    const read = await readCalendarEvents(this.fetchImpl);
    // A blip keeps what is on screen: clearing on one flickers a live meeting
    // off the banner and back a minute later.
    if (this.stopped || read.kind === 'unchanged') return;
    this.events = read.kind === 'events' ? read.events : [];
    this.render();
  }

  private pick(): BannerPick | null {
    const now = this.now();
    return pickBanner(this.events, readDismissed(this.storage, now), now);
  }

  /** A pushed banner's clock: redraw at the next minute while an offer
   *  shows its countdown, or at the next window edge of any event held. */
  private aimClock(showing: boolean): void {
    if (this.clockTimer) clearTimeout(this.clockTimer);
    this.clockTimer = null;
    if (this.stopped || !this.hasAttribute('pushed')) return;
    const now = this.now();
    let next = showing ? now + 60_000 - (now % 60_000) : Number.POSITIVE_INFINITY;
    for (const e of this.events) {
      const w = bannerWindow(e);
      if (!w) continue;
      for (const edge of [w.from, w.until]) if (edge > now && edge < next) next = edge;
    }
    if (!Number.isFinite(next)) return;
    this.clockTimer = setTimeout(() => this.render(), next - now);
  }

  private render(): void {
    for (const el of [...this.shadow.children]) {
      if (el.tagName !== 'STYLE') el.remove();
    }
    const pick = this.pick();
    this.aimClock(pick !== null);
    if (!pick) return;
    const { kind, event } = pick;

    const banner = document.createElement('div');
    banner.className = kind === 'joined' ? 'banner joined' : 'banner';
    banner.setAttribute('role', 'status');

    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    glyph.textContent = kind === 'joined' ? '📝' : '📅';

    const text = document.createElement('div');
    text.className = 'text';
    // A joined meeting's title is the way back to its discussion doc — the
    // join click opened it once, but a person arriving from another device
    // needs a path of their own (UX review on PR #555).
    const title = document.createElement(kind === 'joined' && event.docUrl ? 'a' : 'div');
    title.className = 'title';
    title.textContent = event.title ?? 'Untitled meeting';
    if (title instanceof HTMLAnchorElement && event.docUrl) title.href = event.docUrl;
    const caption = document.createElement('div');
    caption.className = 'caption';
    if (kind === 'joined') {
      caption.textContent = 'Bot in call · transcribing to a new meeting notes doc';
    } else {
      const workspace = this.getAttribute('workspace-name');
      const line = bannerTimeLine(event, this.now());
      // The landing page is outside any workspace, so its offer says where
      // the notes doc will be filed — named as a place, not a lost state.
      caption.textContent = workspace ? `${line} · notes land on the ${workspace} board` : line;
    }
    text.append(title, caption);

    const actions = document.createElement('div');
    actions.className = 'actions';
    if (kind === 'joined') {
      const out = document.createElement('button');
      out.type = 'button';
      out.textContent = 'Pull bot out';
      out.disabled = this.busy;
      out.addEventListener('click', () => void this.pullOut(event));
      actions.append(out);
    } else {
      const join = document.createElement('button');
      join.type = 'button';
      join.className = 'primary';
      join.textContent = this.busy ? 'Joining…' : 'Join + send bot';
      join.disabled = this.busy;
      join.addEventListener('click', () => void this.join(event));
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.textContent = 'Not this one';
      dismiss.disabled = this.busy;
      dismiss.addEventListener('click', () => {
        writeDismissal(this.storage, event, this.now());
        this.render();
      });
      actions.append(join, dismiss);
    }
    banner.append(glyph, text, actions);
    if (this.error) {
      const err = document.createElement('div');
      err.className = 'error';
      err.textContent = this.error;
      banner.append(err);
    }
    this.shadow.append(banner);
  }

  /** The join verb's address, under the board this strip belongs to. */
  private joinPath(eventId: string): string {
    const attr = this.getAttribute('workspace-id');
    return api(`calendar/events/${encodeURIComponent(eventId)}/join`, attr ?? undefined);
  }

  private async join(event: CalendarBannerEvent): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = null;
    this.render();
    // Opened NOW, empty, so the popup blocker attributes it to the click;
    // the fetch below would otherwise cost the gesture.
    const win = this.openWindow();
    try {
      // The board used to ride in the body; since the canonical-routes
      // cutover it is part of the address, so the server's one path guard
      // sees it. The attribute wins over the URL because the strip renders
      // on pages that are not the board's own.
      const res = await this.fetchImpl(this.joinPath(event.id), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ join: true }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        meetingUrl?: string;
        docUrl?: string;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        win?.close();
        this.error = body.message ?? body.error ?? `Join failed (${res.status})`;
        return;
      }
      // Both at once, per the approved design: the call in the tab we
      // already hold, the discussion doc in this one.
      if (win && body.meetingUrl) win.location = body.meetingUrl;
      else win?.close();
      event.joined = true; // Optimistic; the next poll confirms.
      if (body.docUrl) this.navigate(body.docUrl);
    } catch {
      win?.close();
      this.error = 'Join failed — network error.';
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async pullOut(event: CalendarBannerEvent): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = null;
    this.render();
    try {
      const res = await this.fetchImpl(this.joinPath(event.id), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ join: false }),
      });
      if (res.ok) event.joined = false;
      else {
        const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
        this.error = body.message ?? body.error ?? `Could not pull the bot out (${res.status})`;
      }
    } catch {
      this.error = 'Could not pull the bot out — network error.';
    } finally {
      this.busy = false;
      this.render();
    }
  }
}

if (!customElements.get('meeting-banner')) {
  customElements.define('meeting-banner', MeetingBannerEl);
}
