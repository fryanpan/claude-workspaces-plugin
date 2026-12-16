/**
 * The lead chat's DOM: the agent button, the bar that comes out of it, and
 * the panel the bar grows into. Drawing only — where the bar and panel sit is
 * `lead-chat-place.ts`, and what a tap does is `lead-chat-mount.ts`.
 *
 * The panel docks on the right edge of a wide screen, full height, and its
 * left edge drags to resize it; the width is kept on the device. While it is
 * docked the comment widget's corner buttons step aside, and the board's own
 * column makes room (`html[data-lc-docked]`, board.css). On a narrow screen
 * it fills the screen down to the board's navbar, which pins to the bottom
 * with the agent button at its right (`html[data-lc-full]`); a page tapped
 * there closes the chat. Each entry is drawn by `lead-chat-rows.ts`; the
 * header's Show tool use toggle shows every tool call and board event of the
 * lead's session, which are otherwise hidden but for the one it is on now,
 * and that choice is kept on the device too.
 *
 * The lead's messages are markdown, drawn by the comments' escape-first
 * renderer (`comment-markdown.ts`), so a tag in one is text. A person's own
 * stay plain text. Scrolled to the top, the list asks for the page before
 * (`nearTop`) and keeps the line the reader was on where it was.
 */
import type { LeadChatLead, LeadChatMessage } from '@claude-workspaces/core/lead-chat';
import { renderCommentMarkdown } from '../comment-markdown.ts';
import { hydrateLinkTitles, staleLinkReviewMarks } from '../link-titles.ts';
import { RIGHT_PANEL_STYLES, type RightPanel } from '../right-panel/right-panel.ts';
import {
  CHANNEL_STYLES,
  type ChannelKind,
  type ChannelPicker,
  type PickerModel,
  createChannelPicker,
} from './lead-chat-channels.ts';
import { COMPOSER_STYLES } from './lead-chat-composer-styles.ts';
import {
  type Composer,
  type ComposerModel,
  bareComposer,
  createComposer,
} from './lead-chat-composer.ts';
import { createDock } from './lead-chat-dock.ts';
import { historyLine } from './lead-chat-lines.ts';
import {
  MEETING_STYLES,
  type MeetingView,
  type MeetingViewModel,
  createMeetingView,
  newestLine,
} from './lead-chat-meeting-view.ts';
import type { ModeStorage } from './lead-chat-mode.ts';
import { chatPanel } from './lead-chat-panel.ts';
import { type DrawnRow, patchRows } from './lead-chat-patch.ts';
import { createPlacer } from './lead-chat-place.ts';
import { drawMessage, isWorkingRow, liveWorkingRow } from './lead-chat-rows.ts';
import { BUTTON_STYLES, LAYER_STYLES, STATUS_MARK_STYLES } from './lead-chat-styles.ts';
import { drawBarLines, drawNoteLine, drawStatus } from './lead-chat-tail.ts';

/** Fired on the pane when a full-screen chat must make way for a page. */
export const LEAVE_EVENT = 'lc-leave';

export { deliveryNote } from './lead-chat-rows.ts';
export { barLines, historyLine, statusLine } from './lead-chat-lines.ts';
export { CORNER_ROOM, NARROW_MAX } from './lead-chat-place.ts';

const SPARKLE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z"/><path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/></svg>';

const IDLE_RUN = { phase: 'idle', note: '', partial: '' } as const;
/** How close to the top of the list, in pixels, asks for the page before. */
const OLDER_AT = 80;

