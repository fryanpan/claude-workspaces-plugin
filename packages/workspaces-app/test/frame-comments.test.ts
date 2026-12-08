/**
 * The Comments tab on a mock's or an app's page (`frame-comments.ts`): it
 * points at the widget's comment view in the frame rather than holding it,
 * and the chat and that view never show at once.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { frameCommentsTab } from '../src/right-panel/frame-comments.ts';
import { type RightPanel, createRightPanel } from '../src/right-panel/right-panel.ts';

let frame: HTMLElement;
let bar: HTMLButtonElement;
let stop: () => void = () => {};

/** The host bar's button, toggled the way mock-host.ts toggles it: the
 *  frame answers, and the answer sets aria-pressed. */
function hostBar(): HTMLButtonElement {
  const b = document.createElement('button');
  b.setAttribute('aria-pressed', 'false');
  b.addEventListener('click', () => {
    queueMicrotask(() =>
      b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true')),
    );
  });
  document.body.append(b);
  return b;
}

function setup(): RightPanel {
  frame = document.createElement('section');
  document.body.append(frame);
  const panel = createRightPanel({ doc: document, frame });
  frame.prepend(panel.strip);
  panel.close.addEventListener('click', () => panel.setOn('chat', false));
  panel.add({
    id: 'chat',
    label: 'Lead chat',
    icon: '',
    body: document.createElement('div'),
    rank: 2,
  });
  bar = hostBar();
  stop = frameCommentsTab(panel, bar);
  return panel;
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const tab = (id: string): HTMLButtonElement =>
  frame.querySelector(`.rp-tab[data-tab="${id}"]`) as HTMLButtonElement;

afterEach(() => {
  stop();
  frame?.remove();
  bar?.remove();
});

describe('the Comments tab on a mock page', () => {
  it('sits before the chat and has no "Show both"', () => {
    const panel = setup();
    panel.setOn('chat', true);
    expect(
      [...frame.querySelectorAll('.rp-tab')].map((t) => (t as HTMLElement).dataset.tab),
    ).toEqual(['comments', 'chat']);
    expect(panel.split.hidden).toBe(true);
  });

  it('closes the panel and opens the frame view when chosen', async () => {
    const panel = setup();
    panel.setOn('chat', true);
    tab('comments').click();
    await settle();
    expect(panel.open()).toBe(false);
    expect(bar.getAttribute('aria-pressed')).toBe('true');
    expect(panel.isOn('comments')).toBe(false);
  });

  it('closes the frame view when the chat comes back', async () => {
    const panel = setup();
    bar.click();
    await settle();
    expect(bar.getAttribute('aria-pressed')).toBe('true');
    panel.setOn('chat', true);
    await settle();
    expect(bar.getAttribute('aria-pressed')).toBe('false');
    expect(panel.showing('chat')).toBe(true);
  });

  it('closes the panel when the bar opens the frame view', async () => {
    const panel = setup();
    panel.setOn('chat', true);
    bar.click();
    await settle();
    expect(panel.open()).toBe(false);
    expect(bar.getAttribute('aria-pressed')).toBe('true');
  });
});
