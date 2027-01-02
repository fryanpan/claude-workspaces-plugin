/**
 * The pure half of an attached app: which origins may be bound, which
 * proxied paths stay inside the app, and which headers cross the proxy.
 */
import { describe, expect, it } from 'bun:test';
import {
  LOOPBACK_RULE,
  appPrefix,
  isHtmlResponse,
  offeredSubprotocols,
  parseLoopbackOrigin,
  relayedLocation,
  relayedResponseHeaders,
  upstreamBase,
  upstreamRequestHeaders,
  upstreamSocketUrl,
  upstreamUrl,
} from '../src/app-proxy.ts';

const ORIGIN = 'http://127.0.0.1:4321';
const PREFIX = '/workspaces/w-1/apps/d-1/';

describe('parseLoopbackOrigin', () => {
  it('accepts both loopback spellings with a port, normalised', () => {
    expect(parseLoopbackOrigin('http://127.0.0.1:4321')).toEqual({ ok: true, origin: ORIGIN });
    expect(parseLoopbackOrigin(' http://localhost:5173/ ')).toEqual({
      ok: true,
      origin: 'http://localhost:5173',
    });
  });

  it('refuses everything else with the rule in words', () => {
    for (const bad of [
      undefined,
      '',
      'not a url',
      'https://127.0.0.1:4321',
      'http://example.com:4321',
      'http://10.0.0.5:4321',
      'http://[::1]:4321',
      'http://0.0.0.0:4321',
      'http://127.0.0.2:4321',
      'http://127.0.0.1',
      'http://127.0.0.1:4321/app',
      'http://127.0.0.1:4321/?q=1',
      'http://127.0.0.1:4321/#x',
      'http://user:pw@127.0.0.1:4321',
      'file:///etc/passwd',
    ]) {
      expect(parseLoopbackOrigin(bad)).toEqual({ ok: false, error: LOOPBACK_RULE });
    }
  });

  it("refuses this server's own port", () => {
    const r = parseLoopbackOrigin('http://localhost:8787', 8787);
    expect(r.ok).toBe(false);
    expect(parseLoopbackOrigin('http://localhost:8788', 8787).ok).toBe(true);
  });
});

describe('appPrefix', () => {
  it('ends in a slash and encodes both ids', () => {
    expect(appPrefix('w-1', 'd-1')).toBe(PREFIX);
    expect(appPrefix('w 1', 'd/1')).toBe('/workspaces/w%201/apps/d%2F1/');
  });
});

describe('upstreamUrl', () => {
  it('maps the tail onto the bound origin and keeps the query minus the frame flag', () => {
    expect(upstreamUrl(ORIGIN, '', '')?.href).toBe(`${ORIGIN}/`);
    expect(upstreamUrl(ORIGIN, 'events/2026/', '?a=1&cw-frame=1')?.href).toBe(
      `${ORIGIN}/events/2026/?a=1`,
    );
    expect(upstreamUrl(ORIGIN, '__reload', '?cw-frame=1')?.href).toBe(`${ORIGIN}/__reload`);
  });

  it('passes the query byte for byte, minus only the frame flag', () => {
    expect(upstreamUrl(ORIGIN, 'map', '?a=1&b=2&cw-frame=1')?.search).toBe('?a=1&b=2');
    expect(upstreamUrl(ORIGIN, 'map', '?c=37.7,-122.4&cw-frame=1&z=a%20b&flag')?.search).toBe(
      '?c=37.7,-122.4&z=a%20b&flag',
    );
    expect(upstreamUrl(ORIGIN, 'map', '?cw-frame=1')?.search).toBe('');
  });

  it('folds leading slashes, so a doubled slash cannot name another host', () => {
    expect(upstreamUrl(ORIGIN, '/__reload', '')?.href).toBe(`${ORIGIN}/__reload`);
    expect(upstreamUrl(ORIGIN, '//evil.example/x', '')?.href).toBe(`${ORIGIN}/evil.example/x`);
  });

  it('refuses any tail that could name another host or climb out', () => {
    for (const tail of [
      'a\\b',
      '..',
      'a/../b',
      '%2e%2e/x',
      'a/%2E',
      'a%2Fb',
      'a%5Cb',
      'a%00b',
      '%zz',
    ]) {
      expect(upstreamUrl(ORIGIN, tail, '')).toBeNull();
      // The same refusal with the prefix kept: the base is ours, the tail theirs.
      expect(upstreamUrl(ORIGIN, tail, '', PREFIX)).toBeNull();
    }
  });

  it("keeps the board's prefix for a dev server started under it", () => {
    expect(upstreamUrl(ORIGIN, '', '', PREFIX)?.href).toBe(`${ORIGIN}${PREFIX}`);
    expect(upstreamUrl(ORIGIN, '/src/main.ts', '?t=1&cw-frame=1', PREFIX)?.href).toBe(
      `${ORIGIN}${PREFIX}src/main.ts?t=1`,
    );
    expect(upstreamUrl(ORIGIN, '//evil.example/x', '', PREFIX)?.href).toBe(
      `${ORIGIN}${PREFIX}evil.example/x`,
    );
  });
});

