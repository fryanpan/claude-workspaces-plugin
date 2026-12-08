/**
 * One message of the lead chat as the list draws it. `lead-chat-view.ts`
 * places the list; this decides what each entry looks like.
 *
 * Most entries are bubbles: a person's message on the right, the lead's on
 * the left as markdown. The lead's own session adds three kinds
 * (`server/src/lead-chat/mirror.ts`), drawn compact so the conversation
 * stays readable:
 *
 * - a tool call: one line as Claude Code's terminal prints it, the tool's
 *   short name and its main argument (`lead-chat-tool-line.ts`), which opens
 *   to the input and output the hook sent, already scrubbed;
 * - a board event the session took as a prompt: one dashed line naming who
 *   caused it, which opens to the whole line;
 *
 * Tool calls and board events are the session's working, not its answer, so
 * they are hidden unless the header's Show tool use toggle is on — all but the
 * newest, and that one only while nothing has been said after it: it is what
 * the lead is doing now, and the lead's reply landing replaces it
 * (`liveWorkingRow`).
 *
 * The lead's answer to something said aloud is a bubble like any other, its
 * words always shown, with a steady speaker mark after the lead's name saying
 * it was spoken (Bryan, 31 Oct: he should never have to open one to read it).
 *
 * A person's message carries where it got to, one steady line under it:
 * Sent, Received, Working, Done or Answered. Nothing blinks (CLAUDE.md, calm
 * by default).
 */
import {
  type LeadChatLead,
  type LeadChatMessage,
  leadChatFilePath,
} from '@claude-workspaces/core/lead-chat';
import { sizeLabel } from './lead-chat-attachments.ts';
import { toolLine } from './lead-chat-tool-line.ts';

export interface RowContext {
  doc: Document;
  /** The board a message's files are read from. */
  workspaceId?: string;
  meId: string;
  lead: LeadChatLead | null;
  /** Ids of the compact rows the reader opened. */
  open: ReadonlySet<string>;
  /** The Show tool use toggle is on: every tool call and board event shows. */
  showWorking: boolean;
  /** The one working row shown while the toggle is off (`liveWorkingRow`). */
  liveWorking: string | null;
  /** The lead's markdown, rendered safely (`comment-markdown.ts`). */
  markdown(msg: LeadChatMessage): string;
  /** The whole list, for the line under a person's message. */
  messages: readonly LeadChatMessage[];
}

const CHEVRON = '›';

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A tool call or a board event: the session working, not talking. */
export const isWorkingRow = (m: LeadChatMessage): boolean =>
  !!m.tool || (m.role === 'person' && m.via === 'channel');

/** The newest working row, while nothing has been said after it — the lead
 *  is still on its turn — or null once a message follows it. */
export function liveWorkingRow(list: readonly LeadChatMessage[]): string | null {
  const last = list.at(-1);
  return last && isWorkingRow(last) ? last.id : null;
}

/** A row from the lead's session. */
export const isSessionRow = (m: LeadChatMessage): boolean =>
  m.via === 'terminal' && m.role === 'agent';

/**
 * Where a person's message got to, or null for one that is not a message to
 * the lead. Received turns to Working once the lead's session has shown
 * anything after it.
 */
export function messageState(
  msg: LeadChatMessage,
  list: readonly LeadChatMessage[],
): { s: 'sent' | 'received' | 'working' | 'done' | 'answered'; text: string } | null {
  if (msg.role !== 'person' || (msg.via !== undefined && msg.via !== 'chat' && msg.via !== 'voice'))
    return null;
  switch (msg.state) {
    case 'sent':
      return { s: 'sent', text: 'Sent' };
    case 'received': {
      const since = msg.receivedAt ?? msg.ts;
      const busy = list.some((m) => isSessionRow(m) && m.ts >= since);
      return busy ? { s: 'working', text: 'Working' } : { s: 'received', text: 'Received' };
    }
    case 'done':
      return { s: 'done', text: 'Done' };
    case 'answered':
      return { s: 'answered', text: 'Answered' };
    default:
      return null;
  }
}

/** The note under a person's message that did not simply go. */
export function deliveryNote(msg: LeadChatMessage, lead: LeadChatLead | null): string {
  if (msg.role !== 'person') return '';
  if (msg.state === 'queued') return `${lead?.name ?? 'Your lead'} reads it when it is back`;
  if (msg.state === 'no-lead') return 'This board has no lead to read it';
  if (msg.state === 'not-for-agent') return 'Not for the agent';
  return '';
}

/** A one-line row that opens to a body: a tool call or a board event. */
function compactRow(
  ctx: RowContext,
  msg: LeadChatMessage,
  kind: 'tool' | 'chan',
  parts: { icon: string; label: string; summary: string },
  body: (into: HTMLElement) => void,
): HTMLElement {
  const { doc } = ctx;
  const open = ctx.open.has(msg.id);
  const row = el(doc, 'div', `lc-row lc-${kind}`);
  row.dataset.messageId = msg.id;
  row.dataset.open = String(open);
  const head = el(doc, 'button', 'lc-row-head');
  head.type = 'button';
  head.dataset.toggle = msg.id;
  head.setAttribute('aria-expanded', String(open));
  const icon = el(doc, 'span', 'lc-row-icon', parts.icon);
  icon.setAttribute('aria-hidden', 'true');
  const chev = el(doc, 'span', 'lc-row-chev', CHEVRON);
  chev.setAttribute('aria-hidden', 'true');
  head.append(
    chev,
    icon,
    el(doc, 'span', 'lc-row-kind', parts.label),
    el(doc, 'span', 'lc-row-sum', parts.summary),
  );
  row.append(head);
  if (open) {
    const b = el(doc, 'div', 'lc-row-body');
    body(b);
    row.append(b);
  }
  return row;
}

