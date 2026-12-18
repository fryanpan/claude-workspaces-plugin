/**
 * The contract for the inbox post and the reader's read-back
 * (`route-contract.ts` says what a contract is). `inbox.ts` serves both and
 * refuses any key the post's body does not declare. `post_inbox_rows` and
 * `read_inbox_rows` pass the answer to the agent whole.
 */
import { Hono } from 'hono';
import { contractOnly, json, query } from './route-contract.ts';

/** Each row and dismiss entry is checked by `validateRow` / `parseDismiss`. */
export interface InboxPostBody {
  agentId: string;
  pass: string;
  rows: unknown[];
  run?: unknown;
  dismiss?: unknown;
  /** Open rows by `dedupeKey`, best first; from the reader alone. */
  order?: unknown;
}

/** The read-back's query: whose list, proved by that agent's token, and how
 *  many open rows to skip. */
export type InboxReadQuery = { agentId: string; offset?: string };

export const inboxContract = new Hono()
  .post('/inbox/rows', json<InboxPostBody>(), contractOnly)
  .get('/inbox/rows', query<InboxReadQuery>(), contractOnly);

export type InboxContract = typeof inboxContract;
