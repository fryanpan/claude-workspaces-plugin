/**
 * A mock's pictures put back in their places, and when the first screen has
 * its own. The server's half is `server/test/mockup-pictures.test.ts`, and a
 * real browser with the picture held is `mock-start.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pictureStub } from '../../core/src/mock-picture-stub.ts';
import { fillPictures } from '../src/mock-pictures.ts';

const REAL = ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'];
type Arrived = (n: number, src: string) => void;
const arrived: Arrived = (n, src) =>
  (window as unknown as { cwPicture: Arrived }).cwPicture(n, src);

/** A page still being parsed, holding `html`, with each `top` as its place. */
function arriving(html: string, tops: Record<string, number> = {}) {
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
  document.body.innerHTML = html;
  for (const el of document.querySelectorAll('img')) {
    const top = tops[el.id] ?? 0;
    el.getBoundingClientRect = () => new DOMRect(0, top, 400, 300);
  }
  return fillPictures(window);
}
const parsed = () => document.dispatchEvent(new Event('DOMContentLoaded'));
const src = (id: string) => document.getElementById(id)?.getAttribute('src');
const img = (id: string, n: number) => `<img id="${id}" src="${pictureStub(n, 400, 300)}">`;

describe("a mock's pictures as they arrive", () => {
  afterEach(() => {
    parsed();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('fills every element that holds the place of each', () => {
    arriving(`${img('pier', 0)}${img('ferry', 1)}${img('pier-again', 0)}`);
    arrived(0, REAL[0] ?? '');
    expect([src('pier'), src('pier-again')]).toEqual([REAL[0], REAL[0]]);
    expect(src('ferry')).toBe(pictureStub(1, 400, 300));
    arrived(1, REAL[1] ?? '');
    expect(src('ferry')).toBe(REAL[1]);
  });

  it("fills a copy the mock's script adds later, and one it points at a place", async () => {
    arriving(`${img('pier', 0)}<img id="own" src="/own.png">`);
    arrived(0, REAL[0] ?? '');
    parsed();
    const card = document.createElement('div');
    card.innerHTML = img('copy', 0);
    document.body.append(card);
    document.getElementById('own')?.setAttribute('src', pictureStub(0, 400, 300));
    await vi.waitFor(() => expect([src('copy'), src('own')]).toEqual([REAL[0], REAL[0]]));
  });

  it("keeps a picture the mock's script changed in the meantime", () => {
    arriving(img('pier', 0));
    document.getElementById('pier')?.setAttribute('src', '/night.png');
    arrived(0, REAL[0] ?? '');
    expect(src('pier')).toBe('/night.png');
  });

  it('says the first screen is in once its own pictures are, not those below', () => {
    const done = vi.fn();
    arriving(`${img('top', 0)}${img('below', 1)}`, { below: 5_000 }).onFirstScreen(done);
    expect(done).not.toHaveBeenCalled();
    arrived(0, REAL[0] ?? '');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('does not call the first screen whole before a stand-in with no size yet has one', () => {
    let height = 0;
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockImplementation(() => height > 0);
    const done = vi.fn();
    const late = arriving(img('top', 0));
    const top = document.getElementById('top') as HTMLElement;
    top.getBoundingClientRect = () => new DOMRect(0, 0, height && 400, height);
    late.onFirstScreen(done);
    expect(done).not.toHaveBeenCalled();
    height = 300;
    top.dispatchEvent(new Event('load'));
    expect(done).not.toHaveBeenCalled();
    arrived(0, REAL[0] ?? '');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('says so at once when nothing is missing there, and at the latest when parsed', () => {
    const none = vi.fn();
    arriving(img('below', 0), { below: 5_000 }).onFirstScreen(none);
    expect(none).toHaveBeenCalledTimes(1);
    parsed();
    const late = vi.fn();
    arriving(img('top', 0)).onFirstScreen(late);
    parsed();
    expect(late).toHaveBeenCalledTimes(1);
    expect('cwPicture' in window).toBe(false);
  });
});
