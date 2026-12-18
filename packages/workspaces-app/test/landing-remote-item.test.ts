/**
 * A press on a row another server holds opens its card here. The row's link
 * is left alone for a new tab, and followed when the card cannot open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOARDS_REDRAWN } from '../src/landing-live.ts';
import { startRemoteItems } from '../src/landing-remote-item.ts';

const KEY = 'w-riverbend:task-review:t-1:r-1';
const ROW = `<a class="rr-title" href="#own-board" data-remote-item="${KEY}"><b>Riverbend notes</b></a>`;

let stop: () => void = () => {};
const card = {
  openRemoteItem: vi.fn(async () => true),
  preloadStyles: vi.fn(),
  rereadOpenItem: vi.fn(async () => {}),
};
const load = vi.fn(async () => card);
const flush = () => new Promise((r) => setTimeout(r, 0));
const press = (init: MouseEventInit = {}) => {
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
  document.querySelector('b')?.dispatchEvent(ev);
  return ev;
};

beforeEach(() => {
  vi.clearAllMocks();
  location.hash = '';
});
afterEach(() => {
  stop();
  document.body.innerHTML = '';
  location.hash = '';
});

describe('a row on another server', () => {
  it('is ready before the press, and opens here on one', async () => {
    document.body.innerHTML = ROW;
    stop = startRemoteItems(load);
    await flush();
    expect(card.preloadStyles).toHaveBeenCalledTimes(1);
    expect(press().defaultPrevented).toBe(true);
    await flush();
    expect(card.openRemoteItem).toHaveBeenCalledWith(KEY);
    expect(location.hash).toBe('');
  });

  it('leaves a press meant for a new tab to the browser', async () => {
    document.body.innerHTML = ROW;
    stop = startRemoteItems(load);
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
      expect(press(init).defaultPrevented).toBe(false);
    }
    await flush();
    expect(card.openRemoteItem).not.toHaveBeenCalled();
  });

  it('follows the row’s link when the card cannot open', async () => {
    document.body.innerHTML = ROW;
    stop = startRemoteItems(load);
    card.openRemoteItem.mockResolvedValueOnce(false);
    press();
    await flush();
    await flush();
    expect(location.hash).toBe('#own-board');
  });

  it('loads nothing until there is such a row, then reads an open card again on each redraw', async () => {
    document.body.innerHTML = '<a href="#x"><b>Harborlight</b></a>';
    stop = startRemoteItems(load);
    await flush();
    expect(load).not.toHaveBeenCalled();
    document.body.innerHTML = ROW;
    document.dispatchEvent(new Event(BOARDS_REDRAWN));
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(card.rereadOpenItem).toHaveBeenCalledTimes(1);
  });
});
