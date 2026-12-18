/**
 * The sign-in service's smoke test, run by deploy.ts against the live service
 * after every deploy. It signs nobody in: it checks that the service is ready,
 * that a board's start goes to Google with the right client and return
 * address, and that a wrong return address and a board without its secret are
 * refused. Nothing it prints is a value.
 */
import { BROKER_PATHS } from '../../packages/server/src/auth/signin-broker-client.ts';
import { ONE_ADDRESS } from '../board-router-worker/board-host.ts';
import { GOOGLE_URLS } from './src/google.ts';

export interface SmokeIo {
  fetch: (request: Request) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
}

/** A first deploy waits for the hostname's DNS record and certificate. */
const HEALTH_TRIES = 60;
const HEALTH_WAIT_MS = 5_000;

const start = (origin: string, redirectUri: string): string => {
  const url = new URL(`${origin}${BROKER_PATHS.authorize}`);
  const query = {
    response_type: 'code',
    client_id: ONE_ADDRESS,
    redirect_uri: redirectUri,
    state: 'smoke',
    code_challenge: 'A'.repeat(43),
    code_challenge_method: 'S256',
  };
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.href;
};

/** Null when a start goes where it should, else what is wrong with it. */
export function startProblem(res: Response, origin: string, clientId: string): string | null {
  if (res.status !== 302) return `answered ${res.status}, not a redirect`;
  const to = URL.parse(res.headers.get('location') ?? '');
  if (!to || `${to.origin}${to.pathname}` !== GOOGLE_URLS.authorize) return 'did not go to Google';
  if (to.searchParams.get('client_id') !== clientId) return 'named another Google client';
  if (to.searchParams.get('redirect_uri') !== `${origin}${BROKER_PATHS.callback}`) {
    return 'named another return address';
  }
  return to.searchParams.get('prompt') === 'select_account'
    ? null
    : 'did not ask who is signing in';
}

export async function smoke(
  io: SmokeIo,
  cfg: { origin: string; googleClientId: string },
): Promise<{ ok: boolean; lines: string[] }> {
  const { origin } = cfg;
  const lines: string[] = [];
  const check = (what: string, problem: string | null) => {
    lines.push(
      `${problem === null ? 'ok  ' : 'FAIL'} ${what}${problem === null ? '' : `: ${problem}`}`,
    );
    return problem === null;
  };
  const get = (url: string) => io.fetch(new Request(url, { redirect: 'manual' }));

  let health: string | null = 'not asked';
  for (let i = 0; i < HEALTH_TRIES && health !== null; i++) {
    if (i > 0) await io.sleep(HEALTH_WAIT_MS);
    health = await get(`${origin}${BROKER_PATHS.health}`).then(
      (r) => (r.status === 200 ? null : `answered ${r.status}`),
      () => 'unreachable',
    );
  }
  if (!check('the service is ready', health)) return { ok: false, lines };

  const board = `https://${ONE_ADDRESS}/api/auth/callback/google`;
  const started = check(
    'a board’s start goes to Google',
    startProblem(await get(start(origin, board)), origin, cfg.googleClientId),
  );
  const strayed = await get(start(origin, `${board}/elsewhere`));
  const refused = check(
    'another return address is refused',
    strayed.status === 400 ? null : `answered ${strayed.status}`,
  );
  const noSecret = await io.fetch(
    new Request(`${origin}${BROKER_PATHS.token}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: ONE_ADDRESS, client_secret: 'smoke' }).toString(),
    }),
  );
  const locked = check(
    'a board without its secret is refused',
    noSecret.status === 401 ? null : `answered ${noSecret.status}`,
  );
  return { ok: started && refused && locked, lines };
}
