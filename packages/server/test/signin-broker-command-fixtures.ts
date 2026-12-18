/** What the sign-in service's command tests share: a Keychain, and a server's answer. */
import {
  BROKER_MASTER_ENTRY,
  GOOGLE_CLIENT_ID_ENTRY,
  GOOGLE_CLIENT_SECRET_ENTRY,
} from '../../../infra/project-machine/settings.ts';

export const MASTER = 'fixture-master-key-Saltmarsh-0123456789abcdefghij';
export const HOST = 'riverbend-workspaces.fryanpan.com';
export const ENTRIES: Record<string, string> = {
  'signin-broker-google-client-id': '1234-fixture.apps.googleusercontent.com',
  'signin-broker-google-client-secret': 'fixture-google-secret-Riverbend',
  [BROKER_MASTER_ENTRY]: MASTER,
  [GOOGLE_CLIENT_ID_ENTRY]: 'old-client-Harborlight',
  [GOOGLE_CLIENT_SECRET_ENTRY]: 'old-secret-Harborlight',
};

/** A server's answer to `GET /api/signin/owner`; no argument is one older than the service. */
export const says = (google?: string | null, origin: string | null = null) =>
  JSON.stringify({
    recorded: true,
    configured: 'better-auth',
    effective: 'better-auth',
    ...(google === undefined ? {} : { google, origin }),
  });
