/**
 * The verbs the broker carries, and the arguments each takes.
 *
 * Every verb is one server action. The agent names the verb and hands its
 * arguments; the server checks them here, checks them again against the
 * verb's policy (`policy.ts`), and only then calls the service with a
 * credential the agent never sees (`google.ts`).
 *
 * The list was read off thirty days of agent calls on the owner's Mac
 * (Gmail search 2,711, Gmail read 581, Gmail draft 120, Gmail send 20,
 * Calendar list 193, Calendar create 91). No agent called a payment tool in
 * that window, so payments carries no verb yet.
 *
 * Adding a verb: a row here, its policy fields in `POLICY_FIELDS`, and its
 * call in a transport. A verb with no stored policy is refused, so a new row
 * does nothing until the owner turns it on.
 */

export const BROKER_VERBS = [
  'gmail.search_threads',
  'gmail.get_thread',
  'gmail.create_draft',
  'gmail.send_message',
  'calendar.list_events',
  'calendar.create_event',
] as const;

export type BrokerVerb = (typeof BROKER_VERBS)[number];
export type BrokerService = 'gmail' | 'calendar';

export const isBrokerVerb = (v: unknown): v is BrokerVerb =>
  typeof v === 'string' && (BROKER_VERBS as readonly string[]).includes(v);

export const serviceOf = (verb: BrokerVerb): BrokerService =>
  verb.startsWith('gmail.') ? 'gmail' : 'calendar';

/** The policy fields a verb takes beyond `enabled` and `perHour`. */
export const POLICY_FIELDS: Record<
  BrokerVerb,
  readonly ('maxResults' | 'recipients' | 'calendars' | 'maxDays')[]
> = {
  'gmail.search_threads': ['maxResults'],
  'gmail.get_thread': [],
  'gmail.create_draft': ['recipients'],
  'gmail.send_message': ['recipients'],
  'calendar.list_events': ['calendars', 'maxResults', 'maxDays'],
  'calendar.create_event': ['calendars', 'recipients'],
};

export const MAX_RESULTS_CAP = 100;
const MAX_QUERY = 500;
const MAX_SUBJECT = 300;
const MAX_BODY = 20_000;
const MAX_RECIPIENTS = 50;
const MAX_CALENDAR_ID = 200;
const GMAIL_ID = /^[A-Za-z0-9]{1,64}$/;
/** One plain address, no display name, nothing a header could split on. */
export const ADDRESS = /^[^\s@<>,;:"()[\]\\]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them
const LINE_BREAK_OR_CONTROL = /[\u0000-\u001f\u007f]/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export interface MessageArgs {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  threadId?: string;
}

export type BrokerArgs =
  | { verb: 'gmail.search_threads'; query: string; maxResults?: number }
  | { verb: 'gmail.get_thread'; threadId: string }
  | ({ verb: 'gmail.create_draft' | 'gmail.send_message' } & MessageArgs)
  | {
      verb: 'calendar.list_events';
      calendarId: string;
      timeMin: string;
      timeMax: string;
      maxResults?: number;
    }
  | {
      verb: 'calendar.create_event';
      calendarId: string;
      summary: string;
      start: string;
      end: string;
      description?: string;
      location?: string;
      attendees: string[];
    };

export type ParsedArgs = { ok: true; args: BrokerArgs } | { ok: false; reason: string };

const ARG_KEYS: Record<BrokerVerb, readonly string[]> = {
  'gmail.search_threads': ['query', 'maxResults'],
  'gmail.get_thread': ['threadId'],
  'gmail.create_draft': ['to', 'cc', 'subject', 'body', 'threadId'],
  'gmail.send_message': ['to', 'cc', 'subject', 'body', 'threadId'],
  'calendar.list_events': ['calendarId', 'timeMin', 'timeMax', 'maxResults'],
  'calendar.create_event': [
    'calendarId',
    'summary',
    'start',
    'end',
    'description',
    'location',
    'attendees',
  ],
};

class Refused extends Error {}

function text(a: Record<string, unknown>, key: string, max: number, oneLine: boolean): string {
  const v = a[key];
  if (typeof v !== 'string' || v.trim() === '' || v.length > max) throw new Refused(key);
  if (oneLine && LINE_BREAK_OR_CONTROL.test(v)) throw new Refused(key);
  return v;
}

function optionalText(
  a: Record<string, unknown>,
  key: string,
  max: number,
  oneLine: boolean,
): string | undefined {
  return a[key] === undefined ? undefined : text(a, key, max, oneLine);
}

function addresses(a: Record<string, unknown>, key: string, required: boolean): string[] {
  const v = a[key];
  if (v === undefined && !required) return [];
  if (!Array.isArray(v) || v.length > MAX_RECIPIENTS || (required && v.length === 0)) {
    throw new Refused(key);
  }
  return v.map((x) => {
    if (typeof x !== 'string' || !ADDRESS.test(x)) throw new Refused(key);
    return x.toLowerCase();
  });
}

function count(a: Record<string, unknown>, key: string): number | undefined {
  const v = a[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_RESULTS_CAP) {
    throw new Refused(key);
  }
  return v;
}

function time(a: Record<string, unknown>, key: string): string {
  const v = text(a, key, 40, true);
  if (!ISO_TIME.test(v) || Number.isNaN(Date.parse(v))) throw new Refused(key);
  return v;
}

function gmailId(a: Record<string, unknown>, key: string, required: boolean): string | undefined {
  const v = a[key];
  if (v === undefined && !required) return undefined;
  if (typeof v !== 'string' || !GMAIL_ID.test(v)) throw new Refused(key);
  return v;
}

/** The verb's arguments, each checked, or the first field that failed. */
export function parseArgs(verb: BrokerVerb, raw: unknown): ParsedArgs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'args must be an object' };
  }
  const a = raw as Record<string, unknown>;
  const unknownKey = Object.keys(a).find((k) => !ARG_KEYS[verb].includes(k));
  if (unknownKey) return { ok: false, reason: `unknown argument: ${unknownKey.slice(0, 40)}` };
  try {
    return { ok: true, args: build(verb, a) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: `bad argument: ${e.message}` };
    throw e;
  }
}

