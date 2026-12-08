/**
 * The right panel (`right-panel.ts`) holding two modules, the lead chat and
 * a page's comments: a tab for each, one shown at a time, "Show both"
 * stacking them, a tab tap back to either, and one Close for the whole panel.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type RightPanel, createRightPanel } from '../src/right-panel/right-panel.ts';

let frame: HTMLElement;
const wanted: string[] = [];

function panelWith(ids: string[], want?: (id: string) => boolean): RightPanel {
  frame = document.createElement('section');
  document.body.append(frame);
  const panel = createRightPanel({ doc: document, frame, ...(want ? { want } : {}) });
  frame.prepend(panel.strip);
  for (const id of ids) {
    const body = document.createElement('div');
    body.textContent = `${id} body`;
    panel.add({ id, label: id === 'chat' ? 'Lead chat' : 'Comments', icon: '', body });
  }
  return panel;
}

const tab = (id: string): HTMLButtonElement =>
  frame.querySelector(`.rp-tab[data-tab="${id}"]`) as HTMLButtonElement;
const shown = (): string[] =>
  [...frame.querySelectorAll<HTMLElement>('.rp-mod')]
    .filter((s) => !s.hidden)
    .map((s) => s.dataset.mod ?? '');
const selected = (): string[] =>
  [...frame.querySelectorAll('.rp-tab[aria-selected="true"]')].map(
    (t) => (t as HTMLElement).dataset.tab ?? '',
  );

afterEach(() => {
  frame?.remove();
  wanted.length = 0;
});

describe('the right panel with two modules', () => {
  it('draws a tab for each and shows the one opened last', () => {
    const panel = panelWith(['comments', 'chat']);
    expect([...frame.querySelectorAll('.rp-tab')].map((t) => t.textContent)).toEqual([
      'Comments',
      'Lead chat',
    ]);
    expect(panel.open()).toBe(false);
    panel.setOn('comments', true);
    panel.setOn('chat', true);
    expect(shown()).toEqual(['chat']);
    expect(selected()).toEqual(['chat']);
  });

  it('goes back to comments with one tap on its tab, and to the chat with one more', () => {
    const panel = panelWith(['comments', 'chat']);
    panel.setOn('comments', true);
    panel.setOn('chat', true);
    tab('comments').click();
    expect(shown()).toEqual(['comments']);
    expect(panel.showing('chat')).toBe(false);
    tab('chat').click();
    expect(shown()).toEqual(['chat']);
  });

  it('asks the module for a tab it holds closed, and turns on one that does not answer', () => {
    const panel = panelWith(['comments', 'chat'], (id) => {
      wanted.push(id);
      if (id !== 'chat') return false;
      panel.setOn('chat', true);
      return true;
    });
    panel.setOn('comments', true);
    tab('chat').click();
    expect(wanted).toEqual(['chat']);
    expect(shown()).toEqual(['chat']);
  });

  it('stacks both on "Show both", and a tab tap goes back to one', () => {
    const panel = panelWith(['comments', 'chat']);
    panel.setOn('chat', true);
    panel.split.click();
    expect(shown()).toEqual(['comments', 'chat']);
    expect(selected()).toEqual([]);
    expect(panel.split.getAttribute('aria-pressed')).toBe('true');
    expect(frame.querySelectorAll('.rp-tab:not([hidden])')).toHaveLength(2);
    tab('comments').click();
    expect(shown()).toEqual(['comments']);
    expect(panel.split.getAttribute('aria-pressed')).toBe('false');
  });

  it('ends the stack when one module goes off, and shows the other', () => {
    const panel = panelWith(['comments', 'chat']);
    panel.setOn('chat', true);
    panel.split.click();
    panel.setOn('chat', false);
    expect(shown()).toEqual(['comments']);
    expect(panel.open()).toBe(true);
  });

  it('closes every module with one Close, and takes the panel away', () => {
    const panel = panelWith(['comments', 'chat']);
    panel.setOn('comments', true);
    panel.setOn('chat', true);
    let changes = 0;
    panel.onChange(() => changes++);
    panel.close.click();
    expect(panel.open()).toBe(false);
    expect(shown()).toEqual([]);
    expect(changes).toBeGreaterThan(0);
  });

  it('shows a count beside a tab, and none at zero', () => {
    const panel = panelWith(['comments', 'chat']);
    panel.setCount('comments', '3');
    expect(tab('comments').querySelector('.rp-n')?.textContent).toBe('3');
    panel.setCount('comments', '0');
    expect((tab('comments').querySelector('.rp-n') as HTMLElement).hidden).toBe(true);
  });

  it("puts a page's module, added after the chat, before it by rank", () => {
    frame = document.createElement('section');
    const panel = createRightPanel({ doc: document, frame });
    const tail = document.createElement('div');
    tail.className = 'overlay';
    panel.add({
      id: 'chat',
      label: 'Lead chat',
      icon: '',
      body: document.createElement('div'),
      rank: 2,
    });
    frame.append(tail);
    panel.add({ id: 'comments', label: 'Comments', icon: '', body: { slot: 'comments' }, rank: 1 });
    expect([...panel.strip.querySelectorAll('.rp-tab')].map((t) => t.textContent)).toEqual([
      'Comments',
      'Lead chat',
    ]);
    expect([...frame.children].map((c) => (c as HTMLElement).dataset.mod ?? c.className)).toEqual([
      'comments',
      'chat',
      'overlay',
    ]);
  });

  it('slots a body that lives outside the frame by name', () => {
    frame = document.createElement('section');
    const panel = createRightPanel({ doc: document, frame });
    panel.add({ id: 'comments', label: 'Comments', icon: '', body: { slot: 'comments' } });
    expect(frame.querySelector('.rp-mod slot')?.getAttribute('name')).toBe('comments');
  });
});

describe('the right panel with one module', () => {
  it('draws its tab as a label, with no "Show both"', () => {
    const panel = panelWith(['chat']);
    panel.setOn('chat', true);
    expect(frame.classList.contains('rp-only')).toBe(true);
    expect(panel.split.hidden).toBe(true);
    expect(shown()).toEqual(['chat']);
  });
});
