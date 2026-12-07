import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchPageBar } from '../src/widget-page-bar.ts';

/**
 * When the widget re-measures the page's bottom bar. A bar that slides into
 * place is measured by the mutation that starts it, mid-slide; a doc's
 * comment composer caught crossing the bottom edge left the corner buttons
 * lifted after it had settled clear. The end of the slide has to re-measure.
 */

let frames: Array<() => void> = [];
let stop: () => void = () => {};

beforeEach(() => {
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
    frames.push(fn);
    return frames.length;
  });
});

afterEach(() => {
  stop();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

/** Let the mutation observer's callback run. */
const records = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Run the frames queued so far. */
const flush = (): void => {
  const run = frames;
  frames = [];
  for (const fn of run) fn();
};

describe('watchPageBar', () => {
  it('re-measures when a transition on the page ends', () => {
    const update = vi.fn();
    stop = watchPageBar(update);
    const sheet = document.createElement('div');
    document.body.append(sheet);
    flush();
    update.mockClear();
    sheet.dispatchEvent(new Event('transitionend', { bubbles: true }));
    flush();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('re-measures on a scroll inside the page, which does not bubble', () => {
    const update = vi.fn();
    stop = watchPageBar(update);
    const pane = document.createElement('div');
    document.body.append(pane);
    flush();
    update.mockClear();
    pane.dispatchEvent(new Event('scroll'));
    flush();
    expect(update).toHaveBeenCalledTimes(1);
  });

  // A doc page rewrites its save-state class and its strips' `hidden` on
  // every keystroke with the values they already hold, and each rewrite used
  // to buy a hit-test of three points: the largest single piece of a key's
  // script on a doc with a hundred threads.
  it('does not re-measure for an attribute written with the value it had', async () => {
    const update = vi.fn();
    stop = watchPageBar(update);
    const strip = document.createElement('div');
    strip.className = 'edge-strip';
    strip.style.left = '4px';
    document.body.append(strip);
    await records();
    flush();
    update.mockClear();
    // `hidden` is left out: the test DOM reports any empty attribute's old
    // value as null, so a rewrite of it reads as a change here. Chrome
    // reports the empty value; doc-typing-cost-browser.test.ts reads that.
    strip.classList.add('edge-strip');
    strip.setAttribute('class', 'edge-strip');
    strip.setAttribute('style', strip.getAttribute('style') ?? '');
    await records();
    flush();
    expect(update).not.toHaveBeenCalled();
    strip.classList.add('is-floating');
    await records();
    flush();
    expect(update).toHaveBeenCalledTimes(1);
  });

  // ProseMirror removes `ProseMirror-hideselection` from the editor on every
  // selection sync, which is every key, and a remove of a class the element
  // does not hold still rewrites the attribute.
  it("does not re-measure for the editor's class rewrite on every key", async () => {
    const update = vi.fn();
    stop = watchPageBar(update);
    const editor = document.createElement('div');
    editor.className = 'ProseMirror';
    editor.contentEditable = 'true';
    document.body.append(editor);
    await records();
    flush();
    update.mockClear();
    for (let key = 0; key < 5; key++) editor.classList.remove('ProseMirror-hideselection');
    await records();
    flush();
    expect(update).not.toHaveBeenCalled();
    // A node added is still a bar that may have arrived.
    document.body.append(document.createElement('nav'));
    await records();
    flush();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('stops listening once torn down', () => {
    const update = vi.fn();
    watchPageBar(update)();
    window.dispatchEvent(new Event('transitionend'));
    window.dispatchEvent(new Event('resize'));
    flush();
    expect(update).not.toHaveBeenCalled();
  });
});
