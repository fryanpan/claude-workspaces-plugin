import { describe, expect, it } from 'vitest';
import {
  EXCERPT_CSP,
  EXCERPT_LIMITS,
  applyReviewRevision,
  checkReviewPayload,
  excerptSrcdoc,
  readReviewPayload,
  readTaskReviewItem,
} from '../src/index.ts';
import type { ReviewPayload } from '../src/index.ts';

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
      { html: 'x'.repeat(EXCERPT_LIMITS.readMaxChars + 1) },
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
});
