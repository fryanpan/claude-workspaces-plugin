/** A board's side of a sign-in service that is down (`auth/signin-broker-page.ts`). */
import { describe, expect, it } from 'bun:test';
import { BROKER_DOWN, brokerAnswers, brokerNotice } from '../src/auth/signin-broker-page.ts';

const ORIGIN = 'https://signin.harborlight.test';
const answers = (res: () => Promise<Response>) => brokerAnswers(ORIGIN, { fetch: res });

describe('brokerAnswers', () => {
  it('asks the health route, and only a 200 is a yes', async () => {
    const asked: string[] = [];
    const ok = await brokerAnswers(ORIGIN, {
      fetch: async (url) => {
        asked.push(url);
        return new Response('ok');
      },
    });
    expect(ok).toBe(true);
    expect(asked).toEqual([`${ORIGIN}/health`]);
    expect(await answers(async () => new Response('', { status: 503 }))).toBe(false);
    expect(await answers(async () => Response.redirect('https://saltmarsh.test/', 302))).toBe(
      false,
    );
  });

  it('an unreachable or hanging service is a no, never a throw', async () => {
    expect(await answers(() => Promise.reject(new Error('unreachable')))).toBe(false);
    const hangs = await brokerAnswers(ORIGIN, {
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    expect(hangs).toBe(false);
  });
});

describe('brokerNotice', () => {
  const notice = (error: string, passwords = false) =>
    brokerNotice(new URLSearchParams({ error }), passwords);

  it('says Google sign-in is down, and offers the password only where there is one', () => {
    expect(notice(BROKER_DOWN)).toContain('not working right now');
    expect(notice(BROKER_DOWN)).not.toContain('password');
    expect(notice(BROKER_DOWN, true)).toContain('password');
  });

  it('has a line for any other failure, and never repeats the query', () => {
    expect(notice('access_denied')).toContain('cancelled');
    expect(notice('<img src=x>')).toContain('did not finish');
    expect(notice('<img src=x>')).not.toContain('<img');
    expect(notice('constructor')).toContain('did not finish');
    expect(brokerNotice(new URLSearchParams(), false)).toBe('');
  });
});
