/**
 * An item another server holds, as the walkthrough card reads it, and the
 * few words the card says about it.
 *
 * Pure: `remote-item.ts` owns the requests, the page and the signal write.
 */
import type { HomeRemoteAnswerError, HomeRemoteItem } from '@claude-workspaces/core';
import type { ReviewItem } from '../board/board-review-model.ts';
import type { WalkRemote } from '../board/walkthrough-island.tsx';

/** Where the reader's answer stands. */
export interface RemoteState {
  /** An answer is on its way and nothing has come back. */
  sending: boolean;
  /** The item is off the other server's queue. */
  gone: boolean;
  /** The box has been shown, so it stays, with what is in it. */
  boxShown: boolean;
  /** What became of the last answer, or ''. */
  said: string;
}

/**
 * The card's item. It carries no `thread` and no `decision`: those hold the
 * ids every local write is addressed by, and this item has no local address.
 */
export function remoteReviewItem(item: HomeRemoteItem): ReviewItem {
  const { content } = item;
  return {
    key: item.key,
    kind: item.kind,
    title: item.title,
    ask: item.ask,
    why: '',
    since: item.since,
    ...(content?.shape
      ? {
          review: {
            shape: content.shape,
            headline: item.ask || item.title,
            ...(content.detail ? { detail: content.detail } : {}),
            ...(content.options ? { options: content.options } : {}),
          },
        }
      : {}),
  };
}

/** Whether an answer could be given here if nothing else stood in the way. A
 *  secret and a grant never are, whatever the item says of itself. */
export function answerableHere(item: HomeRemoteItem): boolean {
  const shape = item.content?.shape;
  if (shape === 'secret' || shape === 'grant') return false;
  return item.answering === 'here' || item.answering === 'unconfirmed';
}

function noteOf(item: HomeRemoteItem): string {
  return [
    item.reached ? '' : 'Its server was not reached. This is the last copy read.',
    item.content?.cut ? 'Part of it is left out here. Read the rest on its own board.' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

const UNCONFIRMED = 'Not confirmed. It may have been recorded. Checking before you can send again.';

export function walkRemote(item: HomeRemoteItem, state: RemoteState): WalkRemote {
  const here = answerableHere(item);
  const doubtful = item.answering === 'unconfirmed';
  const answer =
    here && !doubtful && !state.sending && !state.gone
      ? 'open'
      : here || state.boxShown
        ? 'held'
        : 'none';
  const standing = here
    ? doubtful
      ? UNCONFIRMED
      : ''
    : state.gone
      ? ''
      : 'Answer it on its own board.';
  return {
    askedBy: item.askedBy,
    about: item.title || 'Open it on its own board',
    ...(item.href ? { href: item.href } : {}),
    note: noteOf(item),
    answer,
    status: state.sending ? 'Sending…' : state.said || standing,
  };
}

/** What the card says when an answer was not confirmed. `refused` is a
 *  refusal by this server, before anything was sent. */
export const ANSWER_SAID: Record<HomeRemoteAnswerError | 'refused', string> = {
  'not-found': 'It is no longer open on its own board.',
  'no-key': 'Not sent. Answer it on its own board.',
  'on-its-board': 'Not sent. Answer it on its own board.',
  busy: 'An answer is already being sent.',
  answered: 'Not sent. It was already answered on its own board.',
  closed: 'Not sent. It is no longer open on its own board.',
  changed: 'Not sent. The question changed on its own board. Read it again.',
  'not-sent': 'Not sent. What you typed is still here. You can also answer on its own board.',
  unconfirmed: UNCONFIRMED,
  refused: 'Not sent. Only the signed-in owner can answer here.',
};

export const SAID_GONE = 'It is no longer open on its own board.';
export const SAID_CHANGED = 'The question changed on its own board. Read it again.';
export const SAID_STILL_OPEN = 'It is still open on its own board. You can send again.';

/** What the card says when the answer was recorded and the item is still
 *  open there. When it is not, the card closes. */
export function recordedSaid(recorded: string): string {
  if (recorded === 'asked') return 'Sent as a question.';
  if (recorded === 'partial') return 'Sent. Part of the question is still open.';
  return 'Sent. It is still open on its own board.';
}
