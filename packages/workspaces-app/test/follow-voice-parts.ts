/**
 * Which part of the follow-voice run a driver process plays. All of it in one
 * process took 82s on CI (91s with the collab core on, runs 48039297015 and
 * 48038234653) and set the slowest browser shard's time by itself; split into
 * parts, the shards run them side by side.
 *
 * - `exact`: the task activity tab, a task thread, the goal panel, the
 *   settings pane and a library list.
 * - `pages`: the board tab, the task panel, the doc and the mock.
 * - `handover`: no places; a follow moves the asker's page before the
 *   answer. Its own part because `pages` with it took 63.9s on the core job
 *   (PR run 48051462286).
 *
 * A module of its own so `follow-voice-parts.test.ts` can read it without
 * running the driver, whose top level starts a run. Each part has a test file,
 * `follow-voice-<part>-browser.test.ts`; that test fails for a part added here
 * without one.
 */
/** Every place a question is said on, in the order the driver visits them. */
export const FOLLOW_VOICE_PLACES = [
  'board tab',
  'task panel',
  'task activity tab',
  'task thread',
  'goal panel',
  'settings pane',
  'library list',
  'doc section',
  'mock section',
] as const;

export type FollowVoicePlace = (typeof FOLLOW_VOICE_PLACES)[number];

export const FOLLOW_VOICE_PARTS = {
  exact: {
    places: ['task activity tab', 'task thread', 'goal panel', 'settings pane', 'library list'],
    handover: false,
  },
  pages: {
    places: ['board tab', 'task panel', 'doc section', 'mock section'],
    handover: false,
  },
  handover: {
    places: [],
    handover: true,
  },
} as const satisfies Record<string, { places: readonly FollowVoicePlace[]; handover: boolean }>;

export type FollowVoicePart = keyof typeof FOLLOW_VOICE_PARTS;

export const FOLLOW_VOICE_PART_NAMES: readonly FollowVoicePart[] = Object.keys(
  FOLLOW_VOICE_PARTS,
) as FollowVoicePart[];

export const isFollowVoicePart = (v: string | undefined): v is FollowVoicePart =>
  (FOLLOW_VOICE_PART_NAMES as readonly string[]).includes(v ?? '');
