/**
 * Every way the kit turns an agent away: a status, a name the agent's code
 * can match, and a sentence it can repeat to its person that says what to do
 * next.
 */

export type ConnectErrorName =
  /** No such link: never made, made under an earlier secret, or an hour old. */
  | 'link_unknown'
  | 'link_expired'
  | 'link_used'
  | 'link_replaced'
  /** The owner disconnected before the link was used. */
  | 'link_cancelled'
  /** A link made for another app in the same Durable Object. */
  | 'wrong_app'
  /** The owner's own access has ended. */
  | 'access_ended'
  | 'browser_not_allowed'
  | 'credentials_not_allowed'
  | 'not_connected'
  | 'right_missing';

export interface ConnectRefusal {
  status: 401 | 403 | 410;
  error: ConnectErrorName;
  message: string;
}

type Fixed = Exclude<ConnectErrorName, 'right_missing'>;

const STATUS: Record<Fixed, ConnectRefusal['status']> = {
  link_unknown: 410,
  link_expired: 410,
  link_used: 410,
  link_replaced: 410,
  link_cancelled: 410,
  wrong_app: 410,
  access_ended: 403,
  browser_not_allowed: 403,
  credentials_not_allowed: 403,
  not_connected: 401,
};

const sentences = (app: string): Record<Fixed, string> => ({
  link_unknown: `This link is not valid. Make a new link in ${app} and paste it to your agent.`,
  link_expired: `This link expired 15 minutes after it was made. Make a new link in ${app} and paste it to your agent.`,
  link_used: `This link was already used. If your agent is not connected, make a new link in ${app} and paste it to your agent.`,
  link_replaced: `A newer link was made, so this one stopped working. Paste the newest link from ${app} to your agent.`,
  link_cancelled: `Agent access was turned off in ${app} before this link was used. To connect, make a new link there and paste it to your agent.`,
  wrong_app: `This link was not made for ${app}. Make a link in ${app} and paste that one to your agent.`,
  access_ended: `Your own access to ${app} has ended, so this link gives none. Open ${app} again, make a new link and paste it to your agent.`,
  browser_not_allowed:
    'Paste this link to your Claude agent: the agent connects with it, not your browser. The link still works.',
  credentials_not_allowed:
    'Send this request again without a Cookie or Authorization header. The link is all it needs, and it still works.',
  not_connected: `This key does not work: the connection ended or was never made. Make a new link in ${app} and paste it to your agent.`,
});

export function connectRefusal(app: string, error: Fixed): ConnectRefusal {
  return { status: STATUS[error], error, message: sentences(app)[error] };
}

/** Whether the agent holds a right the app defined. */
export function hasRight(agent: { rights: readonly string[] }, right: string): boolean {
  return agent.rights.includes(right);
}

/** `null` when the agent holds `right`, else the refusal to answer with. */
export function rightRefusal(
  agent: { rights: readonly string[] },
  right: string,
): ConnectRefusal | null {
  if (hasRight(agent, right)) return null;
  return {
    status: 403,
    error: 'right_missing',
    message: `This connection does not include "${right}"; it includes ${agent.rights.map((r) => `"${r}"`).join(', ')}. Ask your person to do this part themselves.`,
  };
}

/** Headers for every answer that holds a link, a key or a word about one. */
export const PRIVATE_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
};

/** A refusal as the JSON an agent reads: `{ error, message }`. */
export function refusalResponse(refusal: ConnectRefusal): Response {
  const { status, error, message } = refusal;
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'content-type': 'application/json', ...PRIVATE_HEADERS },
  });
}
