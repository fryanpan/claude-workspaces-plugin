/**
 * Which of a mock's pictures are sent last, and that the page is the same one
 * once they are back. Pure, so driven directly; the route is
 * `mockup-pictures-route.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { PICTURE_ARRIVED, stubbedPicture } from '@claude-workspaces/core/mock-picture-stub';
import { injectPictures, takePictures } from '../src/mockup-pictures.ts';

const BODY = Buffer.alloc(90 * 1024, 7);
const be16 = (n: number) => [n >> 8, n & 255];
const be32 = (n: number) => [0, 0, ...be16(n)];
const le16 = (n: number) => [n & 255, n >> 8];
const inline = (kind: string, head: Array<string | number[]>, body = BODY) =>
  `data:image/${kind};base64,${Buffer.concat([
    ...head.map((h) => (typeof h === 'string' ? Buffer.from(h, 'latin1') : Buffer.from(h))),
    body,
  ]).toString('base64')}`;

/** One 400 by 300 picture of each kind, header first. */
const png = inline('png', [[0x89], 'PNG\r\n\x1a\n', be32(13), 'IHDR', be32(400), be32(300)]);
const gif = inline('gif', ['GIF89a', le16(400), le16(300)]);
const JFIF = [[0xff, 0xd8, 0xff, 0xe0], be16(16), 'JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0]];
const SOF = [[0xff, 0xc0], be16(17), [8], be16(300), be16(400)];
const jpeg = inline('jpeg', [...JFIF, ...SOF]);
const webp = inline('webp', [
  'RIFF',
  [0, 0, 0, 0],
  'WEBPVP8X',
  [10, 0, 0, 0, 0, 0, 0, 0],
  [0x8f, 1, 0],
  [0x2b, 1, 0],
]);
const turned = inline('jpeg', [[0xff, 0xd8, 0xff, 0xe1], be16(16), 'Exif\0\0', ...SOF]);

const page = (body: string, head = '') =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

/** The page a browser ends with: each picture's script run, then gone. */
function putBack(html: string): string {
  const pictures = new Map<number, string>();
  const script = new RegExp(
    `<script data-feedback-widget>${PICTURE_ARRIVED}\\((\\d+),("[^"]*")\\)</script>`,
    'g',
  );
  const rest = html.replace(script, (_all, n: string, src: string) => {
    pictures.set(Number(n), JSON.parse(src) as string);
    return '';
  });
  return rest.replace(/"(data:image\/svg[^"]*)"/g, (all, src: string) => {
    const n = stubbedPicture(src);
    return n === null ? all : `"${pictures.get(n)}"`;
  });
}

describe("a mock's large inline pictures", () => {
  it.each([
    ['png', png],
    ['gif', gif],
    ['jpeg', jpeg],
    ['webp', webp],
  ])('moves a %s and holds its place at its own size', (_kind, src) => {
    const html = page(`<img alt="a > b" src="${src}" width=40><p>Noon.</p>`);
    const late = takePictures(html);
    expect(late.html).not.toContain(src);
    expect(late.html).toContain('width=%27400%27 height=%27300%27');
    expect(late.html).toContain('<img alt="a > b" src="');
    const sent = injectPictures(late.html, late.tail);
    expect(sent.indexOf(src)).toBeGreaterThan(sent.indexOf('<p>Noon.</p>'));
    expect(putBack(sent)).toBe(html);
  });

  it('sends a picture used twice once, and the rest in page order', () => {
    const html = page(
      `<img src="${png}"><svg><image href="${gif}"/></svg><img src="${png}"><img src="${jpeg}">`,
    );
    const late = takePictures(html);
    expect(late.tail.split(png)).toHaveLength(2);
    expect(late.tail.indexOf(png)).toBeLessThan(late.tail.indexOf(gif));
    expect(late.tail.indexOf(gif)).toBeLessThan(late.tail.indexOf(jpeg));
    expect(putBack(injectPictures(late.html, late.tail))).toBe(html);
  });

  it.each([
    ['text in a script', `<script>const card = '<img src="${png}">';</script>`],
    ['a template', `<template><img src="${png}"></template>`],
    ['a tag quoted in an attribute', `<div data-card='<img src="${png}">'>Pier</div>`],
    ['one in a handler', `<button onclick="show('<img src=${png}>')">Pier</button>`],
    ['a comment', `<!-- <img src="${png}"> -->`],
    ['a stylesheet', `<style>h1{background:url(${png})}</style>`],
    ['a data-src a script reads', `<img data-src="${png}">`],
    ['a picture that may be drawn turned', `<img src="${turned}">`],
    ['bytes that are no picture', `<img src="${inline('png', ['nothing'])}">`],
    ['an address', '<img src="/pier.png">'],
  ])('leaves %s alone', (_what, body) => {
    const html = page(body);
    expect(takePictures(html)).toEqual({ html, tail: '' });
  });

  it('leaves a mock whose pictures are small, or that sets a policy, or whose script draws one', () => {
    const small = inline('gif', ['GIF89a', le16(400), le16(300)], Buffer.alloc(8 * 1024));
    const policy = `<meta http-equiv="Content-Security-Policy" content="script-src 'self'">`;
    const live = `<img src="${png}"><script src="/widget/mockup-live.js"></script>`;
    for (const html of [
      page(`<img src="${small}">`),
      page(`<img src="${png}">`, policy),
      page(live),
      page(`<img id="p" src="${png}"><script>p.onload = () => c.drawImage(p, 0, 0)</script>`),
    ]) {
      expect(takePictures(html)).toEqual({ html, tail: '' });
    }
  });

  it('puts the pictures at the end of a page with no body tag', () => {
    const late = takePictures(`<h1>Ferries</h1><img src="${png}">`);
    expect(injectPictures(late.html, late.tail).endsWith(late.tail)).toBe(true);
  });
});
