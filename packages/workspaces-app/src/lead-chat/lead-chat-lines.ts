/**
 * The short lines the lead chat writes around its messages: the bar's two
 * lines, the status under the list, and the line above the first message.
 * `lead-chat-view.ts` puts them on the page.
 */
import { type MeetingViewModel, meetingAlert } from './lead-chat-meeting-view.ts';
import type { LeadChatViewModel } from './lead-chat-view.ts';

/** Said while listening is on here and another tab hears the reader. */
export const PAUSED = 'Paused. Listening in your other tab.';

/** Said while the lead's session compacts its context, in place of
 *  "Listening…": it is busy, and what the reader says waits. */
export const COMPACTING = 'Compacting…';

/** Starts the status while words are being heard. */
export const HEARD = 'Heard: ';

/** Nobody is talking yet. The lead may be at work meanwhile, having taken a
 *  question and said so, and its result is said when it comes. */
function listeningLine(m: LeadChatViewModel): string {
  return hasWork(m) ? `Listening… ${working(m)}` : 'Listening…';
}

function working(m: LeadChatViewModel): string {
  return `${m.lead?.name ?? 'Your lead'} is working on it`;
}

/** The lead's session has a message it has not answered. */
function hasWork(m: LeadChatViewModel): boolean {
  return m.messages.some((x) => x.role === 'person' && x.state === 'received');
}

/** One line of the bar. `live` is the words being heard, which grow at the
 *  end: the line keeps that end in view. */
export interface BarLine {
  who: string;
  text: string;
  dim?: boolean;
  live?: boolean;
}

/** A meeting's last two lines, newest last: the bar while the chat is
 *  closed in a meeting, so the room's words stay on screen as the doc
 *  page's strip keeps them. */
function meetingBarLines(mm: MeetingViewModel): BarLine[] {
  const lines: BarLine[] = (mm.meeting?.lines ?? []).slice(-2).map((l) => ({
    who: l.who,
    text: l.text.replace(/\s+/g, ' '),
  }));
  if (mm.recording && mm.run.partial) {
    lines.push({ who: 'Heard', text: mm.run.partial, dim: true, live: true });
  }
  if (lines.length === 0) lines.push({ who: 'Meeting', text: 'Nothing said yet', dim: true });
  // A gap open now outranks the room's words: the bar is all of the meeting
  // a reader sees with the chat closed.
  const alert = meetingAlert(mm.meeting?.coverage);
  if (alert) lines.push({ who: 'No audio', text: alert });
  return lines.slice(-2);
}

/** The person's lines and the lead's, newest last, as the bar shows them. In
 *  a meeting, the meeting's lines. */
export function barLines(m: LeadChatViewModel): BarLine[] {
  if (m.meeting?.meeting) return meetingBarLines(m.meeting);
  const lines: BarLine[] = m.messages.slice(-2).map((x) => ({
    who: x.role === 'agent' ? x.author.name : 'You',
    text: x.text.replace(/\s+/g, ' '),
  }));
  if (m.compacting && !m.heard) {
    lines.push({ who: m.lead?.name ?? 'Your lead', text: COMPACTING, dim: true });
  } else if (m.listening && m.paused && (m.voice ?? 'listening') === 'listening') {
    lines.push({ who: 'You', text: PAUSED, dim: true });
  } else if (m.listening && (m.voice ?? 'listening') === 'listening') {
    lines.push({ who: 'You', text: m.heard || listeningLine(m), dim: !m.heard, live: !!m.heard });
  } else if (lines.length === 0) {
    lines.push({ who: m.lead?.name ?? 'Your agents', text: 'Tap to open the chat', dim: true });
  }
  return lines.slice(-2);
}

/** The line under the list: who is working on what, or what went wrong. */
export function statusLine(m: LeadChatViewModel): string {
  if (m.notice) return m.notice;
  const lead = m.lead?.name ?? 'Your lead';
  if (m.compacting && !(m.listening && m.heard)) return COMPACTING;
  if (m.listening && m.voice === 'working') return working(m);
  if (m.listening && m.voice === 'speaking') return `${lead} is answering`;
  if (m.listening && m.paused) return PAUSED;
  if (m.listening) return m.heard ? `${HEARD}${m.heard}` : listeningLine(m);
  const last = m.messages.at(-1);
  if (last?.role === 'person' && last.state === 'sent') return working(m);
  return hasWork(m) ? working(m) : '';
}

/** Whether the status is the words being heard, which grow at the end. */
export function statusIsHeard(m: LeadChatViewModel): boolean {
  return !!m.heard && statusLine(m) === `${HEARD}${m.heard}`;
}

/** The quiet line above the first message shown: older ones on their way,
 *  or the conversation's start. Empty while more wait to be scrolled to. */
export function historyLine(m: LeadChatViewModel): string {
  if (m.messages.length === 0) return '';
  if (m.loadingOlder) return 'Loading earlier messages…';
  if (m.more) return '';
  return `Start of your conversation${m.lead ? ` with ${m.lead.name}` : ''}`;
}
