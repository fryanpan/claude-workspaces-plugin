/**
 * A verb's policy: what the owner allows an agent to do with it, and the
 * check a call must pass before the service is reached.
 *
 * The service side has no rules of its own for these verbs (a Google grant
 * that can send mail can send it to anyone), so this check is the only one.
 * It runs after the arguments parsed (`catalog.ts`) and before the
 * credential is read.
 *
 *  - `enabled` false refuses every call.
 *  - `perHour` caps the calls that reached the service in the last hour,
 *    counted per board for walled leads; agents with their own `at1` share
 *    one count.
 *  - `maxResults` caps a read; a call asking for more is refused, and a call
 *    asking for none gets the cap.
 *  - `recipients` lists the addresses (`alice@harborlight.test`) and
 *    domains (`@harborlight.test`) mail or an invitation may go to. Every
 *    To, Cc and attendee must match one. An empty list allows none.
 *  - `calendars` lists the calendar ids a calendar verb may touch.
 *  - `maxDays` caps a calendar read's window.
 *  - `boards` names the boards whose walled lead may call the verb, through
 *    its board socket session (`routes/broker.ts`). A policy with `boards`
 *    answers those leads only; one without answers only agents on this
 *    machine holding their own `at1`. So turning a verb on for one board
 *    never turns it on for another, nor for every agent outside a wall.
 *
 * The Gmail read verbs have no scope beyond the results cap: once on,
 * `gmail.search_threads` and `gmail.get_thread` reach the whole mailbox,
 * as the owner's own Gmail search does. Turning them on is that decision.
 */
import {
  ADDRESS,
  type BrokerArgs,
  type BrokerVerb,
  MAX_RESULTS_CAP,
  POLICY_FIELDS,
} from './catalog.ts';

export interface VerbPolicy {
  enabled: boolean;
  perHour: number;
  maxResults?: number;
  recipients?: string[];
  calendars?: string[];
  maxDays?: number;
  boards?: string[];
}

export const MAX_PER_HOUR = 500;
const MAX_LIST = 200;
const MAX_CALENDARS = 20;
const DOMAIN = /^@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const CALENDAR_ID = /^[A-Za-z0-9._@#+-]{1,200}$/;
const BOARD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_BOARDS = 50;

export type ParsedPolicy = { ok: true; policy: VerbPolicy } | { ok: false; reason: string };

const isInt = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/** The owner's policy for a verb, each field checked; an unknown field, or
 *  one the verb does not take, is refused rather than ignored. */
export function parsePolicy(verb: BrokerVerb, raw: unknown): ParsedPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'policy must be an object' };
  }
  const p = raw as Record<string, unknown>;
  const allowed = new Set<string>(['enabled', 'perHour', 'boards', ...POLICY_FIELDS[verb]]);
  const extra = Object.keys(p).find((k) => !allowed.has(k));
  if (extra) return { ok: false, reason: `${verb} takes no ${extra.slice(0, 40)}` };
  if (typeof p.enabled !== 'boolean') return { ok: false, reason: 'enabled must be true or false' };
  if (!isInt(p.perHour, 1, MAX_PER_HOUR)) {
    return { ok: false, reason: `perHour must be 1 to ${MAX_PER_HOUR}` };
  }
  const policy: VerbPolicy = { enabled: p.enabled, perHour: p.perHour };
  if (p.maxResults !== undefined) {
    if (!isInt(p.maxResults, 1, MAX_RESULTS_CAP)) {
      return { ok: false, reason: `maxResults must be 1 to ${MAX_RESULTS_CAP}` };
    }
    policy.maxResults = p.maxResults;
  }
  if (p.maxDays !== undefined) {
    if (!isInt(p.maxDays, 1, 366)) return { ok: false, reason: 'maxDays must be 1 to 366' };
    policy.maxDays = p.maxDays;
  }
  if (p.recipients !== undefined) {
    const r = p.recipients;
    if (
      !Array.isArray(r) ||
      r.length > MAX_LIST ||
      r.some((x) => typeof x !== 'string' || !(ADDRESS.test(x) || DOMAIN.test(x)))
    ) {
      return { ok: false, reason: 'recipients must be addresses or @domains' };
    }
    policy.recipients = (r as string[]).map((x) => x.toLowerCase());
  }
  if (p.calendars !== undefined) {
    const c = p.calendars;
    if (
      !Array.isArray(c) ||
      c.length > MAX_CALENDARS ||
      c.some((x) => typeof x !== 'string' || !CALENDAR_ID.test(x))
    ) {
      return { ok: false, reason: 'calendars must be calendar ids' };
    }
    policy.calendars = c as string[];
  }
  if (p.boards !== undefined) {
    const b = p.boards;
    if (
      !Array.isArray(b) ||
      b.length > MAX_BOARDS ||
      b.some((x) => typeof x !== 'string' || !BOARD_ID.test(x))
    ) {
      return { ok: false, reason: 'boards must be board ids' };
    }
    policy.boards = [...new Set(b as string[])];
  }
  if (POLICY_FIELDS[verb].includes('calendars') && policy.enabled && !policy.calendars?.length) {
    return { ok: false, reason: `${verb} needs at least one calendar` };
  }
  return { ok: true, policy };
}

