/**
 * The names on the calendar event a meeting matches, for the speaker menu to
 * offer and for the recording's speaker cap to count.
 *
 * Attendees are personal data. What leaves here is event titles and names:
 * no address, no link, no description. A failed read logs one fixed line
 * with nothing from the calendar in it. Nothing here names a voice; it only
 * says who was invited.
 *
 * WHICH EVENT. The ones running when the recording started, and of those the
 * best match: the event whose "Join" opened this doc, then one carrying the
 * call link the doc's bot was sent to, then one whose title is in the doc's
 * title. With none of those, every event running then is offered, under its
 * own title. An event marked private is offered only when its link or its
 * Join ties it to this meeting.
 */
import { MAX_SPEAKER_NAME } from '@claude-workspaces/core';
import { tracked } from './held-sizes.ts';
import { raceDeadline } from './race-deadline.ts';

/** People start a recording a little before the event does. */
const EARLY_MS = 10 * 60_000;
const CACHE_MS = 5 * 60_000;
const CACHE_MAX = 200;
/** Asking is a Keychain lookup, and the page asks on every menu it opens. */
const CONNECTED_MS = 60_000;
/** The longest a page waits on the calendar before it gets no names. */
const READ_WAIT_MS = 4_000;
const MIN_TITLE = 4;

export interface MeetingEvent {
  /** Recall's id for the event, when it came from there: what a Join is kept under. */
  joinId?: string;
  title: string;
  start: number;
  end: number;
  /** Every link on the event, as host and path. */
  links: string[];
  names: string[];
  isPrivate: boolean;
  declined: boolean;
}

/** One event's names, as the speaker menu shows them. */
export interface AttendeeGroup {
  title: string;
  names: string[];
}

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : []);

