/**
 * The broker's Google transport over a fake fetch and a fake Keychain: the
 * request each verb makes, the answer it builds, and that an error carries
 * no body. Nothing here reaches Google.
 */
import { describe, expect, it } from 'bun:test';
import { SECRET_ACCOUNT, storedSecretService } from '@claude-workspaces/core/secret-name';
import { GOOGLE_CARD_NAMES, brokerGoogleFetch, googleTransport } from '../src/broker/google.ts';
import type { SendKeychain } from '../src/inbox/send-keychain.ts';

const ALICE = ['alice', 'harborlight.test'].join('@');
const ACCESS = 'fake-access-token-riverbend-0001';

function keychain(present: boolean): SendKeychain {
  const name = (service: string) =>
    GOOGLE_CARD_NAMES.find((n) => storedSecretService(n) === service);
  return {
    has: (service, account) => present && account === SECRET_ACCOUNT && !!name(service),
    read: (service, account) => {
      const n = name(service);
      return present && account === SECRET_ACCOUNT && n
        ? Buffer.from(`fake-${n}-value`).toString('base64')
        : null;
    },
  };
}

function google(answer: (url: string) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return Response.json({ access_token: ACCESS, expires_in: 3600 });
    }
    return answer(url);
  };
  return { calls, transport: googleTransport({ keychain: keychain(true), fetch }) };
}

