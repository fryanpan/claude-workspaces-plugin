/**
 * What a board does when the shared sign-in service (`signin-broker-client.ts`)
 * cannot finish a sign-in: ask whether it answers before a browser is sent
 * there, and say something useful on the sign-in page when it does not.
 *
 * Without this a person would leave the board for another host's error page
 * with no way back. Sessions and passwords never touch the service, so both
 * keep working while it is down.
 */
import { configuredHostFetch } from '../outbound-fetch.ts';
import { BROKER_PATHS } from './signin-broker-client.ts';

/** The `?error=` the page is opened with when the service does not answer. */
export const BROKER_DOWN = 'google_unavailable';

const HEALTH_TIMEOUT_MS = 3_000;

/** Does the service at `origin` answer? Never throws. */
export async function brokerAnswers(
  origin: string,
  opts: {
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
    timeoutMs?: number;
  } = {},
): Promise<boolean> {
  const send = opts.fetch ?? configuredHostFetch([origin]);
  try {
    const res = await send(`${origin}${BROKER_PATHS.health}`, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? HEALTH_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

/** Better Auth's and the service's error codes worth a sentence of their own. */
const NOTICES: ReadonlyMap<string, string> = new Map([
  ['access_denied', 'Google sign-in was cancelled.'],
  ['unable_to_create_user', 'No board here is shared with that Google account.'],
]);

/**
 * The line the sign-in page shows for a sign-in through the service that did
 * not finish, or ''. Every string is fixed: nothing from the query is shown.
 */
export function brokerNotice(query: URLSearchParams, passwords: boolean): string {
  const code = query.get('error');
  if (!code) return '';
  const text =
    code === BROKER_DOWN
      ? `Google sign-in is not working right now. Try again in a few minutes${
          passwords ? ', or use your email and password' : ''
        }. Anyone already signed in stays signed in.`
      : (NOTICES.get(code) ?? 'Google sign-in did not finish. Try again.');
  return `<p role="status">${text}</p>`;
}
