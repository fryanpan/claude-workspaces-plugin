/**
 * Which of a mock's pictures are sent last, and that the page is the same one
 * once they are back. Pure, so driven directly; the route is
 * `mockup-pictures-route.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { PICTURE_ARRIVED, stubbedPicture } from '@claude-workspaces/core/mock-picture-stub';
import { takePictures } from '../src/mockup-pictures.ts';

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
    const sent = late.html + late.tail;
    expect(sent.indexOf(src)).toBeGreaterThan(sent.indexOf('<p>Noon.</p>'));
    expect(putBack(sent)).toBe(html);
  });

  it('sends a picture used twice once, and the rest in page order', () => {
    const html = page(`<img src="${png}"><img src="${gif}"><img src="${png}"><img src="${jpeg}">`);
    const late = takePictures(html);
    expect(late.tail.split(png)).toHaveLength(2);
    expect(late.tail.indexOf(png)).toBeLessThan(late.tail.indexOf(gif));
    expect(late.tail.indexOf(gif)).toBeLessThan(late.tail.indexOf(jpeg));
    expect(putBack(late.html + late.tail)).toBe(html);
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

  it.each([
    ['an SVG image', `<svg><image href="${png}"/></svg>`],
    ['a picture in noscript', `<noscript><img src="${png}"></noscript>`],
    ['one in a text field', `<select><textarea><img src="${png}"></textarea></select>`],
    ['a page that ends in a comment', `<img src="${png}"><!-- the rest`],
    ['a page that ends in a script', `<img src="${png}"><script>draw()`],
    ['a page that ends in a tag', `<img src="${png}"><a title="`],
    ['a picture beside a template of pictures', `<img src="${png}"><template><img></template>`],
    ['the live script', `<img src="${png}"><script src="/widget/mockup-live.js"></script>`],
    [
      'a policy',
      `<meta http-equiv="Content-Security-Policy" content="script-src 'self'"><img src="${png}">`,
    ],
    ['a rule on the address', `<style>[src^="data:"]{border:0}</style><img src="${png}">`],
    [
      'pictures that are small together',
      `<img src="${inline('gif', ['GIF89a', le16(400), le16(300)], Buffer.alloc(8 * 1024))}">`,
    ],
  ])('leaves %s alone too', (_what, body) => {
    const html = `<!doctype html><body>${body}`;
    expect(takePictures(html)).toEqual({ html, tail: '' });
  });

  it.each([
    ['reads an address', 'list.push(card.src)'],
    ['reads markup', 'const was = card.outerHTML'],
    ['adds to markup', "card.innerHTML += '<p>Pier</p>'"],
    ['copies an element', 'row.append(card.cloneNode(true))'],
    ['reads every attribute', 'for (const a of card.attributes) show(a)'],
    ['reads an attribute by name', 'show(card.getAttribute(name))'],
    ['waits for a picture', 'card.onload = show'],
    ['asks whether a picture is in', 'if (card.complete) show()'],
    ['takes the pixels', 'ctx.drawImage(card, 0, 0)'],
    ['watches the page', 'new MutationObserver(show).observe(document, opts)'],
    ['draws once the page is parsed', "document.addEventListener('DOMContentLoaded', draw)"],
    ['draws once the page is loaded', 'addEventListener("load", draw)'],
    ['asks how far the page is', "if (document.readyState === 'loading') wait()"],
    ['brings more script', "document.body.append(document.createElement('script'))"],
    ['runs text', 'eval(text)'],
  ])('leaves a mock whose script %s alone', (_what, js) => {
    for (const html of [
      page(`<img src="${png}"><script>${js}</script>`),
      page(`<img src="${png}"><button onclick="${js.replaceAll('"', '&quot;')}">Pier</button>`),
    ]) {
      expect(takePictures(html)).toEqual({ html, tail: '' });
    }
  });

  it.each([
    ['from a file', '<script src="cards.js"></script>'],
    ['deferred', '<script defer src="cards.js"></script>'],
    ['a module', '<script type="module">draw()</script>'],
    ['on a picture', '<img onload="draw()">'],
    ['in a page inside it', '<iframe srcdoc="<script>parent.draw()</script>"></iframe>'],
  ])('leaves a mock with a script %s alone', (_what, markup) => {
    const html = page(`<img src="${png}">${markup}`);
    expect(takePictures(html)).toEqual({ html, tail: '' });
  });

  it('still moves the pictures of a mock whose scripts can tell nothing', () => {
    const html = page(
      `<img src="${png}"><p id="tide"></p>` +
        "<script>tide.innerHTML = '<b>Noon</b>'; tide.classList.remove('wait')</script>" +
        '<script type="application/json">{"src":"load"}</script>' +
        '<script src="/widget.iife.js"></script>' +
        '<button onclick="tide.hidden = true">Hide</button>',
    );
    const late = takePictures(html);
    expect(late.tail).toContain(png);
    expect(putBack(late.html + late.tail)).toBe(html);
  });
});