export interface LeadChatViewModel {
  lead: LeadChatLead | null;
  messages: readonly LeadChatMessage[];
  canTalk: boolean;
  loaded: boolean;
  /** The first read failed and another is on its way. */
  failed?: boolean;
  workspaceId?: string;
  /** The composer's tray and chip. */
  compose?: ComposerModel;
  meId: string;
  open: boolean;
  barOut: boolean;
  /** Voice is on: the mic is listening, or the lead is answering what it
   *  heard. */
  listening: boolean;
  /** Where the spoken question is (`lead-chat-voice.ts`); absent is listening. */
  voice?: 'listening' | 'working' | 'speaking';
  /** Listening is on and another of the reader's tabs hears them. */
  paused?: boolean;
  /** The lead's session is compacting its context. */
  compacting?: boolean;
  /** What the listener has heard of the question in progress. */
  heard: string;
  /** A one-line notice: a send that failed, a blocked microphone. */
  notice: string;
  /** The board's meeting, when one runs; absent draws no meeting. */
  meeting?: MeetingViewModel;
  /** Older messages than the first shown exist, and whether they are on
   *  their way. */
  more?: boolean;
  loadingOlder?: boolean;
  /** The channel shown and the picker's list (`lead-chat-channels.ts`);
   *  absent is the board's chat with its lead, with no picker. */
  channel?: { kind: ChannelKind; sub: string; empty?: string; picker: PickerModel };
}

export interface LeadChatView {
  button: HTMLButtonElement;
  bar: HTMLButtonElement;
  pane: HTMLElement;
  list: HTMLElement;
  composer: HTMLTextAreaElement;
  send: HTMLButtonElement;
  compose: Composer;
  /** The right panel's Close, which closes every module in it. */
  close: HTMLButtonElement;
  /** The right panel the chat is one module of (`right-panel.ts`); a page
   *  adds its own, as a doc adds its comments. */
  panel: RightPanel;
  /** "Start a meeting", in the header while no meeting runs. */
  start: HTMLButtonElement;
  meeting: MeetingView;
  /** The layer's shadow root, which the meeting wizard draws into. */
  root: ShadowRoot;
  /** The heading's channel picker. */
  picker: ChannelPicker;
  render(m: LeadChatViewModel): void;
  /** The open list is scrolled to its top, or too short to scroll. */
  nearTop(): boolean;
  /** Re-measure and place the bar and the panel. */
  place(): void;
  /** A task changed somewhere: ask again for every board link's status and
   *  redraw its ring in place. */
  refreshTaskLinks(): void;
  destroy(): void;
}

export interface LeadChatViewOpts {
  document: Document;
  /** Holds the button: a slot in the board's dock, or a fresh element
   *  floated at the page's foot. */
  buttonHost: HTMLElement;
  placement: 'dock' | 'float';
  /** Where the dock's width and the Show tool use toggle are kept. */
  storage?: ModeStorage | null;
  /** A tab or "Show both" asked for the chat while it is closed: open it
   *  the way a tap on the agent button does. */
  wantChat?: () => void;
}

function make<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

/**
 * What an empty list says. The board's Messages tab is always shown, so a
 * reader who cannot write here, or whose chat is still loading, opens this
 * too, and is told which of those it is rather than invited to ask.
 */
export function emptyLine(m: LeadChatViewModel): string {
  if (m.channel?.empty) return m.channel.empty;
  if (!m.loaded) return m.failed ? 'Messages did not load. Trying again…' : 'Loading messages…';
  if (!m.canTalk) return 'No messages for you yet.';
  return m.lead
    ? `Ask ${m.lead.name} anything about this board. It sees the page you are on.`
    : 'This board has no lead yet. Set one in Settings, and it reads what you write here.';
}