describe('upstreamSocketUrl', () => {
  it("is the page's address on the ws scheme, with the app's query", () => {
    expect(upstreamSocketUrl(ORIGIN, '', '?token=a%2Bb', '/workspaces/w/apps/a/')?.href).toBe(
      'ws://127.0.0.1:4321/workspaces/w/apps/a/?token=a%2Bb',
    );
  });
  it("takes off the host page's mark, however it is spelled", () => {
    expect(upstreamSocketUrl(ORIGIN, '__hmr', '?cw-via=mock-frame&t=1')?.href).toBe(
      'ws://127.0.0.1:4321/__hmr?t=1',
    );
    expect(upstreamSocketUrl(ORIGIN, '__hmr', '?t=1&cw%2Dvia=mock-frame')?.href).toBe(
      'ws://127.0.0.1:4321/__hmr?t=1',
    );
  });
  it('refuses what upstreamUrl refuses', () => {
    expect(upstreamSocketUrl(ORIGIN, '%2F%2Fevil.example/', '')).toBeNull();
    expect(upstreamSocketUrl(ORIGIN, '..%2Fother', '')).toBeNull();
  });
});

describe('offeredSubprotocols', () => {
  it('reads a list, and nothing is an empty list', () => {
    expect(offeredSubprotocols('vite-hmr, graphql-ws')).toEqual(['vite-hmr', 'graphql-ws']);
    expect(offeredSubprotocols(null)).toEqual([]);
  });
  it("keeps a reader's widget token off the dev server", () => {
    expect(offeredSubprotocols('wt2.abc, vite-hmr, wt1.def')).toEqual(['vite-hmr']);
  });
  it('drops what is not a protocol name, and caps the list', () => {
    expect(offeredSubprotocols('a b, c\u0000d, ok')).toEqual(['ok']);
    expect(offeredSubprotocols(Array(20).fill('p').join(','))).toHaveLength(8);
  });
});

describe('upstreamBase', () => {
  it("is the app's prefix only when the app serves under it", () => {
    expect(upstreamBase({ appServesPrefix: true }, 'w-1', 'd-1')).toBe(PREFIX);
    expect(upstreamBase({}, 'w-1', 'd-1')).toBe('/');
    expect(upstreamBase({ appServesPrefix: false }, 'w-1', 'd-1')).toBe('/');
  });
});

describe('upstreamRequestHeaders', () => {
  it('forwards negotiation and resume headers, never who the reader is', () => {
    const out = upstreamRequestHeaders(
      new Headers({
        accept: 'text/event-stream',
        'last-event-id': '7',
        cookie: 'cw_session=secret',
        authorization: 'Bearer x',
        'cf-access-jwt-assertion': 'jwt',
        'accept-encoding': 'gzip, br',
        host: 'board.example',
      }),
    );
    expect(Object.fromEntries(out)).toEqual({
      accept: 'text/event-stream',
      'last-event-id': '7',
      'accept-encoding': 'identity',
    });
  });
});

describe('relayedResponseHeaders', () => {
  it('drops hop-by-hop, declared, cookie, length, encoding and framing headers', () => {
    const from = new Headers([
      ['content-type', 'text/css'],
      ['etag', '"abc"'],
      ['connection', 'keep-alive, x-private'],
      ['keep-alive', 'timeout=5'],
      ['x-private', 'yes'],
      ['transfer-encoding', 'chunked'],
      ['set-cookie', 'a=1'],
      ['content-length', '10'],
      ['content-encoding', 'gzip'],
      ['content-security-policy', "default-src 'self'"],
      ['x-frame-options', 'DENY'],
      ['strict-transport-security', 'max-age=1'],
    ]);
    const out = relayedResponseHeaders(from, ORIGIN, PREFIX);
    expect(Object.fromEntries(out)).toEqual({
      'cache-control': 'no-cache',
      'content-type': 'text/css',
      etag: '"abc"',
      'x-content-type-options': 'nosniff',
    });
  });

  it("keeps the app's own cache rule", () => {
    const own = new Headers({ 'cache-control': 'max-age=60' });
    expect(relayedResponseHeaders(own, ORIGIN, PREFIX).get('cache-control')).toBe('max-age=60');
  });

  it('moves a redirect on the bound origin under the prefix', () => {
    const out = relayedResponseHeaders(new Headers({ location: '/about/' }), ORIGIN, PREFIX);
    expect(out.get('location')).toBe(`${PREFIX}about/`);
  });
});

describe('relayedLocation', () => {
  it('keeps the app inside its prefix, and leaves a foreign host alone', () => {
    expect(relayedLocation(`${ORIGIN}/a?b=1#c`, ORIGIN, PREFIX)).toBe(`${PREFIX}a?b=1#c`);
    expect(relayedLocation(`${PREFIX}a`, ORIGIN, PREFIX)).toBe(`${PREFIX}a`);
    expect(relayedLocation('https://other.example/x', ORIGIN, PREFIX)).toBe(
      'https://other.example/x',
    );
  });
});

describe('isHtmlResponse', () => {
  it('reads the media type, not the parameters', () => {
    expect(isHtmlResponse(new Headers({ 'content-type': 'text/html; charset=utf-8' }))).toBe(true);
    expect(isHtmlResponse(new Headers({ 'content-type': 'application/xhtml+xml' }))).toBe(true);
    expect(isHtmlResponse(new Headers({ 'content-type': 'text/event-stream' }))).toBe(false);
    expect(isHtmlResponse(new Headers())).toBe(false);
  });
});
