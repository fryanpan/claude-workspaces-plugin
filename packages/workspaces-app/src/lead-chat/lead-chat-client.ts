/**
 * The page's half of the lead chat: read the board's conversation, send a
 * message, and hear every change on the board's own stream.
 *
 * The stream frame carries the whole message, so a change is applied in
 * place with no read. The frames are transient (`lead-chat/lead-chat.ts` on
 * the server) and a gap is never replayed, so the conversation is read again
 * whenever a stream comes up that may have missed one: after a drop, and on
 * the first open of a stream that was still connecting when the first read
 * went out. A message written between that read and that open is in neither.
 *
 * The first read holds the latest page; `loadOlder` pages back from the
 * oldest message shown until the server says there is nothing before it.
 */
import {
  LEAD_CHAT_EVENT,
  LEAD_CHAT_MEETING_EVENT,
  LEAD_CHAT_MEETING_LINE_EVENT,
  LEAD_CHAT_MODEL_EVENT,
  type LeadChatAttachment,
  type LeadChatFrame,
  type LeadChatHistoryPage,
  type LeadChatMeeting,
  type LeadChatMeetingFrame,
  type LeadChatMeetingLine,
  type LeadChatMeetingLineFrame,
  type LeadChatMessage,
  type LeadChatModelFrame,
  type LeadChatRead,
  type LeadModelState,
  compareLeadChatEntries,
  upsertLeadChatMessage,
  upsertMeetingLine,
} from '@claude-workspaces/core/lead-chat';
import { boardStreamUrl, openBoardStream } from '../board-stream.ts';
import { LINK_REVIEW_EVENTS } from '../link-titles.ts';
import type { VoiceContext } from '../voice-capture.ts';

export interface LeadChatClientOpts {
  workspaceId: string;
  /** Injected by tests. */
  fetch?: typeof fetch;
  openStream?: (url: string) => EventSource;
  /** The page's own board feed, shared rather than a second connection to
   *  the same URL; it stays open when this client closes. */
  stream?: EventSource;
  /** How long after a failed first read to read again. Injected by tests. */
  retryMs?: number;
}

export interface LeadChatState extends LeadChatRead {
  /** False until the first read answers. */
  loaded: boolean;
  /** The board's meeting, live on every page (`lead-chat/meeting.ts` on the
   *  server), or null. */
  meeting: LeadChatMeeting | null;
  /** Messages older than the first one held exist on the server. */
  more: boolean;
  /** A page back is on its way. */
  loadingOlder: boolean;
  /** The board's chat is its owner's, and the server refused this reader
   *  (a share visitor gets a 403). The channel says so rather than loading. */
  ownersOnly?: boolean;
  /** The first read failed (an error answer or no network); another is
   *  scheduled. Cleared by the read that succeeds. */
  failed?: boolean;
}

export type MeetingAnswer =
  | { ok: true; meeting?: LeadChatMeeting; message?: string; lead?: 'sign-in' }
  | { ok: false; error: string };

export type UploadResult = { ok: true; file: LeadChatAttachment } | { ok: false; error: string };

export type SendResult = { ok: true; message: LeadChatMessage } | { ok: false; error: string };

export interface LeadChatClient {
  state(): LeadChatState;
  /** Called after every change, with the state as it now stands. */
  onChange(fn: (s: LeadChatState) => void): void;
  /** Called when the lead says a line into the meeting, as it arrives. */
  onLeadLine(fn: (meetingId: string, line: LeadChatMeetingLine) => void): void;
  /** Called when a task on the board may now wear a different ring. */
  onTaskChange(fn: () => void): void;
  send(
    text: string,
    author: { id: string; name: string; kind?: string },
    context: VoiceContext | undefined,
    via: 'chat' | 'voice',
    attachments?: readonly string[],
  ): Promise<SendResult>;
  /** Store a file under the board, ready for a send to carry its id. */
  uploadFile(file: File): Promise<UploadResult>;
  /** Read the page of messages before the oldest one held, when there is
   *  one and no read for it is already out. After a read that failed, only
   *  a call with `retry` asks again — a scroll, never a redraw. */
  loadOlder(opts?: { retry?: boolean }): Promise<void>;
  /** One verb on the board's meeting (`start`, `recording`, `line`, `join`,
   *  `end`). A meeting it answers with is applied before this resolves,
   *  unless the stream sent the meeting whole since: that one stands. */
  meeting(
    action: string,
    author: { id: string; name: string; kind?: string },
    body: Record<string, unknown>,
  ): Promise<MeetingAnswer>;
  close(): void;
}

