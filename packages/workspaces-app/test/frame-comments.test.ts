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
/** Taps on the panel's Close, which would end the chat's listening. */
let closes = 0;
let agent: HTMLButtonElement;
let voiceBar: HTMLButtonElement;
/** Sparkle taps that reached the button, which would end voice. */
let sparkleEnds = 0;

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
  closes = 0;
  panel.close.addEventListener('click', () => {
    closes++;
    panel.setOn('chat', false);
  });
  panel.add({
    id: 'chat',
    label: 'Lead chat',
    icon: '',
    body: document.createElement('div'),
    rank: 2,
  });
  bar = hostBar();
  // The chat's mount, reduced to what this reads: making way closes the pane
  // and shows the voice bar; the voice bar's tap reopens the chat; the
  // sparkle's own tap, if it got through, would end voice.
  agent = document.createElement('button');
  voiceBar = document.createElement('button');
  voiceBar.hidden = true;
  sparkleEnds = 0;
  agent.addEventListener('click', () => {
    sparkleEnds++;
    voiceBar.hidden = true;
    panel.setOn('chat', false);
  });
  voiceBar.addEventListener('click', () => {
    voiceBar.hidden = true;
    panel.setOn('chat', true);
  });
  document.body.append(agent, voiceBar);
  stop = frameCommentsTab({
    panel,
    bar,
    leave: () => {
      panel.setOn('chat', false);
      voiceBar.hidden = false;
    },
    agent,
    voiceBar,
  });
  return panel;
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const tab = (id: string): HTMLButtonElement =>
  frame.querySelector(`.rp-tab[data-tab="${id}"]`) as HTMLButtonElement;

afterEach(() => {
  stop();
  frame?.remove();
  bar?.remove();
  agent?.remove();
  voiceBar?.remove();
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
    expect(closes).toBe(0);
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
    expect(closes).toBe(0);
    expect(bar.getAttribute('aria-pressed')).toBe('true');
  });

  it('switches back from the frame view on a sparkle tap, keeping voice on', async () => {
    const panel = setup();
    panel.setOn('chat', true);
    tab('comments').click();
    await settle();
    expect(voiceBar.hidden).toBe(false);
    agent.click();
    await settle();
    expect(sparkleEnds).toBe(0);
    expect(panel.showing('chat')).toBe(true);
    expect(bar.getAttribute('aria-pressed')).toBe('false');
  });

  it('leaves the sparkle alone when the frame view is closed', () => {
    setup();
    agent.click();
    expect(sparkleEnds).toBe(1);
  });
});
