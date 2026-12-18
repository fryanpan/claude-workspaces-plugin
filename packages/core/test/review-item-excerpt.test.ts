import { describe, expect, it } from 'vitest';
import {
  EXCERPT_CSP,
  EXCERPT_LIMITS,
  EXCERPT_REVISIONS_MAX,
  agentExcerptView,
  applyReviewRevision,
  checkReviewPayload,
  excerptSrcdoc,
  readReviewPayload,
  readTaskReviewItem,
} from '../src/index.ts';
import type { ReviewItemRevision, ReviewPayload } from '../src/index.ts';

/**
 * The part of a mock an ask is about: what the gate refuses, what a read
 * keeps, what a revision does with it, and the document the card's frame
 * loads. The card renders through `excerptSrcdoc`, so these are the rules the
 * frame actually runs under.
 */

const FORM = '<div style="padding:8px"><b>Create your account</b><button>Sign up</button></div>';

const ASK: ReviewPayload = {
  shape: 'review',
  headline: 'Does the trial banner read right above sign-up?',
  detail: 'The banner moved above the fold. [Open the mock](https://example.com/mock)',
};

describe('the gate', () => {
  it('accepts an excerpt with a height, and stores it through the reader', () => {
    const raw = { ...ASK, excerpt: { html: FORM, height: 180 } };
    expect(checkReviewPayload(raw).ok).toBe(true);
    expect(readReviewPayload(raw)?.excerpt).toEqual({ html: FORM, height: 180 });
  });

  it('refuses an excerpt that is not an object, is empty, or has no html', () => {
    for (const excerpt of ['<div/>', { html: '' }, { html: '   ' }, {}, { html: 7 }, []]) {
      const check = checkReviewPayload({ ...ASK, excerpt });
      expect(check.ok, JSON.stringify(excerpt)).toBe(false);
      expect(check.errors.join(' ')).toContain('review.excerpt');
    }
  });

  it('refuses html past the cap, and names the cap', () => {
    const html = 'x'.repeat(EXCERPT_LIMITS.htmlMaxChars + 1);
    const check = checkReviewPayload({ ...ASK, excerpt: { html } });
    expect(check.ok).toBe(false);
    expect(check.errors.join(' ')).toContain(String(EXCERPT_LIMITS.htmlMaxChars));
    // At the cap exactly is accepted: the limit is inclusive.
    const atCap = 'x'.repeat(EXCERPT_LIMITS.htmlMaxChars);
    expect(checkReviewPayload({ ...ASK, excerpt: { html: atCap } }).ok).toBe(true);
  });

  it('refuses a height outside 60 to 600 or not a whole number', () => {
    for (const height of [59, 601, 120.5, '200', -1]) {
      expect(checkReviewPayload({ ...ASK, excerpt: { html: FORM, height } }).ok).toBe(false);
    }
    for (const height of [60, 600]) {
      expect(checkReviewPayload({ ...ASK, excerpt: { html: FORM, height } }).ok).toBe(true);
    }
  });
});

describe('the reader', () => {
  it('drops a stored excerpt that would not render, and keeps the rest of the item', () => {
    for (const excerpt of [
      { html: '' },
      'html',
      { html: 'x'.repeat(EXCERPT_LIMITS.htmlMaxChars + 1) },
    ]) {
      const read = readReviewPayload({ ...ASK, excerpt });
      expect(read?.headline).toBe(ASK.headline);
      expect(read?.excerpt).toBeUndefined();
    }
  });

  it('clamps a stored height into range rather than dropping the excerpt', () => {
    expect(readReviewPayload({ ...ASK, excerpt: { html: FORM, height: 5000 } })?.excerpt).toEqual({
      html: FORM,
      height: EXCERPT_LIMITS.heightMax,
    });
  });

  it('carries the excerpt on a ticket item read back from storage', () => {
    const item = readTaskReviewItem({
      id: 'r-1',
      review: { ...ASK, excerpt: { html: FORM } },
      by: 'Builder',
      ts: 1,
    });
    expect(item?.review.excerpt?.html).toBe(FORM);
  });
});

