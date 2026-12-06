/**
 * `app-page-check.ts`: which app addresses are a static server's list of a
 * folder rather than a page. Driven with a fake fetch, so each answer an app
 * server can give is built directly.
 */
import { describe, expect, it } from 'bun:test';
import { appUpstreamFor, isAppListingAt, isDirectoryListing } from '../src/app-page-check.ts';

const WS = 'harborlight';
const APP = { type: 'app', sourceUrl: 'http://127.0.0.1:4100' };
const peekMeta = (id: string) =>
  id === 'riverbend-site'
    ? APP
    : id === 'saltmarsh-prefixed'
      ? { ...APP, appServesPrefix: true }
      : id === 'quay-doc'
        ? { type: 'markdown', sourceUrl: '/tmp/quay.md' }
        : undefined;
const door = (id: string, tail: string) => `/workspaces/${WS}/apps/${id}/${tail}`;
const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

describe('isDirectoryListing', () => {
  it("reads the listing titles of Python's http.server, serve and nginx", () => {
    expect(isDirectoryListing('<title>Directory listing for /muni-ewt/</title>')).toBe(true);
    expect(isDirectoryListing('<html><head><TITLE>Index of /site/</TITLE>')).toBe(true);
    expect(isDirectoryListing('<title> Index of / </title>')).toBe(true);
  });
  it('leaves a page whose words only mention an index alone', () => {
    expect(isDirectoryListing('<title>Muni wait times</title><p>Index of routes</p>')).toBe(false);
    expect(isDirectoryListing('<title>Indexing the Riverbend line</title>')).toBe(false);
    expect(isDirectoryListing('<title>Index of Recipes</title>')).toBe(false);
    expect(isDirectoryListing('<title>Files within /muni-ewt/</title>')).toBe(true);
  });
});

describe('appUpstreamFor', () => {
  it("maps a board address under an app's door to the app server", () => {
    expect(appUpstreamFor(WS, door('riverbend-site', 'muni-ewt/'), { peekMeta })?.href).toBe(
      'http://127.0.0.1:4100/muni-ewt/',
    );
    expect(appUpstreamFor(WS, door('riverbend-site', '?tab=2'), { peekMeta })?.href).toBe(
      'http://127.0.0.1:4100/?tab=2',
    );
  });
  it('keeps the board prefix for an app started under it', () => {
    expect(appUpstreamFor(WS, door('saltmarsh-prefixed', 'a/'), { peekMeta })?.pathname).toBe(
      `/workspaces/${WS}/apps/saltmarsh-prefixed/a/`,
    );
  });
  it('names nothing for a board page, a non-app doc, another board or a path out of the app', () => {
    expect(appUpstreamFor(WS, `/workspaces/${WS}/library?list=files`, { peekMeta })).toBeNull();
    expect(appUpstreamFor(WS, door('quay-doc', ''), { peekMeta })).toBeNull();
    expect(appUpstreamFor(WS, door('unknown', ''), { peekMeta })).toBeNull();
    expect(appUpstreamFor(WS, '/workspaces/w-other/apps/riverbend-site/', { peekMeta })).toBeNull();
    expect(appUpstreamFor(WS, door('riverbend-site', '..%2F..%2Fetc/'), { peekMeta })).toBeNull();
  });
});

describe('isAppListingAt', () => {
  const asked: string[] = [];
  const check = (answer: () => Promise<Response>, tail = 'muni-ewt/') =>
    isAppListingAt(WS, door('riverbend-site', tail), {
      peekMeta,
      fetch: async (url) => {
        asked.push(url.href);
        return answer();
      },
    });

  it('is true for a listing and asks the app server for that address', async () => {
    asked.length = 0;
    expect(await check(async () => html('<title>Directory listing for /muni-ewt/</title>'))).toBe(
      true,
    );
    expect(asked).toEqual(['http://127.0.0.1:4100/muni-ewt/']);
  });

  it('is false for a page, an error page, plain text, and a server that does not answer', async () => {
    expect(await check(async () => html('<title>Muni wait times</title>'))).toBe(false);
    expect(await check(async () => html('<title>Index of /x/</title>', 404))).toBe(false);
    expect(
      await check(
        async () =>
          new Response('<title>Index of /x/</title>', {
            headers: { 'content-type': 'text/plain' },
          }),
      ),
    ).toBe(false);
    expect(
      await check(async () => {
        throw new TypeError('connection refused');
      }),
    ).toBe(false);
  });

  it("follows a folder's slash redirect on the app's own server, and no other", async () => {
    const answers: Record<string, () => Response> = {
      'http://127.0.0.1:4100/muni-ewt': () =>
        new Response(null, { status: 301, headers: { location: '/muni-ewt/' } }),
      'http://127.0.0.1:4100/muni-ewt/': () =>
        html('<title>Directory listing for /muni-ewt/</title>'),
      'http://127.0.0.1:4100/away': () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:4200/muni-ewt/' },
        }),
      'http://127.0.0.1:4100/loop': () =>
        new Response(null, { status: 302, headers: { location: '/loop' } }),
    };
    const seen: string[] = [];
    const at = (tail: string) =>
      isAppListingAt(WS, door('riverbend-site', tail), {
        peekMeta,
        fetch: async (url) => {
          seen.push(url.href);
          return (answers[url.href] ?? (() => html('<title>Muni</title>')))();
        },
      });
    expect(await at('muni-ewt')).toBe(true);
    expect(seen).toEqual(['http://127.0.0.1:4100/muni-ewt', 'http://127.0.0.1:4100/muni-ewt/']);
    seen.length = 0;
    expect(await at('away')).toBe(false);
    expect(seen).toEqual(['http://127.0.0.1:4100/away']);
    seen.length = 0;
    expect(await at('loop')).toBe(false);
    expect(seen.length).toBe(4);
  });

  it('asks nothing for an address that is not an app page', async () => {
    asked.length = 0;
    expect(
      await isAppListingAt(WS, `/workspaces/${WS}/home`, {
        peekMeta,
        fetch: async (url) => {
          asked.push(url.href);
          return html('<title>Index of /</title>');
        },
      }),
    ).toBe(false);
    expect(asked).toEqual([]);
  });
});
