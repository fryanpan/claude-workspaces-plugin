/**
 * Finding the server, and what happens when it answers badly.
 *
 * Both behaviours in here were previously unreachable: they lived in `mcp.ts`,
 * which starts an MCP server on import, so no test could call them. Each one
 * exists because of a specific field failure, and each is asserted here
 * against the failure rather than against the shape of the code.
 */
import { describe, expect, it } from 'vitest';
import { type DiscoveryDeps, createHttp, err, ok, resolveBaseUrl } from '../src/http-client.ts';

/** A discovery world where nothing exists and no env var is set. */
function emptyWorld(over: Partial<DiscoveryDeps> = {}): DiscoveryDeps {
  return {
    env: {},
    homedir: () => '/home/tester',
    existsSync: () => false,
    readFileSync: () => {
      throw new Error('no such file');
    },
    ...over,
  };
}

/** A world whose single discovery file holds `body`. */
function worldWithDiscovery(body: string, over: Partial<DiscoveryDeps> = {}): DiscoveryDeps {
  return emptyWorld({
    existsSync: () => true,
    readFileSync: () => body,
    ...over,
  });
}

describe('resolveBaseUrl', () => {
  it('prefers the environment override over any discovery file', () => {
    const deps = worldWithDiscovery(JSON.stringify({ port: 9999 }), {
      env: { CW_BASE_URL: 'http://staging.invalid:8788' },
    });
    expect(resolveBaseUrl(deps)).toBe('http://staging.invalid:8788');
  });

  it('reads the port out of the discovery file when no override is set', () => {
    expect(resolveBaseUrl(worldWithDiscovery(JSON.stringify({ port: 8787 })))).toBe(
      'http://127.0.0.1:8787',
    );
  });

  it('honours a non-default port, which is the whole reason discovery exists', () => {
    expect(resolveBaseUrl(worldWithDiscovery(JSON.stringify({ port: 51234 })))).toBe(
      'http://127.0.0.1:51234',
    );
  });

  /**
   * THE FAILURE THIS GUARDS. 8787 used to be a silent fallback, and on a
   * machine where another MCP server had taken that port every tool call went
   * to the wrong process and answered plausible nonsense. Absent discovery
   * must be loud.
   */
  it('throws rather than guessing a port when there is no discovery file', () => {
    expect(() => resolveBaseUrl(emptyWorld())).toThrow(/server not found/);
  });

  it('names both places it looked, so the message is actionable', () => {
    let message = '';
    try {
      resolveBaseUrl(emptyWorld());
    } catch (e) {
      message = (e as Error).message;
    }
    // Not a literal path: the candidates come from machine-paths, and what
    // matters is that the message points at the home directory it searched
    // and at the escape hatch.
    expect(message).toContain('/home/tester');
    expect(message).toContain('CW_BASE_URL');
  });

  it('throws on a corrupt discovery file instead of half-resolving it', () => {
    expect(() => resolveBaseUrl(worldWithDiscovery('{not json'))).toThrow(/server not found/);
  });

  it('throws when the discovery file parses but carries no port', () => {
    expect(() => resolveBaseUrl(worldWithDiscovery(JSON.stringify({ pid: 42 })))).toThrow(
      /server not found/,
    );
  });

  /**
   * Resolution happens per call, not once at module load. The stdio child
   * outlives server restarts — sometimes by days — and a restart can move the
   * port. A frozen base URL would send every later call into a closed socket.
   */
  it('re-reads discovery on every call, so a restarted server on a new port is followed', () => {
    let port = 8787;
    const deps = emptyWorld({
      existsSync: () => true,
      readFileSync: () => JSON.stringify({ port }),
    });
    expect(resolveBaseUrl(deps)).toBe('http://127.0.0.1:8787');
    port = 8790;
    expect(resolveBaseUrl(deps)).toBe('http://127.0.0.1:8790');
  });
});