function toolRow(ctx: RowContext, msg: LeadChatMessage): HTMLElement {
  const t = msg.tool;
  if (!t) throw new Error('not a tool row');
  const line = toolLine(t);
  const row = compactRow(
    ctx,
    msg,
    'tool',
    { icon: t.failed ? '✕' : '●', label: line.name, summary: line.arg },
    (b) => {
      b.append(el(ctx.doc, 'h4', '', 'Input'), el(ctx.doc, 'pre', '', t.input || '(none)'));
      b.append(el(ctx.doc, 'h4', '', 'Output'), el(ctx.doc, 'pre', '', t.output ?? '(no output)'));
    },
  );
  if (t.failed) row.dataset.failed = 'true';
  return row;
}

function channelRow(ctx: RowContext, msg: LeadChatMessage): HTMLElement {
  return compactRow(
    ctx,
    msg,
    'chan',
    {
      icon: '↳',
      label: 'Board event',
      summary: `${msg.author.name}: ${msg.text.replace(/\s+/g, ' ')}`,
    },
    (b) => {
      b.append(el(ctx.doc, 'pre', '', msg.text));
    },
  );
}

/** The speaker mark on a spoken reply: a fixed-size, steady icon after the
 *  lead's name, so it moves no text. */
function spokenMark(doc: Document): HTMLElement {
  const mark = el(doc, 'span', 'lc-spoken');
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', 'spoken aloud');
  mark.title = 'Spoken aloud';
  mark.innerHTML =
    '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M2 6h2.5L8 3v10L4.5 10H2z" fill="currentColor"/><path d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.3 6.3 0 0 1 0 9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
  return mark;
}

/** Whether `msg` is the lead's answer to something said aloud, and so was
 *  spoken. A written answer was never heard. */
function wasSpoken(ctx: RowContext, msg: LeadChatMessage): boolean {
  if (msg.role !== 'agent' || !msg.replyTo || msg.written) return false;
  return ctx.messages.find((m) => m.id === msg.replyTo)?.via === 'voice';
}

function whoFor(ctx: RowContext, msg: LeadChatMessage): string {
  if (msg.role === 'agent') return msg.author.name;
  if (msg.via === 'terminal') return 'In the terminal';
  const name = msg.author.id === ctx.meId ? 'You' : msg.author.name;
  return msg.via === 'voice' ? `${name}, by voice` : name;
}

/** A message's photos as thumbnails and its other files as links. */
function attachmentRow(ctx: RowContext, msg: LeadChatMessage): HTMLElement | null {
  if (!msg.attachments?.length) return null;
  const { doc } = ctx;
  const row = el(doc, 'div', 'lc-thumbs');
  for (const a of msg.attachments) {
    const link = el(doc, 'a', a.image ? '' : 'lc-sent-file');
    const href = leadChatFilePath(ctx.workspaceId ?? '', a.id);
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener';
    if (a.image) {
      const img = el(doc, 'img');
      img.src = href;
      img.alt = a.name;
      img.loading = 'lazy';
      link.append(img);
    } else {
      link.append(el(doc, 'b', '', a.name), el(doc, 'span', '', sizeLabel(a.size)));
    }
    row.append(link);
  }
  return row;
}

/** One entry, or null for a working row the toggle hides. */
export function drawMessage(ctx: RowContext, msg: LeadChatMessage): HTMLElement | null {
  if (isWorkingRow(msg) && !ctx.showWorking && msg.id !== ctx.liveWorking) return null;
  if (msg.tool) return toolRow(ctx, msg);
  if (msg.role === 'person' && msg.via === 'channel') return channelRow(ctx, msg);
  const { doc } = ctx;
  const mine = msg.role === 'person';
  const item = el(doc, 'div', `lc-msg ${mine ? 'lc-you' : 'lc-agent'}`);
  item.dataset.messageId = msg.id;
  // Heard, but judged said to someone else in the room: quiet grey words, so
  // a wrong call can be spotted without drawing the eye (`addressed.ts`).
  if (msg.state === 'not-for-agent') item.dataset.filtered = 'true';
  let body: HTMLElement;
  if (mine) {
    body = el(doc, 'span', 'lc-msg-text', msg.text);
    body.hidden = msg.text === '';
  } else {
    body = el(doc, 'div', 'lc-msg-text lc-md');
    body.innerHTML = ctx.markdown(msg);
  }
  const who = el(doc, 'span', 'lc-msg-who', whoFor(ctx, msg));
  if (wasSpoken(ctx, msg)) {
    item.dataset.spoken = 'true';
    who.append(spokenMark(doc));
  }
  item.append(who);
  const files = attachmentRow(ctx, msg);
  if (files) item.append(files);
  item.append(body);
  const state = messageState(msg, ctx.messages);
  if (state) {
    const line = el(doc, 'span', 'lc-state');
    line.dataset.s = state.s;
    const dot = el(doc, 'span', 'lc-dot');
    dot.setAttribute('aria-hidden', 'true');
    line.append(dot, state.text);
    item.append(line);
  }
  const note = deliveryNote(msg, ctx.lead);
  if (note) item.append(el(doc, 'span', 'lc-note', note));
  return item;
}
