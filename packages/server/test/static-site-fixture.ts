/**
 * A stand-in for a plain file server (Python's `http.server`) behind an
 * attached app, for the live-page tests: every file goes out with
 * `Last-Modified` in whole seconds and `Content-Length`, HEAD is answered,
 * and nothing says when a file changes. Files are held in memory. A file may
 * also be a function of the request, for a page written anew each time.
 * Fixtures are fictional.
 */

export interface StaticSite {
  origin: string;
  /** Write a file, as an editor saving it would. */
  put(path: string, body: string | (() => string)): void;
  /** Requests for a path so far. */
  asked(path: string): number;
  /** Every request target the server saw, query included. */
  targets(): string[];
  stop(): Promise<void>;
}

const TYPES: Record<string, string> = {
  css: 'text/css',
  js: 'text/javascript',
  json: 'application/json',
};

export function startStaticSite(files: Record<string, string | (() => string)>): StaticSite {
  const held = new Map<string, { body: string | (() => string); at: number }>();
  // Served as written a while ago, so that only a file put later looks new.
  for (const [path, body] of Object.entries(files)) held.set(path, { body, at: 0 });
  const targets: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url);
      targets.push(url.pathname + url.search);
      const f = held.get(url.pathname);
      if (!f) return new Response('not found', { status: 404 });
      const made = typeof f.body === 'function';
      const body = typeof f.body === 'function' ? f.body() : f.body;
      const type = TYPES[url.pathname.split('.').at(-1) ?? ''] ?? 'text/html; charset=utf-8';
      const headers: Record<string, string> = {
        'content-type': type,
        // A page written per request has no time of its own to give.
        ...(made ? {} : { 'last-modified': new Date(f.at).toUTCString() }),
      };
      return new Response(body, { headers });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    put: (path, body) => void held.set(path, { body, at: Date.now() }),
    asked: (path) => targets.filter((t) => t.split('?')[0] === path).length,
    targets: () => [...targets],
    stop: () => server.stop(true),
  };
}
