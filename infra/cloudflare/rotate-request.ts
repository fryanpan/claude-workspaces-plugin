/**
 * Which service token cf-rotate-token.yml rotates. A token's name carries its
 * project's, and a dispatched run's inputs are public, so the name travels as
 * the repository secret CF_ROTATE_REQUEST and the run's input is only the
 * request's id. The workflow rotates nothing unless the two ids match: a run
 * started for an older request would otherwise rotate whatever was asked for
 * last. It refuses a re-run too, whose id still matches, because a second
 * rotation within 24 hours ends the old secret at once.
 *
 *   <id> <service token name>
 */
export const ROTATE_REQUEST_ENV = 'CF_ROTATE_REQUEST';

const ID = /^[0-9a-f]{16}$/;

export interface RotateRequest {
  id: string;
  name: string;
}

export function formatRotateRequest(r: RotateRequest): string {
  if (!ID.test(r.id)) throw new Error('a rotate request id is 16 hex characters');
  return `${r.id} ${r.name}`;
}

/** Throws without quoting the text, which holds the name. */
export function parseRotateRequest(text: string): RotateRequest {
  const t = text.trim();
  const id = t.slice(0, 16);
  const name = t.slice(17);
  if (!ID.test(id) || t.charAt(16) !== ' ' || name === '')
    throw new Error(`${ROTATE_REQUEST_ENV} is not "<id> <service token name>"`);
  return { id, name };
}