/** A fetch fake that records its calls and replays scripted responses. */
function fakeFetch(script: Array<{ status: number; body: string }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let i = 0;
  const fn = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = script[Math.min(i, script.length - 1)];
    i += 1;
    // A 204/304 carries no body — the platform `Response` constructor
    // rejects one, so the script's body for those statuses is dropped here
    // rather than written as `''` at every call site. `res.text()` on a null
    // body is `''`, which is exactly what the empty-200 case asserts about.
    const bodyless = next.status === 204 || next.status === 304 || next.status === 205;
    return new Response(bodyless ? null : next.body, { status: next.status });
  };
  return { fn, calls };
}

describe('createHttp', () => {
  it('sends the method and joins the path onto the resolved base URL', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: '{"ok":true}' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    await http('GET', '/api/docs');
    expect(calls[0].url).toBe('http://localhost:8787/api/docs');
    expect(calls[0].init?.method).toBe('GET');
  });

  it('serialises a body and declares it JSON', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: '{}' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    await http('POST', '/api/tasks', { title: 'ship it' });
    expect(calls[0].init?.body).toBe('{"title":"ship it"}');
    expect(calls[0].init?.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('sends no body and no content-type when there is nothing to send', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: '{}' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    await http('GET', '/api/docs');
    expect(calls[0].init?.body).toBeUndefined();
    expect(calls[0].init?.headers).toEqual({});
  });

  it('returns the parsed JSON body', async () => {
    const { fn } = fakeFetch([{ status: 200, body: '{"docId":"d-1","threads":[]}' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    expect(await http('GET', '/api/docs/d-1')).toEqual({ docId: 'd-1', threads: [] });
  });

  it('retries once, re-asking for the token, when the server requires one it did not get', async () => {
    // The session's mint failed, so the call went out bare; the server
    // refused it before the route ran. One retry, with the header asked for
    // again, is the whole recovery.
    const refused = JSON.stringify({ error: 'agent-token-required', message: 'present one' });
    const { fn, calls } = fakeFetch([
      { status: 401, body: refused },
      { status: 200, body: '{"watches":[]}' },
    ]);
    let asked = 0;
    const http = createHttp(
      () => 'http://localhost:8787',
      fn,
      async (): Promise<Record<string, string>> =>
        ++asked === 1 ? {} : { authorization: 'Bearer at1.agent-mira.mac' },
    );
    expect(await http('GET', '/api/agents/agent-mira/watches')).toEqual({ watches: [] });
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.headers).toEqual({ authorization: 'Bearer at1.agent-mira.mac' });
  });

  it('does not retry any other 401', async () => {
    // A write that a sign-in gate refused is not the token's business, and
    // repeating a POST is never free.
    const { fn, calls } = fakeFetch([{ status: 401, body: '{"error":"sign-in-required"}' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    await expect(http('POST', '/api/tasks', { title: 'x' })).rejects.toThrow(/401/);
    expect(calls).toHaveLength(1);
  });

  it('returns an empty object for an empty 200, rather than throwing on the parse', async () => {
    const { fn } = fakeFetch([{ status: 204, body: '' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    expect(await http('DELETE', '/api/docs/d-1')).toEqual({});
  });

  /**
   * THE FAILURE THIS GUARDS. The server's catch-all answers an unmatched
   * route with the bare string `not found`, which is not JSON. Parsing before
   * checking the status turned every 404 into a `SyntaxError` about an
   * unexpected token, and the actual news — wrong path — never reached the
   * agent.
   */
  it('reports the status and the route on a 404 whose body is not JSON', async () => {
    const { fn } = fakeFetch([{ status: 404, body: 'not found' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    await expect(http('POST', '/api/typo')).rejects.toThrow(/POST \/api\/typo/);
    await expect(http('POST', '/api/typo')).rejects.toThrow(/404/);
    // And specifically NOT a JSON parse error, which is what buried it.
    await expect(http('POST', '/api/typo')).rejects.not.toThrow(/JSON/);
  });

  it('surfaces a 500 body verbatim, since that is where the server explains itself', async () => {
    const { fn } = fakeFetch([{ status: 500, body: 'doc d-1 has no bound path' }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    await expect(http('POST', '/api/docs/d-1/reparse')).rejects.toThrow(
      /doc d-1 has no bound path/,
    );
  });

  /**
   * THE FAILURE THIS GUARDS. A client a release behind calls addresses the
   * cutover deleted, and the server answers 410 with a sentence saying so.
   * Pasting the whole JSON body into the tool error buries that sentence
   * among fields nobody reads, and the agent takes the same "my board is
   * gone" reading the bare 404 gave it.
   */
  it('leads a stale-client failure with the server sentence, not its JSON', async () => {
    const body = JSON.stringify({
      error: 'gone',
      reason: 'stale-client',
      path: '/workspaces/w-1/tasks',
      serverVersion: '0.1.189',
      message: 'The board is not missing. Update the plugin, then restart the session.',
    });
    const { fn } = fakeFetch([{ status: 410, body }]);
    const http = createHttp(() => 'http://localhost:8787', fn);
    await expect(http('GET', '/api/workspaces/w-1/tasks')).rejects.toThrow(
      'GET /api/workspaces/w-1/tasks → 410: The board is not missing. Update the plugin, then restart the session.',
    );
  });

  it('leaves every other failure body alone, including a 410 that is not this one', async () => {
    for (const body of [
      JSON.stringify({ error: 'gone', detail: 'the share expired' }),
      'not found',
    ]) {
      const { fn } = fakeFetch([{ status: 410, body }]);
      const http = createHttp(() => 'http://localhost:8787', fn);
      await expect(http('GET', '/x')).rejects.toThrow(body);
    }
  });

  it('resolves the base URL per call, so a moved server is followed mid-session', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: '{}' }]);
    let base = 'http://localhost:8787';
    const http = createHttp(() => base, fn);
    await http('GET', '/a');
    base = 'http://localhost:8790';
    await http('GET', '/b');
    expect(calls.map((c) => c.url)).toEqual(['http://localhost:8787/a', 'http://localhost:8790/b']);
  });

  it('propagates a resolver that cannot find the server, rather than calling fetch', async () => {
    let fetched = 0;
    const http = createHttp(
      () => {
        throw new Error('claude-workspaces server not found');
      },
      async () => {
        fetched += 1;
        return new Response('{}');
      },
    );
    await expect(http('GET', '/api/docs')).rejects.toThrow(/server not found/);
    expect(fetched).toBe(0);
  });
});

describe('tool results', () => {
  it('ok carries the data as compact JSON text', () => {
    const r = ok({ docId: 'd-1', threads: [{ id: 't-1' }] });
    expect(r.content[0].type).toBe('text');
    expect(JSON.parse(r.content[0].text)).toEqual({ docId: 'd-1', threads: [{ id: 't-1' }] });
    // Compact: the model reads every byte on its next step, and indentation
    // was 12–40% of a read (server-edge.md, "What a tool call costs").
    expect(r.content[0].text).toBe('{"docId":"d-1","threads":[{"id":"t-1"}]}');
  });

  it('ok has no error flag, which is what a client branches on', () => {
    expect('isError' in ok({})).toBe(false);
  });

  it('err flags the failure and passes the message through unchanged', () => {
    const r = err('unknown tool: watch_dock');
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe('unknown tool: watch_dock');
  });
});

describe('ok: a review item mock excerpt', () => {
  it('reaches the agent as its size and height, never its HTML, history included', () => {
    const html = '<div style="padding:8px"><b>Riverbend sign-up</b></div>';
    const task = {
      id: 't-1',
      reviews: [
        {
          id: 'r-1',
          review: { headline: 'Which header?', excerpt: { html, height: 180 } },
          revisions: [{ headline: 'old', excerpt: { html: '<p>first round</p>' } }],
        },
      ],
    };
    const text = ok({ tasks: [task] }).content[0]?.text ?? '';
    expect(text).not.toContain('Riverbend sign-up');
    expect(text).not.toContain('first round');
    const back = JSON.parse(text);
    expect(back.tasks[0].reviews[0].review.excerpt).toEqual({ chars: html.length, height: 180 });
    expect(back.tasks[0].reviews[0].revisions[0].excerpt.chars).toBe('<p>first round</p>'.length);
    // Control: the rest of the item is untouched.
    expect(back.tasks[0].reviews[0].review.headline).toBe('Which header?');
  });
});
