/**
 * What one reading of an attached app's page or file says, as a short string:
 * two readings with the same stamp are the same version.
 *
 * The same function stamps the page as it is served to a reader and as the
 * watch reads it (`page-watch.ts`), so the two can be compared.
 *
 * A dev server that sends `Last-Modified` is serving a file, and the text is
 * stamped as it is. One that does not may be writing the page per request, so
 * what such a page commonly says anew each time is left out first: a CSP
 * nonce, a clock time and an epoch number. The cost is that an edit to
 * nothing but a clock time is not seen on that server.
 */
import { createHash } from 'node:crypto';
import { attrOf } from '../mockup-frame-scripts.ts';

/** The most of one file that is read. Past it, the headers alone are compared. */
export const READ_MAX_BYTES = 1024 * 1024;

/** Scripts and stylesheets followed per page. */
export const PAGE_FILES_MAX = 6;

/** What the page served to a reader is marked with when it was an error page. */
export const ERROR_PAGE = 'error';

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 16);

const MOVING = [
  /\bnonce=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
  /\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/g,
  /\b1[5-9]\d{8}(?:\d{3})?\b/g,
];

/** The headers that name a version, as one string, or null when there are none. */
export function validatorsOf(h: Headers): string | null {
  const etag = h.get('etag');
  const modified = h.get('last-modified');
  if (!etag && !modified) return null;
  return [etag, modified, h.get('content-length')].join('|');
}

/** `text` is null for a body past `READ_MAX_BYTES`, which only its headers
 *  can stamp. Null: nothing to compare. */
export function pageStamp(h: Headers, text: string | null): string | null {
  if (text === null) {
    const v = validatorsOf(h);
    return v === null ? null : `v${sha(v)}`;
  }
  if (h.has('last-modified')) return `r${sha(text)}`;
  return `m${sha(MOVING.reduce((t, re) => t.replace(re, ''), text))}`;
}

/** The stamp for a page as a reader is handed it. */
export function servedStamp(status: number, h: Headers, text: string): string | null {
  if (status < 200 || status >= 300) return ERROR_PAGE;
  return pageStamp(h, Buffer.byteLength(text) > READ_MAX_BYTES ? null : text);
}

const TAG_NAME = /<(script|link)\b/iy;
const TAG_MARK = /["'>]/g;

/** Each script and link tag as its name and attributes. One pass: a comment,
 *  a quote or a tag that never closes takes the rest of the page, as it does
 *  in a browser, where a pattern would try again from every later `<`. */
function* tagsOf(html: string): Generator<[name: string, attrs: string]> {
  for (let at = html.indexOf('<'); at >= 0; at = html.indexOf('<', at)) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    TAG_NAME.lastIndex = at;
    const name = TAG_NAME.exec(html)?.[1];
    if (!name) {
      at += 1;
      continue;
    }
    const from = TAG_NAME.lastIndex;
    let end = from;
    for (;;) {
      TAG_MARK.lastIndex = end;
      const mark = TAG_MARK.exec(html);
      if (!mark) return;
      end = mark.index;
      if (mark[0] === '>') break;
      const close = html.indexOf(mark[0], end + 1);
      if (close < 0) return;
      end = close + 1;
    }
    yield [name, html.slice(from, end)];
    at = end + 1;
  }
}

/**
 * The scripts and stylesheets a page names in its own tags, as written, in
 * order. Which of them are the app's is the caller's to decide. A page with a
 * `<base>` names them against another address, so none of its are listed.
 */
export function pageFiles(html: string): string[] {
  if (/<base\b/i.test(html)) return [];
  const out = new Set<string>();
  for (const [name, attrs] of tagsOf(html)) {
    const tag = ` ${attrs}>`;
    const script = name.toLowerCase() === 'script';
    if (!script && !/(?:^|\s)stylesheet(?:\s|$)/i.test(attrOf(tag, 'rel') ?? '')) continue;
    const href = attrOf(tag, script ? 'src' : 'href');
    if (href) out.add(href.replace(/&amp;/g, '&'));
  }
  return [...out];
}
