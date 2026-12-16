/**
 * "For you": everything on one board aimed at ONE person, as one list.
 *
 * The design (the tags design, part 1, decided 29-30 Oct) folds three
 * things into the Home review queue, in this order:
 *
 *  1. Asks — review items whose one assignee is this person or the team
 *     (`reviewIsFor`). They leave when somebody answers, as before.
 *  2. Tags — an open thread where somebody else tagged this person after
 *     this person last wrote on it. A tag leaves when they open the thread,
 *     reply, or the thread is resolved, and comes back when somebody else
 *     writes on it after they opened it, until they reply (8 Dec: "opening a
 *     thread clears the tag"). A tag of the whole team (@all) reaches every
 *     human member, and each copy leaves when THAT person opens the thread
 *     or replies; one person reading it clears it for nobody else.
 *  3. Replies — an open thread this person wrote on or was tagged in, where
 *     somebody else has written since they last wrote AND since they last
 *     opened it. It leaves when they open the thread or reply.
 *
 * Tags and replies count only comments written by PEOPLE (`classifyActor`).
 * Agents open every reply to the owner with a tag, so an agent's comment
 * making a row filled the list (the owner, 16 Dec: "a giant list of crap"). An
 * agent that needs somebody files a review item, which is an ask row. So an
 * agent's comment, tagged or not, neither makes a row nor brings one back.
 *
 * One row per thread: a thread holding an ask for this person is an ask row,
 * and is not repeated as a tag or a reply.
 *
 * Pure: the caller hands in the board's open threads and the reader's seen
 * times (`thread-seen.ts`), so the rules are testable without a server.
 */
import type { Comment, Thread } from '@claude-workspaces/core';
import { TEAM_ID } from '@claude-workspaces/core';
import { classifyActor } from './actor-identity.ts';

export interface ForYouRow {
  kind: 'tag' | 'reply';
  docId: string;
  threadId: string;
  /** The comment the row is about: the tag, or the newest reply. */
  commentId: string;
  /** What the thread is on: the doc's or the task's title. */
  where: string;
  /** Set when the thread is a task's or a goal's discussion. */
  taskId?: string;
  /** The discussion is a goal's, so `taskId` is the goal's id. */
  goal?: true;
  /** Who wrote that comment, by display name. */
  by: string;
  at: number;
  /** That comment's words, cut to one row. */
  text: string;
  /** The tag named the whole team (@all), not this person. */
  team?: true;
  /** A tag the reader opened, back because somebody wrote after the open:
   *  the row cites that newer comment, not the tag. */
  followUp?: true;
}

export interface ForYouDoc {
  docId: string;
  where: string;
  taskId?: string;
  goal?: true;
}

export interface ForYouArgs {
  /** The reader's identity id. */
  viewer: string;
  docs: ForYouDoc[];
  /** A doc's OPEN threads. */
  openThreadsOf: (docId: string) => Thread[];
  /** When the reader last opened this thread; 0 when never. */
  seenAt: (docId: string, threadId: string) => number;
  /** Threads already in the list as an ask, by `docId threadId`. */
  asked?: ReadonlySet<string>;
}

/** The longest a row's text runs before it is cut. */
export const FOR_YOU_TEXT_MAX = 160;

export const forYouKey = (docId: string, threadId: string): string => `${docId} ${threadId}`;

const tags = (c: Comment, viewer: string): 'you' | 'team' | null => {
  const to = c.addressedTo ?? [];
  if (to.some((a) => a.kind === 'person' && a.id === viewer)) return 'you';
  if (to.some((a) => a.kind === 'team' && a.id === TEAM_ID)) return 'team';
  return null;
};

const clip = (s: string): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > FOR_YOU_TEXT_MAX ? `${one.slice(0, FOR_YOU_TEXT_MAX - 1)}…` : one;
};

/** The row one thread earns for one reader, or null. */
export function forYouRowOf(
  thread: Thread,
  doc: ForYouDoc,
  viewer: string,
  seen: number,
): ForYouRow | null {
  if (thread.status !== 'open') return null;
  // Other people's comments only: an agent's never makes or revives a row.
  const others = thread.comments.filter(
    (c) => c.author.id !== viewer && classifyActor(c.author) === 'person',
  );
  if (others.length === 0) return null;
  const own = Math.max(
    0,
    ...thread.comments.filter((c) => c.author.id === viewer).map((c) => c.ts),
  );
  const last = (keep: (c: Comment) => boolean): Comment | undefined => others.filter(keep).at(-1);
  const latest = others.reduce((m, c) => (c.ts > m.ts ? c : m));
  // A personal tag the reader has not answered shows while anything in the
  // thread is newer than their last open: the tag itself, or a later comment.
  const unanswered = last((c) => tags(c, viewer) === 'you' && c.ts > own);
  const mine = unanswered && latest.ts > seen ? unanswered : undefined;
  const teamTag = unanswered
    ? undefined
    : last((c) => tags(c, viewer) === 'team' && c.ts > own && c.ts > seen);
  const tag = mine ?? teamTag ?? null;
  const team = teamTag !== undefined;
  const inThread = own > 0 || others.some((c) => tags(c, viewer) !== null);
  const reply = inThread && latest.ts > own && latest.ts > seen;
  if (!tag && !reply) return null;
  // A tag the reader already opened is back for a newer comment: cite that
  // comment, so the row shows and sorts by what changed.
  const followUp = tag !== null && tag.ts <= seen;
  const about = tag && !followUp ? tag : latest;
  return {
    kind: tag ? 'tag' : 'reply',
    docId: doc.docId,
    threadId: thread.id,
    commentId: about.id,
    where: doc.where,
    ...(doc.taskId ? { taskId: doc.taskId } : {}),
    ...(doc.goal ? { goal: true as const } : {}),
    by: about.author.name,
    at: about.ts,
    text: clip(about.text),
    ...(tag && team ? { team: true as const } : {}),
    ...(followUp ? { followUp: true as const } : {}),
  };
}

/** Every tag and reply row for one reader: tags first, then replies, newest
 *  first within each. Asks are the review queue's and come before both. */
export function forYouRows(args: ForYouArgs): ForYouRow[] {
  const rows: ForYouRow[] = [];
  for (const doc of args.docs) {
    for (const thread of args.openThreadsOf(doc.docId)) {
      if (args.asked?.has(forYouKey(doc.docId, thread.id))) continue;
      const row = forYouRowOf(thread, doc, args.viewer, args.seenAt(doc.docId, thread.id));
      if (row) rows.push(row);
    }
  }
  const rank = (r: ForYouRow) => (r.kind === 'tag' ? 0 : 1);
  return rows.sort(
    (a, b) => rank(a) - rank(b) || b.at - a.at || a.threadId.localeCompare(b.threadId),
  );
}
