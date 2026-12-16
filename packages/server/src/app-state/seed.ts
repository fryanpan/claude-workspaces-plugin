/**
 * The seed, written into the frame of an attached app that loads the app
 * state client: the socket's path, a token and who the viewer is.
 *
 * Only a page that names `/widget/app-state.js` gets one. Every reader of
 * such a page does, a share visitor included, because reading the state and
 * following someone are open to everyone the board lets see the app; the
 * token's role (`gate.ts`) is what decides whether the socket takes writes.
 * It goes in as a `<script type="application/json">`: data, never run.
 */
import {
  APP_STATE_CLIENT_FILE,
  APP_STATE_SEED_ATTR,
  APP_STATE_VERB,
  type AppStateSeed,
  appStateSeedJson,
} from '@claude-workspaces/core/app-state';

const NAMES_CLIENT = new RegExp(`/widget/${APP_STATE_CLIENT_FILE.replace('.', '\\.')}\\b`);
const HEAD_OPEN = /<head\b[^>]*>/i;

/** Whether the page loads the client. */
export function namesAppStateClient(html: string): boolean {
  return NAMES_CLIENT.test(html);
}

/** The socket's path for doc `docId` on board `workspaceId`. */
export function appStateSocketPath(workspaceId: string, docId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/docs/${encodeURIComponent(docId)}/${APP_STATE_VERB}`;
}

/** `html` with the seed in its head when it loads the client; else unchanged.
 *  `mint` is called only for a page that loads the client. */
export function withAppStateSeed(html: string, mint: () => AppStateSeed | null): string {
  if (!namesAppStateClient(html)) return html;
  const seed = mint();
  if (!seed) return html;
  const tag = `<script type="application/json" ${APP_STATE_SEED_ATTR}>${appStateSeedJson(seed)}</script>`;
  return HEAD_OPEN.test(html) ? html.replace(HEAD_OPEN, (m) => `${m}${tag}`) : `${tag}${html}`;
}