/** A link's ring or needs-review mark may now be wrong: its row moved, what
 *  it waits on went done, or an item waiting on the reader came or went. */
const TASK_RING_EVENTS = [...new Set([...LINK_REVIEW_EVENTS, 'task.unblocked'])];

export function createLeadChatClient(opts: LeadChatClientOpts): LeadChatClient {
  const doFetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const base = `/workspaces/${encodeURIComponent(opts.workspaceId)}`;
  let state: LeadChatState = {
    lead: null,
    messages: [],
    canTalk: false,
    loaded: false,
    meeting: null,
    more: false,
    loadingOlder: false,
  };
  const listeners: Array<(s: LeadChatState) => void> = [];
  const leadLines: Array<(meetingId: string, line: LeadChatMeetingLine) => void> = [];
  const taskChanges: Array<() => void> = [];
  const changed = (): void => {
    for (const fn of listeners) fn(state);
  };
  /** A first read that fails is tried again on a timer, as well as on the
   *  stream's reconnect: a server error with the stream still open would
   *  otherwise leave the chat on "Loading" until the page reloads. */
  let retry: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const failed = (): void => {
    if (state.loaded || closed) return;
    state = { ...state, failed: true };
    changed();
    if (retry === null) {
      retry = setTimeout(() => {
        retry = null;
        // A reconnect's read (or a 403) may have settled it meanwhile.
        if (!state.loaded && !closed) void load();
      }, opts.retryMs ?? 10_000);
    }
  };
  /** Requests whose answer holds the meeting: the reads, and the posts of
   *  `meeting()`, counted together so an answer can be told from what the
   *  stream said after it was asked for. */
  let readsSent = 0;
  let readsOut = 0;
  const answered = (): void => {
    if (--readsOut > 0) return;
    heard.clear();
    heardLines.length = 0;
  };
  let newestApplied = 0;
  /** Messages heard while a read is out, each with the last read sent before
   *  it: that read's answer may predate the change. */
  const heard = new Map<string, { message: LeadChatMessage; afterRead: number }>();
  /** Meeting lines heard while a read is out, for the same reason. */
  const heardLines: Array<{ meeting: string; line: LeadChatMeetingLine; afterRead: number }> = [];
  /** The last request sent before the stream last sent the meeting whole. */
  let meetingTold = 0;
  /** The meeting, given an answer to request `sent`. The stream is in order
   *  and the answer comes beside it, so a meeting the stream sent whole after
   *  the request went out stands, and a line heard since is put back. */
  const meetingFrom = (answer: LeadChatMeeting | null, sent: number): LeadChatMeeting | null => {
    if (meetingTold >= sent) return state.meeting;
    let meeting = answer;
    for (const { meeting: id, line, afterRead } of heardLines) {
      if (afterRead >= sent && meeting?.id === id) {
        meeting = { ...meeting, lines: upsertMeetingLine(meeting.lines, line) };
      }
    }
    return meeting;
  };
  const apply = (m: LeadChatMessage): void => {
    if (readsOut > 0) heard.set(m.id, { message: m, afterRead: readsSent });
    state = { ...state, messages: upsertLeadChatMessage(state.messages, m) };
    changed();
  };

  const setLeadModel = (leadModel: LeadModelState): void => {
    state = { ...state, leadModel };
    changed();
  };

  const load = async (): Promise<void> => {
    const sent = ++readsSent;
    readsOut++;
    try {
      const res = await doFetch(`${base}/lead-chat`, { credentials: 'same-origin' });
      if (res.status === 403) {
        // Nothing a reader held before the refusal stays: a demoted page
        // must not keep showing the owner's chat it once read.
        state = {
          lead: null,
          messages: [],
          canTalk: false,
          loaded: true,
          meeting: null,
          more: false,
          loadingOlder: false,
          ownersOnly: true,
        };
        changed();
        return;
      }
      if (!res.ok) {
        failed();
        return;
      }
      const read = (await res.json()) as LeadChatRead;
      // Reads can overlap and answer out of order, and an older one must not
      // put back what a newer one changed.
      if (sent < newestApplied) return;
      newestApplied = sent;
      // A message a frame brought while the read was in flight, and the read
      // does not hold yet, is kept; the read's copy wins for the rest, except
      // for the changes put back on it below.
      let messages = read.messages;
      for (const m of state.messages) {
        if (!messages.some((x) => x.id === m.id)) messages = upsertLeadChatMessage(messages, m);
      }
      // The stream is in order, so what it said after this read went out
      // stands, and anything newer is a frame still to come.
      for (const { message, afterRead } of heard.values()) {
        if (afterRead >= sent) messages = upsertLeadChatMessage(messages, message);
      }
      // Pages already read back stay, and so does what the oldest of them
      // said about anything before it.
      const first = read.messages[0];
      const held = messages[0];
      const keepsOlder = !!first && !!held && compareLeadChatEntries(held, first) < 0;
      state = {
        ...read,
        messages,
        meeting: meetingFrom(read.meeting ?? null, sent),
        loaded: true,
        more: keepsOlder ? state.more : read.more === true,
        loadingOlder: state.loadingOlder,
      };
      changed();
    } catch {
      // Offline: the timer, or the next reconnect, reads again.
      failed();
    } finally {
      answered();
    }
  };

  // The page's one board stream, shared with the tab title (`board-stream.ts`).
  const stream =
    opts.stream ??
    (opts.openStream
      ? opts.openStream(boardStreamUrl(opts.workspaceId))
      : openBoardStream(opts.workspaceId));
  // Not OPEN yet: this page cannot hear a frame until it is.
  let dropped = stream.readyState !== 1;
  stream.addEventListener(LEAD_CHAT_EVENT, (ev) => {
    try {
      const frame = JSON.parse((ev as MessageEvent).data) as LeadChatFrame;
      if (frame.workspaceId === opts.workspaceId && frame.message) apply(frame.message);
    } catch {
      // A frame this page cannot read changes nothing.
    }
  });
  stream.addEventListener(LEAD_CHAT_MEETING_EVENT, (ev) => {
    try {
      const frame = JSON.parse((ev as MessageEvent).data) as LeadChatMeetingFrame;
      if (frame.workspaceId !== opts.workspaceId) return;
      meetingTold = readsSent;
      state = { ...state, meeting: frame.meeting };
      changed();
    } catch {
      // A frame this page cannot read changes nothing.
    }
  });
  stream.addEventListener(LEAD_CHAT_MEETING_LINE_EVENT, (ev) => {
    try {
      const frame = JSON.parse((ev as MessageEvent).data) as LeadChatMeetingLineFrame;
      const m = state.meeting;
      if (frame.workspaceId !== opts.workspaceId) return;
      // Kept even when this page holds no meeting yet: the read still out may
      // be the one that brings it, without this line.
      if (readsOut > 0) {
        heardLines.push({ meeting: frame.meeting, line: frame.line, afterRead: readsSent });
      }
      if (!m || m.id !== frame.meeting) return;
      state = { ...state, meeting: { ...m, lines: upsertMeetingLine(m.lines, frame.line) } };
      changed();
      if (frame.line.lead) for (const fn of leadLines) fn(m.id, frame.line);
    } catch {
      // A frame this page cannot read changes nothing.
    }
  });
  stream.addEventListener(LEAD_CHAT_MODEL_EVENT, (ev) => {
    try {
      const frame = JSON.parse((ev as MessageEvent).data) as LeadChatModelFrame;
      if (frame.workspaceId !== opts.workspaceId) return;
      setLeadModel(frame.state);
    } catch {
      // A frame this page cannot read changes nothing.
    }
  });
  // A link's ring moves when its row's status does, when what it waits on
  // goes done, and when it leaves or rejoins the board — the same push the
  // board's own rows ride. An edge added or removed emits no event.
  for (const type of TASK_RING_EVENTS) {
    stream.addEventListener(type, () => {
      for (const fn of taskChanges) fn();
    });
  }
  stream.addEventListener('error', () => {
    dropped = true;
  });
  stream.addEventListener('open', () => {
    if (!dropped) return;
    dropped = false;
    void load();
  });
  void load();

  let olderFailed = false;
  const loadOlder = async (opts: { retry?: boolean } = {}): Promise<void> => {
    const oldest = state.messages[0];
    if (!state.more || state.loadingOlder || !oldest) return;
    if (olderFailed && !opts.retry) return;
    state = { ...state, loadingOlder: true };
    changed();
    let page: LeadChatHistoryPage | null = null;
    try {
      const q = `beforeTs=${oldest.ts}&beforeId=${encodeURIComponent(oldest.id)}`;
      const res = await doFetch(`${base}/lead-chat?${q}`, { credentials: 'same-origin' });
      if (res.ok) page = (await res.json()) as LeadChatHistoryPage;
    } catch {
      // Offline: the next scroll to the top asks again.
    }
    olderFailed = page === null;
    let messages = state.messages;
    for (const m of page?.messages ?? []) {
      // A copy already held came by frame, and is the newer one.
      if (!messages.some((x) => x.id === m.id)) messages = upsertLeadChatMessage(messages, m);
    }
    state = {
      ...state,
      messages,
      more: page ? page.more : state.more,
      loadingOlder: false,
    };
    changed();
  };

  return {
    state: () => state,
    onChange: (fn) => {
      listeners.push(fn);
    },
    onLeadLine: (fn) => {
      leadLines.push(fn);
    },
    onTaskChange: (fn) => {
      taskChanges.push(fn);
    },
    loadOlder,
    async uploadFile(file) {
      try {
        const q = `name=${encodeURIComponent(file.name || 'Pasted image')}`;
        const res = await doFetch(`${base}/lead-chat/files?${q}`, {
          method: 'POST',
          credentials: 'same-origin',
          body: file,
        });
        const body = (await res.json().catch(() => ({}))) as {
          file?: LeadChatAttachment;
          error?: string;
        };
        if (!res.ok || !body.file) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
        return { ok: true, file: body.file };
      } catch {
        return { ok: false, error: 'offline' };
      }
    },
    async send(text, author, context, via, attachments) {
      try {
        const res = await doFetch(`${base}/lead-chat`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            text,
            author,
            via,
            ...(context ? { context } : {}),
            ...(attachments?.length ? { attachments } : {}),
          }),
        });
        const body = (await res.json().catch(() => ({}))) as {
          message?: LeadChatMessage;
          error?: string;
        };
        if (!res.ok || !body.message)
          return { ok: false, error: body.error ?? `HTTP ${res.status}` };
        apply(body.message);
        return { ok: true, message: body.message };
      } catch {
        return { ok: false, error: 'offline' };
      }
    },
    async meeting(action, author, body) {
      const sent = ++readsSent;
      readsOut++;
      try {
        const res = await doFetch(`${base}/lead-chat/meeting`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...body, action, author }),
        });
        const got = (await res.json().catch(() => ({}))) as {
          meeting?: LeadChatMeeting;
          message?: string;
          lead?: string;
          error?: string;
        };
        if (!res.ok) return { ok: false, error: got.error ?? `HTTP ${res.status}` };
        if (action === 'end') state = { ...state, meeting: null };
        else if (got.meeting) state = { ...state, meeting: meetingFrom(got.meeting, sent) };
        if (action === 'end' || got.meeting) changed();
        return {
          ok: true,
          ...(got.meeting ? { meeting: got.meeting } : {}),
          ...(got.message ? { message: got.message } : {}),
          ...(got.lead === 'sign-in' ? { lead: 'sign-in' as const } : {}),
        };
      } catch {
        return { ok: false, error: 'offline' };
      } finally {
        answered();
      }
    },
    close: () => {
      closed = true;
      if (retry !== null) clearTimeout(retry);
      if (!opts.stream) stream.close();
    },
  };
}
