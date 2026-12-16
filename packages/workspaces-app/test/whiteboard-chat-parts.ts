/**
 * Which part of the whiteboard-chat run a driver process plays, at both
 * sizes. All of it in one process took 63-105s on CI (runs 47950626431,
 * 48038030775, 48061741442, 48064607747) and set the slowest browser shard's
 * time by itself; split into parts, the shards run them side by side.
 *
 * - `pages`: the nav bar, top bar and chat compared with a mock and a doc,
 *   the lead's presence, a question asked on the whiteboard, and an agent's
 *   live drawing.
 * - `links`: a whiteboard link tapped in a spoken answer, from a doc and from
 *   Home.
 * - `canvas`: Excalidraw's keys, pointer and layout beside the chat, and, at
 *   430, the chat's sheet leaving with a page chosen in the nav.
 *
 * A module of its own so `whiteboard-chat-parts.test.ts` can read it without
 * running the driver, whose top level starts a run. Each part has a test file,
 * `whiteboard-chat-<part>-browser.test.ts`; that test fails for a part added
 * here without one, and for a phase no part plays or two parts play.
 */

/** Every phase of the run, in the order the driver plays them at each size. */
export const WHITEBOARD_CHAT_PHASES = [
  'compare',
  'presence',
  'live chat',
  'links',
  'canvas',
  'live draw',
  'nav leave',
] as const;

export type WhiteboardChatPhase = (typeof WHITEBOARD_CHAT_PHASES)[number];

export const WHITEBOARD_CHAT_PARTS = {
  pages: ['compare', 'presence', 'live chat', 'live draw'],
  links: ['links'],
  canvas: ['canvas', 'nav leave'],
} as const satisfies Record<string, readonly WhiteboardChatPhase[]>;

export type WhiteboardChatPart = keyof typeof WHITEBOARD_CHAT_PARTS;

export const WHITEBOARD_CHAT_PART_NAMES: readonly WhiteboardChatPart[] = Object.keys(
  WHITEBOARD_CHAT_PARTS,
) as WhiteboardChatPart[];

export const isWhiteboardChatPart = (v: string | undefined): v is WhiteboardChatPart =>
  (WHITEBOARD_CHAT_PART_NAMES as readonly string[]).includes(v ?? '');
