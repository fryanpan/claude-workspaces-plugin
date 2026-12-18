/**
 * The shared sign-in service, as a board's server and the service itself both
 * see it (`infra/signin-broker/README.md`).
 *
 * Google returns a sign-in only to an address its client lists, so every new
 * project once needed a step in Google's console. The service is the one
 * address Google knows. A board's server signs in through it instead of
 * through Google, with a secret of its own.
 *
 * The service's address is a constant here, and no setting changes it: a
 * setting that named it would decide who vouches for every person on the
 * machine. `CW_SIGNIN_BROKER_SECRET` only turns the service on. A test hands
 * `brokerGoogleClient` another origin in code.
 *
 * The secret is `tokenKey` of the service's one master key under a key domain
 * that names the board's host and its version (`SECRET_VERSIONS`). The service derives it again to check it, so
 * it keeps no list of projects, and a secret read off one project's machine
 * redeems nothing for another. The master key never reaches a project.
 *
 * The Worker imports this module, so it stays free of anything only Bun has.
 */
import type { GoogleClient } from './board-signin.ts';
import { tokenKey } from './signed-token.ts';

/** The shared sign-in service. Fixed on purpose: see above. */
export const SIGNIN_BROKER_ORIGIN = 'https://signin.fryanpan.com';

/** The service's routes. Google's console lists `SIGNIN_BROKER_ORIGIN` + `callback`. */
export const BROKER_PATHS = {
  authorize: '/authorize',
  callback: '/callback/google',
  token: '/token',
  userinfo: '/userinfo',
  health: '/health',
} as const;

/** Where a board takes a finished sign-in back, on its own https host. */
export const BOARD_CALLBACK_PATH = '/api/auth/callback/google';

const KEY_DOMAIN = 'cw-signin-client-v1';

export type SecretVersions = Readonly<Record<string, number>>;
/**
 * The version of each board's secret, by host; a host not listed is at 1. It
 * is part of the key domain, so raising one host's number retires that
 * board's secret and no other's. Raise it and never lower it: an old number
 * brings the old secret back. README.md there, "Revoking one project".
 */
export const SECRET_VERSIONS: SecretVersions = {};

/** Shorter than this is a paste error, not a key made by `keys.ts`. */
const MIN_MASTER_KEY = 43;
export const isMasterKey = (key: string | undefined): key is string =>
  (key ?? '').length >= MIN_MASTER_KEY;

/** The secret the board at `host` shows the service, from the master key. */
export function brokerSecretFor(
  masterKey: string,
  host: string,
  versions: SecretVersions = SECRET_VERSIONS,
): string {
  if (!isMasterKey(masterKey)) {
    throw new Error('the sign-in service master key is too short');
  }
  const board = host.toLowerCase();
  return tokenKey(masterKey, { keyDomain: `${KEY_DOMAIN}:${board}:${versions[board] ?? 1}` });
}

/** The service in Google's place, for the board at `host`. */
export function brokerGoogleClient(
  host: string,
  secret: string,
  brokerOrigin: string = SIGNIN_BROKER_ORIGIN,
): GoogleClient {
  return {
    clientId: host,
    clientSecret: secret,
    endpoints: {
      authorizationUrl: `${brokerOrigin}${BROKER_PATHS.authorize}`,
      tokenUrl: `${brokerOrigin}${BROKER_PATHS.token}`,
      userInfoUrl: `${brokerOrigin}${BROKER_PATHS.userinfo}`,
    },
    broker: brokerOrigin,
  };
}