describe('googleTransport', () => {
  it('is not ready without the three card values, and makes no call then', async () => {
    let fetched = 0;
    const t = googleTransport({
      keychain: keychain(false),
      fetch: async () => {
        fetched += 1;
        return Response.json({});
      },
    });
    expect(t.ready('gmail')).toBe(false);
    const out = await t.perform({ verb: 'gmail.get_thread', threadId: 'abc' });
    expect(out).toEqual({ ok: false, error: 'gmail.get_thread: sign-in refused' });
    expect(fetched).toBe(0);
  });

  it('sends a message as a plain RFC 5322 body with the access token, and answers its ids', async () => {
    const { calls, transport } = google(() =>
      Response.json({ id: 'm1', threadId: 't1', labelIds: ['SENT'] }),
    );
    const out = await transport.perform({
      verb: 'gmail.send_message',
      to: [ALICE],
      cc: [],
      subject: 'Riverbend',
      body: 'Line one\nLine two',
    });
    expect(out).toEqual({ ok: true, result: { messageId: 'm1', threadId: 't1' } });
    const send = calls.at(-1);
    expect(send?.url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    expect(new Headers(send?.init.headers).get('authorization')).toBe(`Bearer ${ACCESS}`);
    const raw = JSON.parse(String(send?.init.body)).raw as string;
    const message = Buffer.from(raw, 'base64url').toString('utf8');
    expect(message).toContain(`To: ${ALICE}\r\n`);
    expect(message).toContain('Subject: Riverbend\r\n');
    expect(transport.secrets()).toContain(ACCESS);
  });

  it('sends calendar invitations only when the event has attendees', async () => {
    const { calls, transport } = google(() =>
      Response.json({ id: 'e1', summary: 'Review', start: { dateTime: '2026-12-10T10:00:00Z' } }),
    );
    const event = {
      verb: 'calendar.create_event' as const,
      calendarId: 'team@harborlight.test',
      summary: 'Review',
      start: '2026-12-10T10:00:00Z',
      end: '2026-12-10T11:00:00Z',
    };
    await transport.perform({ ...event, attendees: [] });
    expect(calls.at(-1)?.url).toEndWith(
      '/calendars/team%40harborlight.test/events?sendUpdates=none',
    );
    const out = await transport.perform({ ...event, attendees: [ALICE] });
    expect(calls.at(-1)?.url).toEndWith('?sendUpdates=all');
    expect(out).toMatchObject({ ok: true, result: { id: 'e1', start: '2026-12-10T10:00:00Z' } });
  });

  it('reads the owner’s own events whole for the server, and throws only a status', async () => {
    let status = 200;
    const { calls, transport } = google(() =>
      Response.json(
        { items: [{ summary: 'Saltmarsh', attendees: [{ displayName: 'Alice' }] }] },
        { status },
      ),
    );
    const window = ['2026-12-18T10:00:00.000Z', '2026-12-18T10:10:00.000Z'] as const;
    expect(await transport.eventsBetween(...window)).toEqual([
      { summary: 'Saltmarsh', attendees: [{ displayName: 'Alice' }] },
    ]);
    const url = new URL(calls.at(-1)?.url ?? '');
    expect(url.pathname).toEndWith('/calendars/primary/events');
    expect([url.searchParams.get('timeMin'), url.searchParams.get('timeMax')]).toEqual([...window]);
    status = 403;
    await expect(transport.eventsBetween(...window)).rejects.toThrow('calendar: 403');
  });

  it('names only the verb and status when Google refuses, whatever the body says', async () => {
    const { transport } = google(() => new Response(`echo Bearer ${ACCESS}`, { status: 401 }));
    const out = await transport.perform({
      verb: 'gmail.search_threads',
      query: 'q',
      maxResults: 5,
    });
    expect(out).toEqual({ ok: false, error: 'gmail.search_threads: 401' });
  });

  it('files a reply in its thread with In-Reply-To and References from the newest message', async () => {
    const { calls, transport } = google((url) =>
      url.includes('/threads/abc123?format=metadata')
        ? Response.json({
            messages: [
              {
                payload: {
                  headers: [
                    { name: 'Message-ID', value: '<m2@harborlight.test>' },
                    { name: 'References', value: '<m1@harborlight.test> not-an-id' },
                  ],
                },
              },
            ],
          })
        : Response.json({ id: 'd1' }),
    );
    const out = await transport.perform({
      verb: 'gmail.create_draft',
      to: [ALICE],
      cc: [],
      subject: 'Re: Riverbend',
      body: 'Yes',
      threadId: 'abc123',
    });
    expect(out).toEqual({ ok: true, result: { draftId: 'd1' } });
    const sent = JSON.parse(String(calls.at(-1)?.init.body)) as {
      message: { raw: string; threadId: string };
    };
    expect(sent.message.threadId).toBe('abc123');
    const message = Buffer.from(sent.message.raw, 'base64url').toString('utf8');
    expect(message).toContain('In-Reply-To: <m2@harborlight.test>\r\n');
    expect(message).toContain('References: <m1@harborlight.test> <m2@harborlight.test>\r\n');
  });

  it('keeps a replaced access token until ten minutes past its expiry, so a late echo is still scrubbed', async () => {
    let clock = 0;
    let minted = 0;
    const t = googleTransport({
      keychain: keychain(true),
      now: () => clock,
      fetch: async (url) => {
        if (url.startsWith('https://oauth2.googleapis.com/token')) {
          minted += 1;
          return Response.json({
            access_token: `fake-access-token-${minted}-riverbend`,
            expires_in: 120,
          });
        }
        return Response.json({ threads: [] });
      },
    });
    await t.perform({ verb: 'gmail.search_threads', query: 'q', maxResults: 5 });
    // The first token (120s) is replaced at 90s, inside its last minute.
    clock = 90_000;
    await t.perform({ verb: 'gmail.search_threads', query: 'q', maxResults: 5 });
    expect(minted).toBe(2);
    expect(t.secrets()).toEqual(
      expect.arrayContaining(['fake-access-token-1-riverbend', 'fake-access-token-2-riverbend']),
    );
    // Ten minutes past the first token's expiry it is dropped; the second is not.
    clock = 120_000 + 600_000 + 1;
    expect(t.secrets()).not.toContain('fake-access-token-1-riverbend');
    expect(t.secrets()).toContain('fake-access-token-2-riverbend');
  });

  it('the broker fetch reaches only the Gmail, Calendar and token URLs', async () => {
    const reached: string[] = [];
    const f = brokerGoogleFetch(async (url) => {
      reached.push(url);
      return Response.json({});
    });
    const ok = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
    await f(ok, {});
    for (const bad of [
      'https://www.googleapis.com/drive/v3/files',
      'https://gmail.googleapis.com/gmail/v1/users/someone/messages',
      'https://oauth2.googleapis.com/tokeninfo',
      'https://gmail.googleapis.com/gmail/v1/users/me/../../other',
    ]) {
      await expect(f(bad, {})).rejects.toThrow('outside the Google prefixes');
    }
    expect(reached).toEqual([ok]);
  });
});