function build(verb: BrokerVerb, a: Record<string, unknown>): BrokerArgs {
  switch (verb) {
    case 'gmail.search_threads': {
      const maxResults = count(a, 'maxResults');
      return {
        verb,
        query: text(a, 'query', MAX_QUERY, true),
        ...(maxResults ? { maxResults } : {}),
      };
    }
    case 'gmail.get_thread':
      return { verb, threadId: gmailId(a, 'threadId', true) ?? '' };
    case 'gmail.create_draft':
    case 'gmail.send_message': {
      const threadId = gmailId(a, 'threadId', false);
      return {
        verb,
        to: addresses(a, 'to', true),
        cc: addresses(a, 'cc', false),
        subject: text(a, 'subject', MAX_SUBJECT, true),
        body: text(a, 'body', MAX_BODY, false),
        ...(threadId ? { threadId } : {}),
      };
    }
    case 'calendar.list_events': {
      const timeMin = time(a, 'timeMin');
      const timeMax = time(a, 'timeMax');
      if (Date.parse(timeMax) <= Date.parse(timeMin)) throw new Refused('timeMax');
      const maxResults = count(a, 'maxResults');
      return {
        verb,
        calendarId: text(a, 'calendarId', MAX_CALENDAR_ID, true),
        timeMin,
        timeMax,
        ...(maxResults ? { maxResults } : {}),
      };
    }
    case 'calendar.create_event': {
      const start = time(a, 'start');
      const end = time(a, 'end');
      if (Date.parse(end) <= Date.parse(start)) throw new Refused('end');
      const description = optionalText(a, 'description', 5_000, false);
      const location = optionalText(a, 'location', MAX_SUBJECT, true);
      return {
        verb,
        calendarId: text(a, 'calendarId', MAX_CALENDAR_ID, true),
        summary: text(a, 'summary', MAX_SUBJECT, true),
        start,
        end,
        ...(description ? { description } : {}),
        ...(location ? { location } : {}),
        attendees: addresses(a, 'attendees', false),
      };
    }
  }
}
