/**
 * How long a proxied request waited on the attached app's own server.
 *
 * The `[timing]` line's total covers the app and this server together, so a
 * slow app page could not be told from a slow board. The proxy
 * (`routes/apps.ts`) records its wait here under the reader's `Request`, and
 * the front door (`routes/hono-app.ts`) reads it back for that one line. The
 * number goes to the log and nowhere else: never a header, never a body.
 *
 * It counts time awaiting the app. A turn that blocks this server's own loop
 * meanwhile is inside it too, and leaves a `[loop] blocked` line.
 */
import { loopbackFetch } from './outbound-fetch.ts';

/** How far into the app's answer the recorded wait reaches. */
type Reached = 'no answer' | 'headers' | 'headers and body';

const waits = new WeakMap<Request, { ms: number; reached: Reached }>();

const appFetch = loopbackFetch('attached-app');

/** Ask the app for `target` on behalf of `req`, recording the wait for its
 *  response headers, or for the failure when it never answered. */
export async function fetchFromApp(
  req: Request,
  target: URL,
  init: RequestInit,
): Promise<Response> {
  const startedAt = performance.now();
  let reached: Reached = 'no answer';
  try {
    const up = await appFetch(target, init);
    reached = 'headers';
    return up;
  } finally {
    waits.set(req, { ms: performance.now() - startedAt, reached });
  }
}

/** Run `read`, which buffers the body of the response to `req`, and add its
 *  wait when that body is still arriving from the app. Any other body is one
 *  this server already holds. */
export async function readAppBody<T>(req: Request, read: () => Promise<T>): Promise<T> {
  const wait = waits.get(req);
  if (wait?.reached !== 'headers') return read();
  const startedAt = performance.now();
  try {
    return await read();
  } finally {
    wait.ms += performance.now() - startedAt;
    wait.reached = 'headers and body';
  }
}

/**
 * What the `[timing]` line adds for `req`: ` app=7800ms (headers and body)`,
 * or nothing when no app was asked. `headers` alone means the body was
 * streamed on to the reader, and is in neither the total nor this number.
 */
export function appWaitSuffix(req: Request): string {
  const wait = waits.get(req);
  return wait ? ` app=${Math.round(wait.ms)}ms (${wait.reached})` : '';
}
