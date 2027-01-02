/** One reading of an app's page as a short string (`app-page-live/page-stamp.ts`). */
import { describe, expect, it } from 'bun:test';
import {
  ERROR_PAGE,
  READ_MAX_BYTES,
  pageFiles,
  pageStamp,
  servedStamp,
} from '../src/app-page-live/page-stamp.ts';

const file = new Headers({ 'last-modified': 'Mon, 05 Oct 2026 10:00:00 GMT' });
const written = new Headers();

describe('the stamp of a page', () => {
  it('moves with any byte of a file', () => {
    expect(pageStamp(file, 'opens 09:00')).toBe(pageStamp(file, 'opens 09:00') as string);
    expect(pageStamp(file, 'opens 09:00')).not.toBe(pageStamp(file, 'opens 10:00'));
  });

  it('leaves out a nonce, a clock and an epoch on a page written per request', () => {
    const at = (nonce: string, clock: string, epoch: string) =>
      `<script nonce="${nonce}">t=${epoch}</script><p>Made at ${clock}</p>`;
    const a = pageStamp(written, at('aaa', '10:01:59', '1790000000'));
    expect(pageStamp(written, at('bbb', '10:02:00', '1790000001123'))).toBe(a as string);
    expect(pageStamp(written, `${at('aaa', '10:01:59', '1790000000')}!`)).not.toBe(a);
    // A telephone number is not a time.
    expect(pageStamp(written, 'call 5550100200')).not.toBe(pageStamp(written, 'call 5550100201'));
  });

  it('goes by the headers past the reading cap, and by nothing when there are none', () => {
    const big = 'x'.repeat(READ_MAX_BYTES + 1);
    expect(servedStamp(200, written, big)).toBeNull();
    expect(servedStamp(200, file, big)).toBe(pageStamp(file, null) as string);
  });

  it('marks an error page, which any page read later differs from', () => {
    expect(servedStamp(500, file, 'broken')).toBe(ERROR_PAGE);
  });
});

describe('the files a page names', () => {
  it('lists scripts and stylesheets in order, once each', () => {
    const html =
      '<link rel="icon" href="i.png"><link href="a.css?v=1&amp;b=2" rel="stylesheet">' +
      '<!-- <script src="old.js"></script> --><script type="module" src=\'m.js\'></script>' +
      '<script>inline()</script><script src=m.js></script>';
    expect(pageFiles(html)).toEqual(['a.css?v=1&b=2', 'm.js']);
  });

  it('are read in one pass of a page that never closes what it opens', () => {
    // Trying again from each of these would not end within the test's time.
    for (const open of ['<!--', '<script "', "<link '", '<script ']) {
      expect(pageFiles(`<script src="a.js"></script>${open.repeat(150_000)}`)).toEqual(['a.js']);
    }
  });

  it('lists none for a page with a base address', () => {
    expect(pageFiles('<base href="/x/"><script src="m.js"></script>')).toEqual([]);
  });
});
