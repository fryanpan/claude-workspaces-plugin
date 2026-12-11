/**
 * Which calls an app's page passes on for a page framed inside it: the ones
 * carrying the token this page was given, for an address inside its own app.
 * A page of somebody else's in a frame reads the same opaque origin as the
 * app's own, so the token is what tells them apart.
 *
 * The frames themselves, in a real browser, are `app-nested-browser.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { nestOf } from '../src/mock-nest.ts';

const DOOR = '/workspaces/w-harbor/apps/d-streets/';

function page(search = '', token = 'mine') {
  const replaced: string[] = [];
  const heard: ((ev: unknown) => void)[] = [];
  const parent = {};
  const win = {
    parent,
    location: new URL(`http://frames.harborlight.test${DOOR}fig/${search}`),
    history: {
      state: null,
      replaceState: (_s: unknown, _t: string, to: string) => replaced.push(to),
    },
    document,
    HTMLIFrameElement: class {},
    MutationObserver,
    Element,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (type === 'message') heard.push(fn);
    },
  };
  const nest = nestOf(win as unknown as Window & typeof globalThis, token);
  const sent: { msg: Record<string, unknown>; ports: Transferable[] }[] = [];
  nest?.install((msg, ports) => sent.push({ msg, ports }));
  /** A frame posts to this page; whether the app's own listeners hear it. */
  const post = (data: unknown, source: unknown = {}): boolean => {
    let stopped = false;
    const ev = { data, source, ports: ['port'], stopImmediatePropagation: () => (stopped = true) };
    for (const fn of heard) fn(ev);
    return !stopped;
  };
  return { nest, sent, post, replaced, parent };
}

const call = (over: Record<string, unknown> = {}) => ({
  cw: 'relay',
  kind: 'fetch',
  nest: 'mine',
  url: `${DOOR}api/berths`,
  ...over,
});

describe("an app's page holding a page of its own", () => {
  it("passes on that page's call to the app, and the app never hears it", () => {
    const p = page();
    expect(p.post(call())).toBe(false);
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0]?.msg).toMatchObject({ kind: 'fetch', url: `${DOOR}api/berths` });
    expect(p.sent[0]?.ports).toEqual(['port']);
  });

  it("passes on nothing from another app's page, which has no token of this one's", () => {
    const p = page();
    for (const nest of [undefined, '', 'another']) p.post(call({ nest }));
    expect(p.sent).toEqual([]);
  });

  it('passes on nothing that is not about this app', () => {
    const p = page();
    for (const url of [
      '/workspaces/w-harbor/docs/d-streets/threads',
      '/workspaces/w-harbor/apps/d-riverbend/',
      `${DOOR}../d-riverbend/`,
      `http://elsewhere.test${DOOR}`,
      7,
    ]) {
      p.post(call({ url }));
    }
    expect(p.sent).toEqual([]);
  });

  it('passes on nothing the page holding it sends, and leaves every other message alone', () => {
    const p = page();
    p.post(call(), p.parent);
    expect(p.post({ hello: 'app' })).toBe(true);
    expect(p.sent).toEqual([]);
  });
});

describe("an app's page changing a picture", () => {
  it('leaves its address as the app wrote it', async () => {
    page();
    const img = document.createElement('img');
    document.body.append(img);
    const to = `http://frames.harborlight.test${DOOR}b.png`;
    // Heard after the page's own observer, which was there first.
    const heard = new Promise<void>((done) => {
      new MutationObserver(() => done()).observe(img, { attributes: true });
    });
    img.setAttribute('src', to);
    await heard;
    expect(img.getAttribute('src')).toBe(to);
  });
});

describe("a page inside the app's own page", () => {
  it('takes its token off its address, and signs the calls it passes up with it', () => {
    const p = page('?story&cw-frame=1&cw-nest=theirs');
    expect(p.replaced).toEqual([`${DOOR}fig/?story`]);
    expect(p.nest?.up).toBe('theirs');
    p.post(call());
    expect(p.sent[0]?.msg.nest).toBe('theirs');
  });
});

describe("a page that is not an app's", () => {
  it('has no nesting', () => {
    expect(
      nestOf({ location: new URL('http://b.test/workspaces/w/mockups/d') } as never, 'x'),
    ).toBe(null);
    expect(page('', '').nest).toBe(null);
  });
});