const recipientAllowed = (list: readonly string[], address: string): boolean => {
  const a = address.toLowerCase();
  return list.some((entry) => (entry.startsWith('@') ? a.endsWith(entry) : a === entry));
};

export type PolicyVerdict =
  | { ok: true; args: BrokerArgs }
  | { ok: false; error: 'verb-off' | 'outside-policy'; reason: string };

/**
 * Whether these arguments fall inside the policy, for a caller on `board`
 * (a walled lead's board) or `null` (an agent on this machine with its own
 * `at1`). On a pass, the arguments the service is called with: a read with
 * no `maxResults` gets the policy's. The hourly cap is the caller's
 * (`broker.ts`), since it needs the clock.
 */
export function checkPolicy(
  policy: VerbPolicy,
  args: BrokerArgs,
  board: string | null,
): PolicyVerdict {
  if (!policy.enabled) return { ok: false, error: 'verb-off', reason: `${args.verb} is off` };
  const outside = (reason: string): PolicyVerdict => ({
    ok: false,
    error: 'outside-policy',
    reason,
  });
  if (board !== null && !(policy.boards ?? []).includes(board)) {
    return outside('this board is not in the policy');
  }
  if (board === null && policy.boards !== undefined) {
    return outside("this verb answers only the policy's boards");
  }
  switch (args.verb) {
    case 'gmail.search_threads':
    case 'calendar.list_events': {
      const cap = policy.maxResults ?? 25;
      if ((args.maxResults ?? 0) > cap) return outside(`maxResults is at most ${cap}`);
      if (args.verb === 'calendar.list_events') {
        if (!(policy.calendars ?? []).includes(args.calendarId)) {
          return outside('that calendar is not in the policy');
        }
        const days = (Date.parse(args.timeMax) - Date.parse(args.timeMin)) / 86_400_000;
        if (days > (policy.maxDays ?? 31))
          return outside(`the window is at most ${policy.maxDays ?? 31} days`);
      }
      return { ok: true, args: { ...args, maxResults: args.maxResults ?? cap } };
    }
    case 'gmail.get_thread':
      return { ok: true, args };
    case 'gmail.create_draft':
    case 'gmail.send_message': {
      const list = policy.recipients ?? [];
      const bad = [...args.to, ...args.cc].filter((x) => !recipientAllowed(list, x));
      if (bad.length) return outside(`${bad.length} recipient(s) are not in the policy`);
      return { ok: true, args };
    }
    case 'calendar.create_event': {
      if (!(policy.calendars ?? []).includes(args.calendarId)) {
        return outside('that calendar is not in the policy');
      }
      const bad = args.attendees.filter((x) => !recipientAllowed(policy.recipients ?? [], x));
      if (bad.length) return outside(`${bad.length} attendee(s) are not in the policy`);
      return { ok: true, args };
    }
  }
}