describe('a revision', () => {
  const at = { by: 'Builder', at: 10 };
  const filed = readReviewPayload({ ...ASK, excerpt: { html: FORM } }) as ReviewPayload;

  it('that changes only the excerpt is a revision, and keeps the old excerpt', () => {
    const next = `${FORM}<p>Start a trial below the button.</p>`;
    const res = applyReviewRevision(filed, { excerpt: { html: next } }, at);
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.next.excerpt?.html).toBe(next);
    expect(res.next.headline).toBe(ASK.headline);
    expect(res.previous.excerpt?.html).toBe(FORM);
  });

  it('adds an excerpt to an item filed without one', () => {
    const res = applyReviewRevision(ASK, { excerpt: { html: FORM, height: 200 } }, at);
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.next.excerpt).toEqual({ html: FORM, height: 200 });
    expect(res.previous.excerpt).toBeUndefined();
  });

  it('refuses an oversize excerpt, and the same excerpt again', () => {
    const big = applyReviewRevision(
      filed,
      { excerpt: { html: 'x'.repeat(EXCERPT_LIMITS.htmlMaxChars + 1) } },
      at,
    );
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.error).toBe('bad-review');
    const same = applyReviewRevision(filed, { excerpt: { html: FORM } }, at);
    expect(same.ok).toBe(false);
    if (!same.ok) expect(same.error).toBe('no-change');
  });

  it('keeps the excerpt when only the words change', () => {
    const res = applyReviewRevision(filed, { detail: 'The banner sits below the button now.' }, at);
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.next.excerpt?.html).toBe(FORM);
    // An unchanged excerpt is not copied into the history once per revision.
    expect(res.previous.excerpt).toBeUndefined();
  });

  it('clears the excerpt with null, filing the old one in the history', () => {
    const res = applyReviewRevision(filed, { excerpt: null }, at);
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.next.excerpt).toBeUndefined();
    expect(res.previous.excerpt?.html).toBe(FORM);
    const again = applyReviewRevision(ASK, { excerpt: null }, at);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toBe('no-change');
  });

  it('refuses to file one excerpt past the history cap, and deletes none', () => {
    const old = (n: number): ReviewItemRevision[] =>
      Array.from({ length: n }, (_, i) => ({
        at: i,
        by: 'Builder',
        headline: 'h',
        excerpt: { html: `<p>${i}</p>` },
      }));
    const next = { excerpt: { html: '<p>new</p>' } };
    const full = applyReviewRevision(filed, next, {
      ...at,
      history: old(EXCERPT_REVISIONS_MAX),
    });
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.message).toContain('raise a new item');
    // One under the cap still files; so does a words-only change at the cap.
    expect(
      applyReviewRevision(filed, next, { ...at, history: old(EXCERPT_REVISIONS_MAX - 1) }).ok,
    ).toBe(true);
    expect(
      applyReviewRevision(
        filed,
        { headline: 'Is the Saltmarsh banner clear?' },
        { ...at, history: old(EXCERPT_REVISIONS_MAX) },
      ).ok,
    ).toBe(true);
    // A doc-thread item keeps its history on the payload; the cap reads it there.
    const onPayload = { ...filed, revisions: old(EXCERPT_REVISIONS_MAX) };
    expect(applyReviewRevision(onPayload, next, at).ok).toBe(false);
  });
});

