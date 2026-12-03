/**
 * The contract for an agent's broker call (`route-contract.ts` says what a
 * contract is). `broker.ts` serves it and refuses any key this body does not
 * declare. `broker_call` passes the answer to the agent whole.
 */
import { Hono } from 'hono';
import { contractOnly, json } from './route-contract.ts';

/** `verb` is checked against the catalog, `args` by the verb's own parser
 *  (`broker/catalog.ts`). */
export interface BrokerCallBody {
  agentId: string;
  verb: string;
  args?: unknown;
}

export const brokerContract = new Hono().post('/broker/call', json<BrokerCallBody>(), contractOnly);

export type BrokerContract = typeof brokerContract;
