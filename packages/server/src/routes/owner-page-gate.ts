/**
 * The owner's own page, and nobody else: a person proof that resolves to the
 * owner (the Access email or the session cookie), sent by the server's own
 * page (`sec-fetch-site: same-origin` and a matching Origin). An agent on
 * this machine passes trusted-local and still fails here, because it holds
 * no person proof.
 *
 * The incoming-messages taps (`inbox.ts`) and the broker's policy write
 * (`broker.ts`) use it.
 */
export interface OwnerPageRequest {
  req: Request;
  visitor: unknown;
  ownerProven: () => boolean;
  requestOrigin: () => string | undefined;
}

export function refuseNonOwnerPage(
  j: (status: number, body: unknown) => Response,
  rq: OwnerPageRequest,
  what: string,
): Response | null {
  const { req } = rq;
  if (rq.visitor) return j(403, { error: 'not available to share visitors' });
  if (!rq.ownerProven()) {
    return j(403, {
      error: 'owner-proof-required',
      message: `Only the owner, signed in, can ${what}.`,
    });
  }
  const origin = req.headers.get('origin');
  const own = rq.requestOrigin();
  const sameSite = req.headers.get('sec-fetch-site') === 'same-origin';
  // A GET from the page's own script sends no Origin; any other method does.
  const originOk = req.method === 'GET' ? origin === null || origin === own : origin === own;
  if (!sameSite || own === undefined || !originOk) {
    return j(403, { error: 'same-origin-only', message: 'Use the front page itself.' });
  }
  return null;
}