describe('what an agent reads back', () => {
  it('sees the size and height of every excerpt, never the HTML', () => {
    const item = {
      review: {
        ...ASK,
        excerpt: { html: FORM, height: 180 },
        revisions: [{ headline: 'h', excerpt: { html: '<p>old</p>' } }],
      },
    };
    const text = JSON.stringify(item, agentExcerptView);
    expect(text).not.toContain('Create your account');
    expect(text).not.toContain('<p>old</p>');
    const back = JSON.parse(text);
    expect(back.review.excerpt).toEqual({ chars: FORM.length, height: 180 });
    expect(back.review.revisions[0].excerpt).toEqual({
      chars: 10,
      height: EXCERPT_LIMITS.heightDefault,
    });
    // The same function as a reviver, the way a channel frame is parsed.
    const parsed = JSON.parse(JSON.stringify(item), agentExcerptView);
    expect(parsed.review.excerpt).toEqual({ chars: FORM.length, height: 180 });
    // A string field that happens to be named excerpt is left alone.
    expect(JSON.stringify({ excerpt: 'a quote' }, agentExcerptView)).toBe('{"excerpt":"a quote"}');
  });
});

describe('the document the frame loads', () => {
  it('opens with the CSP, before any of the excerpt', () => {
    const doc = excerptSrcdoc('<p>hi</p>');
    const csp = doc.indexOf(EXCERPT_CSP);
    expect(csp).toBeGreaterThan(-1);
    expect(csp).toBeLessThan(doc.indexOf('<p>hi</p>'));
    expect(EXCERPT_CSP).toContain("default-src 'none'");
  });

  it('turns meta and base tags in the excerpt into inert elements', () => {
    const doc = excerptSrcdoc(
      '<META http-equiv="refresh" content="0;url=https://example.com"><base href="https://example.com/"><p>x</p>',
    );
    const body = doc.slice(doc.indexOf('<body>'));
    expect(body).not.toMatch(/<meta\b/i);
    expect(body).not.toMatch(/<base\b/i);
    expect(body).toContain('<p>x</p>');
  });

  it('turns links, image-map areas, prefetch links and forms into inert elements', () => {
    const hostile = [
      '<a href="https://example.com/a">Sign up</a>',
      '<A\nhref="https://example.com/b">b</A>',
      '<map><area href="https://example.com/c"></map>',
      '<link rel="dns-prefetch" href="//example.com"><LINK rel=preconnect href="https://example.com">',
      '<form action="https://example.com/d"><button>Go</button></form>',
      '<svg><a href="https://example.com/e"><text>e</text></a></svg>',
    ].join('');
    const body = excerptSrcdoc(hostile).slice(excerptSrcdoc('').indexOf('<body>'));
    for (const tag of ['a', 'area', 'link', 'form']) {
      expect(body, tag).not.toMatch(new RegExp(`<${tag}(?=[\\s/>])`, 'i'));
    }
    expect(body).toContain('<x-a href="https://example.com/a">Sign up</x-a>');
    // Tags that only begin with those letters keep their names.
    expect(excerptSrcdoc('<abbr>x</abbr><address>y</address>')).toContain(
      '<abbr>x</abbr><address>y</address>',
    );
  });

  it('turns frames and embedded documents into inert elements', () => {
    const start = excerptSrcdoc('').indexOf('<body>');
    const body = excerptSrcdoc(
      [
        '<iframe srcdoc="&lt;p&gt;Riverbend&lt;/p&gt;"></iframe>',
        '<IFRAME\nsrcdoc="<iframe srcdoc=x></iframe>"></IFRAME>',
        '<frameset><frame src="https://example.com/f"></frameset>',
        '<object data="https://example.com/o"><p>Harborlight</p></object>',
        '<embed src="https://example.com/e"/>',
      ].join(''),
    ).slice(start);
    for (const tag of ['iframe', 'frame', 'object', 'embed']) {
      expect(body, tag).not.toMatch(new RegExp(`</?${tag}(?=[\\s/>])`, 'i'));
    }
    expect(body).toContain('<x-iframe srcdoc="&lt;p&gt;Riverbend&lt;/p&gt;"></x-iframe>');
    expect(body).toContain('<p>Harborlight</p>');
  });
});
