/** The look at a dev server as it is attached, against servers that answer. */
import { afterAll, describe, expect, it } from 'bun:test';
import { probeApp } from '../src/app-attach-probe.ts';
import { startStaticSite } from './static-site-fixture.ts';

const site = startStaticSite({
  '/': '<h1>Harborlight</h1>',
  '/data.json': '{}',
  '/long.html': 'x'.repeat(2 * 1024 * 1024 + 1),
});
afterAll(() => site.stop());

describe('the first look at an app', () => {
  it('reads the page it will judge the links of', async () => {
    expect(await probeApp(`${site.origin}/`)).toEqual({
      reachable: true,
      html: '<h1>Harborlight</h1>',
    });
  });

  it('has no page for an error, for anything but HTML, or for a page past the cap', async () => {
    for (const path of ['/missing', '/data.json', '/long.html']) {
      expect(await probeApp(`${site.origin}${path}`)).toEqual({ reachable: true, html: null });
    }
  });

  it('says so when nothing answers', async () => {
    const gone = startStaticSite({});
    await gone.stop();
    expect(await probeApp(`${gone.origin}/`)).toEqual({ reachable: false, html: null });
  });
});