function linksIn(text: string): string[] {
  return (text.match(/https?:\/\/[^\s"'<>\\)]+/g) ?? []).flatMap((raw) => {
    try {
      const u = new URL(raw);
      const path = u.pathname.replace(/\/+$/, '');
      return path ? [`${u.host}${path}`.toLowerCase()] : [];
    } catch {
      return [];
    }
  });
}

/** What to call an attendee the event gives only an address for: the words
 *  of its first half. Never the address. */
function nameFromAddress(email: string): string {
  return (email.split('@')[0] ?? '')
    .split(/[._+-]+/)
    .map((w) => w.replace(/\d+/g, ''))
    .filter((w) => w.length > 1)
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join(' ');
}

function nameOf(attendee: Record<string, unknown>): string {
  const given = str(attendee.displayName).replace(/\s+/g, ' ').trim();
  return (given && !given.includes('@') ? given : nameFromAddress(str(attendee.email))).slice(
    0,
    MAX_SPEAKER_NAME,
  );
}

/**
 * A Google Calendar event, or null for one that names no hour or no longer
 * stands. `extra` is what Recall holds beside Google's own record.
 */
export function parseMeetingEvent(
  raw: unknown,
  extra: { joinId?: string; meetingUrl?: string } = {},
): MeetingEvent | null {
  const e = obj(raw);
  const start = Date.parse(str(obj(e.start).dateTime));
  const end = Date.parse(str(obj(e.end).dateTime));
  if (!Number.isFinite(start) || !Number.isFinite(end) || e.status === 'cancelled') return null;
  const attendees = list(e.attendees);
  const people = attendees.filter((a) => a.resource !== true && a.responseStatus !== 'declined');
  return {
    ...(extra.joinId ? { joinId: extra.joinId } : {}),
    title: str(e.summary).trim(),
    start,
    end,
    links: linksIn(
      [
        extra.meetingUrl,
        str(e.hangoutLink),
        ...list(obj(e.conferenceData).entryPoints).map((p) => str(p.uri)),
        str(e.location),
        str(e.description),
      ].join(' '),
    ),
    names: [...new Set(people.map(nameOf).filter(Boolean))],
    isPrivate: e.visibility === 'private' || e.visibility === 'confidential',
    declined: attendees.some((a) => a.self === true && a.responseStatus === 'declined'),
  };
}

export interface MeetingToMatch {
  /** When the recording started. */
  at: number;
  title?: string | undefined;
  /** The call the doc's bot was sent to. */
  meetingUrl?: string | undefined;
  /** Whether an event's "Join" opened this doc. */
  joined?: ((joinId: string) => boolean) | undefined;
}

const words = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The events this meeting may be, and what tied them to it: the call itself
 *  (its Join or its link), the doc's title, or only the hour. */
export function matchMeetingEvents(
  events: readonly MeetingEvent[],
  meeting: MeetingToMatch,
): { events: MeetingEvent[]; tie: 'call' | 'title' | 'hour' } {
  const running = events.filter((e) => e.start <= meeting.at + EARLY_MS && e.end > meeting.at);
  const call = linksIn(meeting.meetingUrl ?? '');
  const offered = running.filter((e) => !e.isPrivate && !e.declined);
  const docTitle = ` ${words(meeting.title ?? '')} `;
  const joined = running.filter((e) => e.joinId !== undefined && meeting.joined?.(e.joinId));
  if (joined.length > 0) return { events: joined, tie: 'call' };
  const linked = running.filter((e) => e.links.some((l) => call.includes(l)));
  if (linked.length > 0) return { events: linked, tie: 'call' };
  const titled = offered.filter((e) => {
    const t = words(e.title);
    return t.length >= MIN_TITLE && docTitle.includes(` ${t} `);
  });
  return titled.length > 0 ? { events: titled, tie: 'title' } : { events: offered, tie: 'hour' };
}

export interface MeetingAttendeesDeps {
  /** The calendar's events running at `at`, or empty when none is connected. */
  eventsAt(at: number, earlyMs: number): Promise<MeetingEvent[]>;
  /** Whether a calendar is connected at all. May be slow to ask. */
  connected(): boolean;
  /** Everything but the hour that says which event a doc's meeting is. */
  describe(docId: string): Omit<MeetingToMatch, 'at'>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface MeetingAttendees {
  /** Whether there is a calendar to ask. With none, no page offers names. */
  connected(): boolean;
  /** The names to offer for the meeting that started at `at` on this doc.
   *  `callOnly` keeps to events tied by the call itself: a title is not enough,
   *  because whoever may edit the doc may retitle it. */
  groups(docId: string, at: number, callOnly?: boolean): Promise<AttendeeGroup[]>;
  /** How many people were invited, when an event is tied to this meeting. An
   *  unrelated event at the same hour says nothing about who is in the room. */
  invited(docId: string, at: number): Promise<number | undefined>;
  /** The names on the event tied to this meeting, to check a name heard in it
   *  against. Empty when only the hour matches. */
  names(docId: string, at: number): Promise<string[]>;
}

export function createMeetingAttendees(deps: MeetingAttendeesDeps): MeetingAttendees {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.error;
  // By minute, so the start of a recording, which reads a moment before the
  // meeting has its own start time, and the menu share one read.
  let link: { until: number; connected: boolean } | null = null;
  const held = tracked(
    'meeting-attendees.held',
    new Map<number, { until: number; events: Promise<MeetingEvent[]> }>(),
  );

  function read(at: number): Promise<MeetingEvent[]> {
    const key = Math.floor(at / 60_000);
    const have = held.get(key);
    if (have && have.until > now()) return have.events;
    held.delete(key);
    const events = deps.eventsAt(at, EARLY_MS).catch(() => {
      held.delete(key);
      log('[meeting-attendees] the calendar could not be read');
      return [];
    });
    held.set(key, { until: now() + CACHE_MS, events });
    const oldest = held.keys().next().value;
    if (held.size > CACHE_MAX && oldest !== undefined) held.delete(oldest);
    return events;
  }

  async function match(docId: string, at: number) {
    let events: MeetingEvent[] = [];
    await raceDeadline(
      read(at).then((e) => {
        events = e;
      }),
      READ_WAIT_MS,
    );
    return matchMeetingEvents(events, { ...deps.describe(docId), at });
  }

  return {
    async groups(docId, at, callOnly = false) {
      const { events, tie } = await match(docId, at);
      if (callOnly && tie !== 'call') return [];
      return events
        .filter((e) => e.names.length > 0)
        .map((e) => ({ title: e.title.slice(0, 120), names: e.names }));
    },
    connected() {
      if (!link || link.until <= now()) {
        link = { until: now() + CONNECTED_MS, connected: deps.connected() };
      }
      return link.connected;
    },
    async names(docId, at) {
      const { events, tie } = await match(docId, at);
      return tie === 'hour' ? [] : events.flatMap((e) => e.names);
    },
    async invited(docId, at) {
      const { events, tie } = await match(docId, at);
      const most = Math.max(0, ...events.map((e) => e.names.length));
      return tie !== 'hour' && most > 0 ? most : undefined;
    },
  };
}