export function createLeadChatView(opts: LeadChatViewOpts): LeadChatView {
  const { document: doc, buttonHost } = opts;
  const win = doc.defaultView ?? window;

  buttonHost.dataset.placement = opts.placement;
  const bRoot = buttonHost.attachShadow({ mode: 'open' });
  const bStyle = make(doc, 'style');
  bStyle.textContent = BUTTON_STYLES;
  const button = make(doc, 'button');
  button.type = 'button';
  button.className = 'lc-agent';
  button.title = 'Ask Workspaces';
  button.setAttribute('aria-label', 'Ask Workspaces');
  button.setAttribute('aria-expanded', 'false');
  button.innerHTML = SPARKLE;
  bRoot.append(bStyle, button);

  const layer = make(doc, 'div');
  layer.dataset.leadChat = 'layer';
  const root = layer.attachShadow({ mode: 'open' });
  const style = make(doc, 'style');
  style.textContent =
    LAYER_STYLES +
    STATUS_MARK_STYLES +
    MEETING_STYLES +
    COMPOSER_STYLES +
    CHANNEL_STYLES +
    RIGHT_PANEL_STYLES;

  const bar = make(doc, 'button', 'lc-bar');
  bar.type = 'button';
  bar.hidden = true;
  bar.setAttribute('aria-label', 'Open the chat with your agents');
  const barText = make(doc, 'span', 'lc-bar-lines');
  bar.append(barText);

  const pane = make(doc, 'section', 'lc-pane');
  pane.hidden = true;
  pane.setAttribute('role', 'dialog');
  pane.setAttribute('aria-label', 'Your agents');
  const head = make(doc, 'header', 'lc-head');
  const title = make(doc, 'div', 'lc-title');
  // The heading is the channel's name, and a tap on it picks another.
  const picker = createChannelPicker(doc);
  const who = make(doc, 'p');
  title.append(picker.button, who);
  const start = make(doc, 'button', 'lc-start', 'Start a meeting');
  start.type = 'button';
  const meeting = createMeetingView(doc);
  const tools = make(doc, 'button', 'lc-tools-toggle');
  tools.type = 'button';
  const sw = make(doc, 'span', 'lc-sw');
  sw.setAttribute('aria-hidden', 'true');
  tools.title = 'Show tool use and board events';
  tools.append(sw, make(doc, 'span', '', 'Show tool use'));
  // Two rows that keep their size: the heading and the lead's name, then the
  // header's actions. One row left the heading a few pixels. Close is the
  // panel's, in the strip above.
  const acts = make(doc, 'div', 'lc-head-acts');
  acts.append(start, tools);
  head.append(title, meeting.head, acts);
  const grip = make(doc, 'button', 'lc-grip');
  grip.type = 'button';
  grip.setAttribute('aria-label', 'Resize the chat');
  grip.title = 'Drag to resize';
  const list = make(doc, 'div', 'lc-list');
  list.setAttribute('role', 'log');
  list.setAttribute('aria-live', 'polite');
  const status = make(doc, 'div', 'lc-status');
  const compose = createComposer(doc);
  const readonly = make(doc, 'p', 'lc-readonly', 'Only the board’s owner talks to its lead.');
  readonly.hidden = true;
  // The meeting's notes are one line just above the typing box.
  const body = make(doc, 'div', 'lc-body');
  body.append(head, picker.menu, list, meeting.notes, status, compose.root, readonly);
  const { panel, retract } = chatPanel({ doc, pane, grip, body, layer, want: opts.wantChat });
  const { close } = panel;
  pane.append(...compose.overlays);
  root.append(style, bar, pane);
  doc.body.append(layer);

  const opened = new Set<string>();
  let last: LeadChatViewModel | null = null;
  const dock = createDock({
    doc,
    grip,
    storage: opts.storage ?? null,
    onResize: () => place(),
  });
  const {
    place,
    hideWidget,
    stop: stopPlacing,
  } = createPlacer({
    doc,
    win,
    placement: opts.placement,
    button,
    bar,
    pane,
    list,
    dock,
    chatShowing: () => panel.showing('chat'),
  });

  let lastNewest: string | undefined;
  let lastOldest: string | undefined;
  let wasOpen = false;
  /** The lead's messages as drawn, by id and text: a re-render while the
   *  mic hears a line redraws the list but parses nothing again. */
  const drawn = new Map<string, { text: string; html: string }>();
  const drawnRows = new Map<string, DrawnRow>();
  /** Row nodes whose board links have been sent for their titles. */
  const titled = new WeakSet<Element>();
  const markdown = (msg: LeadChatMessage): string => {
    const hit = drawn.get(msg.id);
    if (hit?.text === msg.text) return hit.html;
    const html = renderCommentMarkdown(msg.text, { bareLinks: true, statusMarks: true });
    drawn.set(msg.id, { text: msg.text, html });
    return html;
  };

  // Full screen, a page in the navbar beneath or a link in the chat moves the
  // chat out of the page's way (`LEAVE_EVENT`: the mount closes it, or keeps
  // voice on in the bar). A link's page loads with the chat as it left it.
  const onNavTap = (e: Event): void => {
    if (pane.hidden || !pane.classList.contains('lc-sheet')) return;
    const target = e.composedPath()[0] as Element | undefined;
    const item = target?.closest?.('.board-nav-item');
    const link = target?.closest?.('.lc-list a[href]:not([target])');
    // The dock's agent button and the board's Messages item open the chat.
    const opener = item?.closest('.board-nav-dock, [data-lead-chat-toggle]');
    if (link || (item && !opener)) {
      pane.dispatchEvent(new Event(LEAVE_EVENT));
    }
  };
  doc.addEventListener('click', onNavTap, true);
  tools.addEventListener('click', () => {
    dock.toggleWorking();
    if (last) renderAll(last);
  });
  // A compact row opens and closes in place.
  list.addEventListener('click', (e) => {
    const t = (e.target as Element | null)?.closest?.('[data-toggle]') as HTMLElement | null;
    const id = t?.dataset.toggle;
    if (!id || !last) return;
    if (opened.has(id)) opened.delete(id);
    else opened.add(id);
    renderList(last, true);
  });

  const renderWorkingToggle = (m: LeadChatViewModel): void => {
    tools.hidden = !!m.channel && m.channel.kind !== 'general';
    tools.hidden ||= !m.messages.some(isWorkingRow);
    tools.setAttribute('aria-pressed', String(dock.showWorking()));
  };

  const renderList = (m: LeadChatViewModel, keepScroll = false): void => {
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    const prevHeight = list.scrollHeight;
    const prevTop = list.scrollTop;
    // Each row drawn fresh; `patchRows` keeps the node of one that did not
    // change, so a link under a press is still there for its release.
    const rows: Array<[string, Element]> = [];
    // Always drawn above a non-empty list, one line high, so its words can
    // change without moving the messages under it.
    if (m.messages.length > 0) rows.push(['history', make(doc, 'p', 'lc-history', historyLine(m))]);
    if (m.messages.length === 0) rows.push(['empty', make(doc, 'p', 'lc-empty', emptyLine(m))]);
    const ctx = {
      doc,
      ...(m.workspaceId ? { workspaceId: m.workspaceId } : {}),
      meId: m.meId,
      lead: m.lead,
      open: opened,
      showWorking: dock.showWorking(),
      liveWorking: liveWorkingRow(m.messages),
      markdown,
      messages: m.messages,
    };
    for (const msg of m.messages) {
      const item = drawMessage(ctx, msg);
      // Another person's line, beside the agent's warm tone and your blue.
      if (item && m.channel?.kind === 'person' && msg.role === 'agent')
        item.classList.add('lc-person');
      if (item) rows.push([`m:${msg.id}`, item]);
    }
    patchRows(list, rows, drawnRows);
    // The renderer's own title pass reads the document, which does not see
    // into this shadow root, so a board link here would keep its raw URL.
    // Titles land on the nodes on screen, which `patchRows` keeps while their
    // markup is unchanged. Each node is asked about once: the list redraws on
    // every word heard, and a lookup that failed must not repeat at that rate.
    for (const row of drawnRows.values()) {
      if (titled.has(row.node)) continue;
      titled.add(row.node);
      // A task link wears the board row's status ring (STATUS_MARK_STYLES).
      void hydrateLinkTitles(row.node, fetch, 'mark');
    }
    if (keepScroll) {
      list.scrollTop = prevTop;
      return;
    }
    // Follow the conversation when it grows at the reader's foot, or while
    // they were not looking; a redraw that grew nothing moves nothing, so a
    // link they are reaching for stays put. A page read back above them grows
    // the list upward, so the line they were reading stays where it was.
    const newest = m.messages.at(-1)?.id;
    const oldest = m.messages[0]?.id;
    const grew = list.scrollHeight !== prevHeight;
    if ((nearBottom && grew) || newest !== lastNewest || !wasOpen) {
      list.scrollTop = list.scrollHeight;
    } else if (oldest !== lastOldest) {
      list.scrollTop = prevTop + (list.scrollHeight - prevHeight);
    }
    lastNewest = newest;
    lastOldest = oldest;
  };

  // Another module opening or closing the panel, or a tab bringing the chat
  // forward, moves the frame and can uncover the list.
  let chatShown = false;
  panel.onChange(() => {
    pane.hidden = !panel.open();
    place();
    const now = panel.showing('chat');
    if (now && !chatShown && last?.open) list.scrollTop = list.scrollHeight;
    chatShown = now;
  });

  function renderAll(m: LeadChatViewModel): void {
    last = m;
    renderWorkingToggle(m);
    // Placed first, so the list has its height when it scrolls to its foot.
    place();
    if (m.open) renderList(m);
    wasOpen = m.open;
  }

  return {
    button,
    bar,
    pane,
    list,
    composer: compose.field,
    send: compose.send,
    compose,
    close,
    panel,
    start,
    meeting,
    root,
    picker,
    refreshTaskLinks() {
      // Every board link here is marked waiting before the one lookup: a doc
      // link carries no ring and can still gain or lose its review mark.
      staleLinkReviewMarks(list);
      for (const a of list.querySelectorAll('a[data-ws-link]'))
        a.setAttribute('data-ws-pending', '');
      void hydrateLinkTitles(list, fetch, 'mark');
    },
    render(m) {
      const out = m.open || m.barOut;
      button.setAttribute('aria-expanded', String(out));
      button.dataset.listening = String(m.listening);
      button.dataset.paused = String(m.listening && m.paused === true);
      const meetingOn = !!m.meeting?.meeting;
      // Open, the button starts and stops listening; the bar's tap puts it away.
      button.title = m.open
        ? meetingOn
          ? 'Close'
          : m.listening
            ? 'Stop listening'
            : 'Start listening'
        : m.barOut
          ? 'Close and stop listening'
          : 'Ask Workspaces';
      if (m.open && !meetingOn) button.setAttribute('aria-pressed', String(m.listening));
      else button.removeAttribute('aria-pressed');
      // In a meeting the bar stays out while the chat is closed: the room's
      // words stay on screen, as the doc page's strip keeps them.
      bar.hidden = m.open || !(m.barOut || meetingOn);
      panel.setOn('chat', m.open);
      pane.hidden = !panel.open();
      drawBarLines(barText, m);
      who.textContent =
        m.channel?.sub ?? (m.lead ? m.lead.name : m.loaded ? 'No lead on this board' : '');
      pane.dataset.channel = !m.channel || m.channel.kind === 'general' ? 'general' : 'dm';
      const to =
        pane.dataset.channel === 'dm' && m.lead ? `Message ${m.lead.name}` : 'Message lead agent';
      compose.field.placeholder = to;
      compose.field.setAttribute('aria-label', to);
      picker.render(
        m.channel?.picker ?? {
          channels: [
            {
              id: 'general',
              kind: 'general',
              name: 'Chat with Lead Agent',
              sub: '',
              unread: false,
            },
          ],
          current: 'general',
          menuOpen: false,
        },
      );
      drawStatus(status, m);
      title.hidden = meetingOn;
      start.hidden = meetingOn || !m.canTalk || !m.loaded || pane.dataset.channel === 'dm';
      const mm = m.meeting ?? { meeting: null, run: IDLE_RUN, recording: false, ending: false };
      meeting.render(mm);
      drawNoteLine(meeting.line, newestLine(mm));
      compose.root.hidden = !m.canTalk;
      readonly.hidden = m.canTalk || !m.loaded;
      compose.render(m.compose ?? bareComposer(compose.field, m.listening));
      renderAll(m);
    },
    nearTop: () => !pane.hidden && list.scrollTop < OLDER_AT,
    place,
    destroy() {
      stopPlacing();
      hideWidget(false);
      dock.docked(null);
      dock.full(false);
      doc.removeEventListener('click', onNavTap, true);
      retract();
      layer.remove();
      bRoot.replaceChildren();
    },
  };
}
