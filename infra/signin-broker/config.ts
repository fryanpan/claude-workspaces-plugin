/**
 * The sign-in service's names and the wrangler config it is deployed with.
 * Apart from `deploy.ts` so a test in node can load it: the deploy reaches
 * modules only Bun can run.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIGNIN_BROKER_ORIGIN } from '../../packages/server/src/auth/signin-broker-client.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

export const APP = {
  name: 'signin-broker',
  zone: 'fryanpan.com',
  hostname: new URL(SIGNIN_BROKER_ORIGIN).hostname,
  compatibilityDate: '2026-11-01',
} as const;

/** The wrangler config this run deploys with; the D1 id comes from Terraform. */
export function wranglerConfig(d1DatabaseId: string) {
  return {
    name: APP.name,
    main: join(HERE, 'src', 'worker.ts'),
    compatibility_date: APP.compatibilityDate,
    compatibility_flags: ['nodejs_compat'],
    // Terraform owns the custom domain; wrangler deploys code alone.
    workers_dev: false,
    preview_urls: false,
    d1_databases: [
      {
        binding: 'DB',
        database_name: APP.name,
        database_id: d1DatabaseId,
        migrations_dir: join(HERE, 'migrations'),
      },
    ],
    // Counted by each Cloudflare location, so a brake and not a quota. Starts
    // and returns are per network, each with its own count. Redemptions are per
    // board, one to a sign-in; a refused call counts against its network. A
    // stranger's junk return makes a board redeem, so a board has room for it.
    ratelimits: [
      { name: 'START_LIMIT', namespace_id: '7101', simple: { limit: 30, period: 60 } },
      { name: 'TOKEN_LIMIT', namespace_id: '7102', simple: { limit: 300, period: 60 } },
    ],
    // Deletes rows nobody used.
    triggers: { crons: ['*/10 * * * *'] },
    // An invocation log records the request's URL, and /callback/google's
    // holds Google's code. The service's own lines (`BrokerEvent`) are kept.
    observability: { enabled: true, logs: { enabled: true, invocation_logs: false } },
  };
}
