import { describe, expect, it } from 'vitest';
import { contextMatches, hasContext, pagePath, samePage } from '../src/anchor/context.ts';

describe('hasContext', () => {
  it('returns false for empty / undefined / null', () => {
    expect(hasContext(undefined)).toBe(false);
    expect(hasContext(null)).toBe(false);
    expect(hasContext({})).toBe(false);
  });

  it('returns true if url or view is set', () => {
    expect(hasContext({ url: '/a' })).toBe(true);
    expect(hasContext({ view: 'modal=x' })).toBe(true);
  });
});

describe('contextMatches', () => {
  it('legacy anchors (no context) match everywhere', () => {
    expect(contextMatches(undefined, { url: '/anywhere' })).toBe(true);
    expect(contextMatches(null, { url: '/anywhere', view: 'modal=x' })).toBe(true);
  });

  it('blocks when urls differ', () => {
    expect(contextMatches({ url: '/home' }, { url: '/pricing' })).toBe(false);
  });

  it('passes when urls match', () => {
    expect(contextMatches({ url: '/pricing' }, { url: '/pricing' })).toBe(true);
  });

  it('blocks when anchor has a view but current does not', () => {
    expect(contextMatches({ view: 'modal=x' }, { url: '/a' })).toBe(false);
  });

  it('blocks when views differ', () => {
    expect(contextMatches({ url: '/a', view: 'modal=x' }, { url: '/a', view: 'modal=y' })).toBe(
      false,
    );
  });

  it('passes when both fields match', () => {
    expect(contextMatches({ url: '/a', view: 'modal=x' }, { url: '/a', view: 'modal=x' })).toBe(
      true,
    );
  });

  it('ignores current.view if anchor.view is unset', () => {
    // You're sitting in a modal; the anchor was made on the base page
    // with no view declared. Pin still shows — the anchor doesn't care
    // about dynamic state.
    expect(contextMatches({ url: '/a' }, { url: '/a', view: 'modal=x' })).toBe(true);
  });
});

describe('samePage', () => {
  const map = '/workspaces/w-harbor/apps/d-map/transportation/convenience-map';

  it('reads a path with or without its trailing slash or index.html as one page', () => {
    const here = { url: `${map}/?cw-frame=1&view=-122.4,37.7,12` };
    expect(samePage({ url: `${map}?cw-frame=1` }, here)).toBe(true);
    expect(samePage({ url: `${map}/index.html?cw-frame=1` }, here)).toBe(true);
    expect(samePage({ url: `${map}/index.html#top` }, here)).toBe(true);
  });

  it('keeps other pages apart, and still asks a declared view to match', () => {
    const here = { url: `${map}/?cw-frame=1` };
    expect(samePage({ url: `${map}-overview/?cw-frame=1` }, here)).toBe(false);
    expect(samePage({ url: `${map}/timetable/` }, here)).toBe(false);
    expect(samePage({ url: `${map}/myindex.html` }, here)).toBe(false);
    expect(samePage({ url: `${map}/`, view: 'modal=card' }, here)).toBe(false);
    expect(samePage({ url: `${map}/` }, {})).toBe(false);
    expect(samePage({}, here)).toBe(false);
  });

  it('agrees with pagePath on every address', () => {
    const urls = [
      '/',
      '/?x=1',
      '/index.html',
      `${map}`,
      `${map}/`,
      `${map}/index.html?x=1`,
      `${map}#book`,
      `${map}/timetable`,
      `${map}/myindex.html`,
    ];
    for (const a of urls) {
      for (const b of urls) {
        expect(samePage({ url: a }, { url: b }), `${a} vs ${b}`).toBe(pagePath(a) === pagePath(b));
      }
    }
  });
});

describe('pagePath', () => {
  it('is the path, less a trailing slash or index.html', () => {
    expect(pagePath('/map/index.html?x=1')).toBe('/map');
    expect(pagePath('/map/?x=1#top')).toBe('/map');
    expect(pagePath('/map/timetable')).toBe('/map/timetable');
    expect(pagePath('/myindex.html')).toBe('/myindex.html');
  });

  it('reads the root as empty', () => {
    expect(pagePath('/?x=1')).toBe('');
    expect(pagePath('/index.html#top')).toBe('');
    expect(pagePath(undefined)).toBe(undefined);
  });
});
