import { postReply } from '@claude-workspaces/core';
import { createAnchor } from '@claude-workspaces/core/anchor/element';
import type { User } from '@claude-workspaces/core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { mountPageList } from '../src/widget-page-list.ts';
import { renderThreadsInto } from '../src/widget-threads.ts';
import { thread, widgetAt } from './page-fixture.ts';

/**
 * A closed card in the widget's comment view shows every comment in its
 * thread. It used to show the first and the latest with "Show N earlier
 * replies" between, and the owner, reading a long thread, asked for the fold
 * to go. Mocks and live dev servers comment through this view.
 */

const T0 = 1_760_000_000_000;
const MOCK = '/workspaces/w-harbor/mockups/d-ferry';
const AGENT: User = { id: 'a-riverbend', name: 'Riverbend agent', kind: 'known', color: '#0a7b83' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  localStorage.clear();
  localStorage.setItem('cfw:seen:', '{}');
  history.replaceState(null, '', `${MOCK}?cw-frame=1`);
  document.body.innerHTML = '<main><p id="seats">Choose a seat</p></main>';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  history.replaceState(null, '', '/');
});

describe('a closed comment-view card', () => {
  it('shows all 21 comments of a 20-reply thread, in order, with no fold control', () => {
    const ydoc = new Y.Doc();
    const seats = document.getElementById('seats') as HTMLElement;
    thread(ydoc, 't-seats', createAnchor(seats), T0, 'message 0');
    for (let i = 1; i <= 20; i++)
      postReply(ydoc, 't-seats', { id: `c-${i}`, author: AGENT, text: `message ${i}` });
    const el = widgetAt(ydoc, `${MOCK}?cw-frame=1`);
    el.shadow.innerHTML = '<div class="panel"><div class="panel-threads"></div></div>';
    el.scheduleRender = () => renderThreadsInto(el);
    mountPageList(el);
    renderThreadsInto(el);

    const card = el.shadow.querySelector<HTMLElement>('.thread[data-thread-id="t-seats"]');
    expect(card).not.toBeNull();
    const bodies = [...(card as HTMLElement).querySelectorAll('.cw-c .body')].map((b) =>
      b.textContent?.trim(),
    );
    expect(bodies).toEqual(Array.from({ length: 21 }, (_, i) => `message ${i}`));
    expect((card as HTMLElement).querySelector('button')).toBeNull();
    expect((card as HTMLElement).textContent).not.toMatch(/earlier repl/i);
  });
});
