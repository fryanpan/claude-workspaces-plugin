/**
 * The broker's Gmail and Calendar calls, with the owner's Google grant.
 *
 * The credential is three values on the secret card, in the Keychain
 * (`inbox/send-keychain.ts` reads the card): `broker-google-client-id`,
 * `broker-google-client-secret` and `broker-google-refresh-token`, a grant
 * of the Gmail and Calendar scopes the verbs need. They are read here and
 * nowhere else; the access token minted from them is held in memory until
 * it expires.
 *
 * What leaves this module is built field by field from Google's answer, so
 * no header and no raw body reaches a caller. An error names the verb and
 * the HTTP status only: a body from Google can echo the request. `secrets`
 * hands the broker every credential value in memory, so it can make sure
 * none is in what it returns or logs (`broker.ts`).
 */
import { type SendKeychain, cardHas, cardRead } from '../inbox/send-keychain.ts';
import { configuredHostFetch } from '../outbound-fetch.ts';
import type { BrokerArgs, BrokerService, MessageArgs } from './catalog.ts';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type BrokerOutcome = { ok: true; result: unknown } | { ok: false; error: string };

/** The seam tests replace: no test reaches Google. */
export interface BrokerTransport {
  ready(service: BrokerService): boolean;
  perform(args: BrokerArgs): Promise<BrokerOutcome>;
  /** Every credential value this transport holds in memory right now. */
  secrets(): string[];
}

export const GOOGLE_CARD_NAMES = [
  'broker-google-client-id',
  'broker-google-client-secret',
  'broker-google-refresh-token',
] as const;

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars';
const MAX_BODY_TEXT = 20_000;

