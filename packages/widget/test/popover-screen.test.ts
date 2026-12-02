/**
 * A thread's popover is held above the bottom of the screen, not the window:
 * a phone's keyboard opens once the reply box takes focus, after the popover
 * was placed, and shrinks only the visual viewport.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { placePopover } from '../src/widget-threads.ts';
import type { FeedbackWidgetEl } from '../src/widget.ts';

/** A popover 200px tall whose spot asks for a top of 700. */
function openPopover(): { el: FeedbackWidgetEl; pop: HTMLElement } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const pop = document.createElement('div');
  pop.className = 'thread-popover';
  pop.dataset.y = '700';
  Object.defineProperty(pop, 'offsetHeight', { value: 200 });
  shadow.appendChild(pop);
  return { el: { shadow } as unknown as FeedbackWidgetEl, pop };
}

function screen(height: number, offsetTop = 0): void {
  Object.defineProperty(window, 'visualViewport', {
    value: { offsetLeft: 0, offsetTop, width: 430, height },
    configurable: true,
  });
}

describe('placePopover', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('CONTROL: stands below its spot when the whole screen has room', () => {
    screen(932);
    const { el, pop } = openPopover();
    placePopover(el);
    expect(pop.style.top).toBe('700px');
  });

  it('ends 8px above a keyboard that leaves 500px of screen', () => {
    screen(500);
    const { el, pop } = openPopover();
    placePopover(el);
    expect(pop.style.top).toBe('292px');
  });

  it('follows a screen the keyboard panned down the page', () => {
    screen(500, 120);
    const { el, pop } = openPopover();
    placePopover(el);
    expect(pop.style.top).toBe('412px');
  });

  it('leaves a popover inside the comment list alone', () => {
    screen(500);
    const { el, pop } = openPopover();
    delete pop.dataset.y;
    pop.style.top = '';
    placePopover(el);
    expect(pop.style.top).toBe('');
  });
});
