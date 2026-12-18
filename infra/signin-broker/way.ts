/**
 * What a board's server is given for each way to Google, and how to ask a
 * running server which one it uses. Shared by `project.ts` and `mac.ts`.
 */
import {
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

/**
 * What a running server says its way is: `client` for `google`, or `none`
 * when its sign-in is off. Null for no readable answer. `too-old` for one
 * that predates the service, which would not boot on its secret alone.
 */
export function wayOf(answer: string): Way | 'none' | 'too-old' | null {
  const line = answer
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  let body: { configured?: unknown; google?: unknown };
  try {
    body = JSON.parse(line ?? '') as typeof body;
  } catch {
    return null;
  }
  if (typeof body.configured !== 'string') return null;
  if (body.google === undefined) return 'too-old';
  if (body.google === 'broker') return 'broker';
  return body.google === 'client' ? 'google' : 'none';
}