interface Header {
  name?: unknown;
  value?: unknown;
}
interface Part {
  mimeType?: unknown;
  body?: { data?: unknown };
  parts?: Part[];
  headers?: Header[];
}
interface GmailMessage {
  id?: unknown;
  snippet?: unknown;
  internalDate?: unknown;
  payload?: Part;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const header = (m: GmailMessage, name: string): string =>
  str(m.payload?.headers?.find((h) => str(h.name).toLowerCase() === name.toLowerCase())?.value);

/** The first text/plain part, decoded and clipped. */
function plainText(part: Part | undefined): string {
  if (!part) return '';
  if (str(part.mimeType) === 'text/plain' && typeof part.body?.data === 'string') {
    return Buffer.from(part.body.data, 'base64url').toString('utf8').slice(0, MAX_BODY_TEXT);
  }
  for (const p of part.parts ?? []) {
    const t = plainText(p);
    if (t) return t;
  }
  return '';
}

/** A one-line header value: ASCII as is, anything else RFC 2047-encoded. */
function headerValue(v: string): string {
  const flat = v.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
  return /^[\x20-\x7e]*$/.test(flat) ? flat : `=?UTF-8?B?${Buffer.from(flat).toString('base64')}?=`;
}

/** RFC 5322 msg-id, without the obsolete forms. */
const MSG_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>$/;
const MAX_REFERENCES = 20;
/** How long an access token is still searched for after it expired: no
 *  answer to a request made with it arrives later than this. */
const HELD_PAST_EXPIRY_MS = 10 * 60_000;

/** The only URLs the broker's fetch reaches: one ending in `/` is a
 *  prefix, any other is the whole URL. Kept here rather than in the
 *  shared vendor list, so no other caller gains Google's API hosts. */
export const BROKER_GOOGLE_URL_PREFIXES = [
  'https://oauth2.googleapis.com/token',
  'https://gmail.googleapis.com/gmail/v1/users/me/',
  'https://www.googleapis.com/calendar/v3/calendars/',
] as const;

/** A fetch that refuses any URL outside `BROKER_GOOGLE_URL_PREFIXES`, over
 *  `configuredHostFetch` (no redirect followed). */
export function brokerGoogleFetch(
  inner: FetchLike = configuredHostFetch(
    BROKER_GOOGLE_URL_PREFIXES.map((p) => new URL(p).origin),
  ) as FetchLike,
): FetchLike {
  return (url, init) => {
    const href = new URL(url).href;
    if (
      !BROKER_GOOGLE_URL_PREFIXES.some((p) => (p.endsWith('/') ? href.startsWith(p) : href === p))
    ) {
      return Promise.reject(new Error('broker: URL outside the Google prefixes'));
    }
    return inner(href, init);
  };
}

/** The headers that file a message in an existing thread: Gmail needs
 *  `In-Reply-To` and `References` as well as the thread id. */
export interface ReplyHeaders {
  inReplyTo: string;
  references: string[];
}

/** The reply headers for a thread's newest message, or null when it carries
 *  no usable Message-ID. */
export function replyHeaders(messageId: string, references: string): ReplyHeaders | null {
  const id = messageId.trim();
  if (!MSG_ID.test(id)) return null;
  const refs = references
    .split(/\s+/)
    .filter((r) => MSG_ID.test(r))
    .slice(-(MAX_REFERENCES - 1));
  if (!refs.includes(id)) refs.push(id);
  return { inReplyTo: id, references: refs };
}

/** The raw RFC 5322 message, base64url-encoded as Gmail takes it. */
export function buildMessage(m: MessageArgs, reply: ReplyHeaders | null = null): string {
  const body = Buffer.from(m.body.replace(/\r?\n/g, '\r\n'), 'utf8')
    .toString('base64')
    .replace(/.{76}/g, '$&\r\n');
  const lines = [
    `To: ${m.to.join(', ')}`,
    ...(m.cc.length ? [`Cc: ${m.cc.join(', ')}`] : []),
    `Subject: ${headerValue(m.subject)}`,
    ...(reply
      ? [`In-Reply-To: ${reply.inReplyTo}`, `References: ${reply.references.join(' ')}`]
      : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

export function googleTransport(deps: {
  keychain: SendKeychain;
  fetch: FetchLike;
  now?: () => number;
}): BrokerTransport & {
  /** The owner's own events running in a window, whole, for the server's use
   *  (`meeting-attendees.ts`). Not a broker verb: no agent tool
   *  calls it, and its one route refuses a caller that names an agent. */
  eventsBetween(fromIso: string, toIso: string): Promise<unknown[]>;
} {
  const now = deps.now ?? Date.now;
  let token: { value: string; until: number } | null = null;
  /** The card values as last read, and every access token minted that has
   *  not been expired for `HELD_PAST_EXPIRY_MS`. */
  let creds: string[] = [];
  let tokens: Array<{ value: string; until: number }> = [];

  async function accessToken(): Promise<string | null> {
    if (token && token.until > now()) return token.value;
    const [clientId, clientSecret, refreshToken] = GOOGLE_CARD_NAMES.map((n) =>
      cardRead(deps.keychain, n),
    );
    if (!clientId || !clientSecret || !refreshToken) return null;
    creds = [clientId, clientSecret, refreshToken];
    const res = await deps.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof data.access_token !== 'string') return null;
    const life = typeof data.expires_in === 'number' ? data.expires_in : 600;
    token = { value: data.access_token, until: now() + Math.max(0, life - 60) * 1000 };
    tokens.push({ value: data.access_token, until: now() + life * 1000 });
    return token.value;
  }

  async function call(
    verb: string,
    url: string,
    init: RequestInit = {},
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const access = await accessToken();
    if (!access) return { ok: false, error: `${verb}: sign-in refused` };
    const res = await deps.fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${access}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, error: `${verb}: ${res.status}` };
    }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return data && typeof data === 'object'
      ? { ok: true, data }
      : { ok: false, error: `${verb}: unreadable` };
  }

  async function perform(a: BrokerArgs): Promise<BrokerOutcome> {
    switch (a.verb) {
      case 'gmail.search_threads': {
        const q = new URLSearchParams({ q: a.query, maxResults: String(a.maxResults ?? 25) });
        const r = await call(a.verb, `${GMAIL}/threads?${q}`);
        if (!r.ok) return r;
        const threads = Array.isArray(r.data.threads) ? r.data.threads : [];
        return {
          ok: true,
          result: {
            threads: threads.map((t: Record<string, unknown>) => ({
              id: str(t.id),
              snippet: str(t.snippet),
            })),
          },
        };
      }
      case 'gmail.get_thread': {
        const r = await call(a.verb, `${GMAIL}/threads/${a.threadId}?format=full`);
        if (!r.ok) return r;
        const messages = (Array.isArray(r.data.messages) ? r.data.messages : []) as GmailMessage[];
        return {
          ok: true,
          result: {
            id: a.threadId,
            messages: messages.map((m) => ({
              id: str(m.id),
              from: header(m, 'From'),
              to: header(m, 'To'),
              cc: header(m, 'Cc'),
              subject: header(m, 'Subject'),
              date: header(m, 'Date'),
              text: plainText(m.payload) || str(m.snippet),
            })),
          },
        };
      }
      case 'gmail.create_draft':
      case 'gmail.send_message': {
        let reply: ReplyHeaders | null = null;
        if (a.threadId) {
          const params = ['Message-ID', 'References'].map((h) => `metadataHeaders=${h}`).join('&');
          const t = await call(a.verb, `${GMAIL}/threads/${a.threadId}?format=metadata&${params}`);
          if (!t.ok) return t;
          const messages = (
            Array.isArray(t.data.messages) ? t.data.messages : []
          ) as GmailMessage[];
          const last = messages.at(-1);
          reply = last
            ? replyHeaders(header(last, 'Message-ID'), header(last, 'References'))
            : null;
          if (!reply) return { ok: false, error: `${a.verb}: thread has no message to reply to` };
        }
        const raw = buildMessage(a, reply);
        const message = { raw, ...(a.threadId ? { threadId: a.threadId } : {}) };
        const draft = a.verb === 'gmail.create_draft';
        const r = await call(a.verb, draft ? `${GMAIL}/drafts` : `${GMAIL}/messages/send`, {
          method: 'POST',
          body: JSON.stringify(draft ? { message } : message),
        });
        if (!r.ok) return r;
        return {
          ok: true,
          result: draft
            ? { draftId: str(r.data.id) }
            : { messageId: str(r.data.id), threadId: str(r.data.threadId) },
        };
      }
      case 'calendar.list_events': {
        const q = new URLSearchParams({
          timeMin: a.timeMin,
          timeMax: a.timeMax,
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: String(a.maxResults ?? 25),
        });
        const r = await call(a.verb, `${CALENDAR}/${encodeURIComponent(a.calendarId)}/events?${q}`);
        if (!r.ok) return r;
        const items = (Array.isArray(r.data.items) ? r.data.items : []) as Record<
          string,
          unknown
        >[];
        return { ok: true, result: { events: items.map(eventView) } };
      }
      case 'calendar.create_event': {
        const sendUpdates = a.attendees.length ? 'all' : 'none';
        const r = await call(
          a.verb,
          `${CALENDAR}/${encodeURIComponent(a.calendarId)}/events?sendUpdates=${sendUpdates}`,
          {
            method: 'POST',
            body: JSON.stringify({
              summary: a.summary,
              start: { dateTime: a.start },
              end: { dateTime: a.end },
              ...(a.description ? { description: a.description } : {}),
              ...(a.location ? { location: a.location } : {}),
              attendees: a.attendees.map((email) => ({ email })),
            }),
          },
        );
        if (!r.ok) return r;
        return { ok: true, result: eventView(r.data) };
      }
    }
  }

  return {
    ready: () => GOOGLE_CARD_NAMES.every((n) => cardHas(deps.keychain, n)),
    perform: async (a) => {
      try {
        return await perform(a);
      } catch {
        return { ok: false, error: `${a.verb}: network` };
      }
    },
    eventsBetween: async (fromIso, toIso) => {
      const q = new URLSearchParams({
        timeMin: fromIso,
        timeMax: toIso,
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '25',
      });
      const r = await call('calendar', `${CALENDAR}/primary/events?${q}`);
      if (!r.ok) throw new Error(r.error);
      return Array.isArray(r.data.items) ? r.data.items : [];
    },
    secrets: () => {
      tokens = tokens.filter((t) => t.until + HELD_PAST_EXPIRY_MS > now());
      return [...creds, ...tokens.map((t) => t.value)];
    },
  };
}

function eventView(e: Record<string, unknown>) {
  const when = (v: unknown) => {
    const t = (v ?? {}) as Record<string, unknown>;
    return str(t.dateTime) || str(t.date);
  };
  const attendees = Array.isArray(e.attendees) ? (e.attendees as Record<string, unknown>[]) : [];
  return {
    id: str(e.id),
    summary: str(e.summary),
    start: when(e.start),
    end: when(e.end),
    location: str(e.location),
    attendees: attendees.map((x) => str(x.email)).filter(Boolean),
    htmlLink: str(e.htmlLink),
  };
}
