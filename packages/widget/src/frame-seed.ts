/**
 * What a frame is handed through `window.name` before it loads, shared by the
 * page that holds it (`mock-host.ts`) and by a frame that reloads itself
 * (`app-live/`): the bridge (`mock-bridge.ts`) spends the name on each load,
 * so whoever starts the next one writes it again.
 */

/** The prefix that says the name is ours. */
export const SEED_NAME = 'cw-mock:';

/** The keys the frame's widget reads its identity from (`core/src/identity.ts`). */
export const SEEDED_KEYS = [
  'feedback-user-name',
  'feedback-anon-id',
  'feedback-name-prompt-dismissed',
  'cfw:showResolved',
];

/** What the reader has opened, one key per doc. */
export const SEEN_PREFIX = 'cfw:seen:';
