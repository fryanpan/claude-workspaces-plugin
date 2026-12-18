/**
 * What a board's server is given for each way to Google, and how to ask a
 * running server which one it uses. Shared by `project.ts` and `mac.ts`.
 */
import {
  BOARD_CALLBACK_PATH,
  BROKER_PATHS,
  SIGNIN_BROKER_ORIGIN,
  brokerSecretFor,
} from '../../packages/server/src/auth/signin-broker-client.ts';
import {
  BROKER_MASTER_ENTRY,
  GOOGLE_CLIENT_ID_ENTRY,
  GOOGLE_CLIENT_SECRET_ENTRY,
  GOOGLE_PAIR,
} from '../project-machine/settings.ts';

export const WAYS = ['broker', 'google'] as const;
export type Way = (typeof WAYS)[number];
export const isWay = (s: string | undefined): s is Way => WAYS.includes(s as Way);

const BROKER_SETTING = ['CW_SIGNIN_BROKER_SECRET'] as const;

/** The settings each way needs, and the other way's, which go. */
export const settingNames = (way: Way): { set: readonly string[]; unset: readonly string[] } =>
  way === 'broker'
    ? { set: BROKER_SETTING, unset: GOOGLE_PAIR }
    : { set: GOOGLE_PAIR, unset: BROKER_SETTING };

/** The Keychain entries a way's values come from. */
export const entriesFor = (way: Way): readonly string[] =>
  way === 'broker' ? [BROKER_MASTER_ENTRY] : [GOOGLE_CLIENT_ID_ENTRY, GOOGLE_CLIENT_SECRET_ENTRY];

/** The values themselves, for the board at `host`. */
export function valuesFor(
  way: Way,
  host: string,
  read: (entry: string) => string,
): Map<string, string> {
  const values: [string, string][] =
    way === 'broker'
      ? [['CW_SIGNIN_BROKER_SECRET', brokerSecretFor(read(BROKER_MASTER_ENTRY).trim(), host)]]
      : [
          ['CW_GOOGLE_CLIENT_ID', read(GOOGLE_CLIENT_ID_ENTRY).trim()],
          ['CW_GOOGLE_CLIENT_SECRET', read(GOOGLE_CLIENT_SECRET_ENTRY).trim()],
        ];
  for (const [name, value] of values) {
    if (!/^[\x21-\x7e]+$/.test(value))
      throw new Error(`the value for ${name} is empty or malformed`);
  }
  return new Map(values);
}

/** Does the sign-in service say it is ready? */
export const brokerReady = (): Promise<boolean> =>
  fetch(`${SIGNIN_BROKER_ORIGIN}${BROKER_PATHS.health}`, {
    signal: AbortSignal.timeout(10_000),
  }).then(
    (r) => r.status === 200,
    () => false,
  );

/** The server's own answer, on its loopback (`GET /api/signin/owner`). */
export const ASK_SERVER =
  "curl -s -m 10 -H 'host: localhost:8787' http://127.0.0.1:8787/api/signin/owner";

/** What a running server answered, or null for no readable answer. */
function read(answer: string): { google?: unknown; origin?: unknown } | null {
  const line = answer
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  try {
    const body = JSON.parse(line ?? '') as {
      configured?: unknown;
      google?: unknown;
      origin?: unknown;
    };
    return typeof body.configured === 'string' ? body : null;
  } catch {
    return null;
  }
}

/** The host a running server signs in at, or null when it names none. */
export function signInHostOf(answer: string): string | null {
  const origin = read(answer)?.origin;
  return typeof origin === 'string' ? new URL(origin).hostname : null;
}

/**
 * What a running server says its way is: `client` for `google`, or `none`
 * when its sign-in is off. Null for no readable answer. `too-old` for one
 * that predates the service, which would not boot on its secret alone.
 */
export function wayOf(answer: string): Way | 'none' | 'too-old' | null {
  const body = read(answer);
  if (body === null) return null;
  if (body.google === undefined) return 'too-old';
  if (body.google === 'broker') return 'broker';
  return body.google === 'client' ? 'google' : 'none';
}

/**
 * Does the service know `host` by this secret? It redeems a code that was
 * never issued: a service that accepts the secret refuses the code. Returns
 * what is wrong, or null.
 */
export async function secretProblem(
  host: string,
  secret: string,
  send: (request: Request) => Promise<Response> = fetch,
): Promise<string | null> {
  const unclear = `${SIGNIN_BROKER_ORIGIN} did not say whether it accepts this board's secret`;
  try {
    const res = await send(
      new Request(`${SIGNIN_BROKER_ORIGIN}${BROKER_PATHS.token}`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: host,
          client_secret: secret,
          redirect_uri: `https://${host}${BOARD_CALLBACK_PATH}`,
          code: 'a-code-that-was-never-issued',
          code_verifier: 'v'.repeat(43),
        }).toString(),
      }),
    );
    const { error } = (await res.json()) as { error?: unknown };
    if (error === 'invalid_grant') return null;
    if (error !== 'invalid_client') return unclear;
    return `${SIGNIN_BROKER_ORIGIN} refuses the secret made for ${host}. Update this checkout from main first. If it still refuses, its master key is not the one in the Keychain: run keys.ts send and the workflow`;
  } catch {
    return unclear;
  }
}
