/**
 * One review item another server holds, as Home on this machine shows it.
 * Types only: the server builds it (`server/src/routes/home-remote-items.ts`)
 * and the Home page draws it
 * (`workspaces-app/src/reviews/remote-item-model.ts`).
 */

export type HomeItemShape = 'decision' | 'review' | 'secret' | 'grant';

/** One option of a decision. `id` names it in the answer. */
export interface HomeItemOption {
  id: string;
  label: string;
  detail?: string;
}

/** What the home feed carries of an item beyond its row. Text is as its
 *  author wrote it on the other server; draw it as plain text. */
export interface HomeItemContent {
  shape?: HomeItemShape;
  detail?: string;
  options?: HomeItemOption[];
  /** Something of the item is not here: too long, or refused. */
  cut?: true;
  /** The item takes an answer in words. Absent for a secret, a grant, an
   *  access change and a merge held for a person: each is answered only by
   *  its own control on its own board. */
  answerable?: true;
}

/** One item another server holds, as Home last read it. */
export interface HomeRemoteItem {
  key: string;
  kind: 'task-review' | 'task-thread' | 'goal-thread' | 'doc-thread';
  /** The board's name. */
  board: string;
  /** The task or doc the question is about. */
  title: string;
  ask: string;
  askedBy: string;
  since: number;
  /** The item on its own board, when its link passed the check. */
  href?: string;
  /** Absent from a server too old to send it. */
  content?: HomeItemContent;
  /** False when the last read of that server failed. */
  reached: boolean;
  /**
   * - `here`: an answer can be given now;
   * - `no-key`: this server holds no key for that one;
   * - `on-its-board`: the item takes no words, or its server is too old;
   * - `unconfirmed`: an answer may have landed and the feed has not been read
   *   since.
   */
  answering: 'here' | 'no-key' | 'on-its-board' | 'unconfirmed';
}

/** Why an answer was not confirmed, as the answer route's `error`. */
export type HomeRemoteAnswerError =
  | 'not-found'
  | 'no-key'
  | 'on-its-board'
  | 'busy'
  | 'answered'
  | 'closed'
  | 'changed'
  | 'not-sent'
  | 'unconfirmed';

export interface HomeRemoteAnswered {
  recorded: 'answered' | 'asked' | 'partial';
  /** Whether the item still waits for an answer there. */
  open: boolean;
}
