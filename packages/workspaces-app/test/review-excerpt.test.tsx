/**
 * The part of a mock a UX ask is about, on the card — Home's walkthrough and
 * the task panel. Three things are asserted on both surfaces:
 *
 * - the excerpt is in a sandboxed frame (empty `sandbox`, the CSP first in
 *   its document), and none of its elements are in the page's own DOM;
 * - a card with no excerpt draws no frame (the control);
 * - a card that is already open shows a revised excerpt when the new data
 *   arrives, with no reload — the live half of "every surface is live". The
 *   data arriving is the board stream's job, pinned by the server's tests;
 *   this pins that the open card follows it.
 *
 * Fixtures are invented.
 */
import { EXCERPT_CSP } from '@claude-workspaces/core';
import { options } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DetailHandlers, TaskDiscussion } from '../src/board/board-detail-render.ts';
import { type BoardTask, CHORES_ID } from '../src/board/board-model.ts';
import {
  type ReviewQueue,
  type ReviewThreadItem,
  reviewQueue,
} from '../src/board/board-review-model.ts';
import { mountTaskDetailIsland, taskDetailData } from '../src/board/task-detail-island.tsx';
import {
  type WalkthroughHandlers,
  mountWalkthroughIsland,
  walkthroughData,
} from '../src/board/walkthrough-island.tsx';
import { WS } from './support/board-drive.ts';

options.debounceRendering = (cb: () => void) => cb();

const NOW = 1_700_000_000_000;
const FORM = '<div class="riverbend-form"><b>Create your account</b><button>Sign up</button></div>';
const REVISED = '<div class="riverbend-form"><button>Sign up</button><p>Trial below</p></div>';

function row(excerpt?: { html: string; height?: number }): ReviewThreadItem {
  return {
    kind: 'task-review',
    band: 'declared',
    review: {
      shape: 'review',
      headline: 'Does the trial banner read right above sign-up?',
      detail: 'The banner moved above the fold.',
      ...(excerpt ? { excerpt } : {}),
    },
    taskId: 't-1',
    reviewItemId: 'r-1',
    title: 'Alice can see the trial banner so that she starts a trial',
    ask: 'Does the trial banner read right above sign-up?',
    askedBy: 'Riverbend Bot',
    since: NOW - 60_000,
    direct: true,
    askedAt: NOW - 60_000,
    state: 'open',
  } as unknown as ReviewThreadItem;
}

function frameIn(root: HTMLElement): HTMLIFrameElement | null {
  return root.querySelector('iframe.review-excerpt-frame');
}

/** What every surface must hold true of the frame it drew. */
function expectContained(root: HTMLElement, html: string): HTMLIFrameElement {
  const frame = frameIn(root);
  if (!frame) throw new Error('no excerpt frame on the card');
  // Present and EMPTY: every sandbox flag off.
  expect(frame.hasAttribute('sandbox')).toBe(true);
  expect(frame.getAttribute('sandbox')).toBe('');
  const doc = frame.getAttribute('srcdoc') ?? '';
  expect(doc.indexOf(EXCERPT_CSP)).toBeGreaterThan(-1);
  expect(doc.indexOf(EXCERPT_CSP)).toBeLessThan(doc.indexOf(html));
  // The agent's markup is text in an attribute, never elements in this page.
  expect(root.querySelector('.riverbend-form')).toBeNull();
  return frame;
}

describe('on the Home card', () => {
  let root: HTMLElement;
  let dispose: (() => void) | null = null;
  const handlers: WalkthroughHandlers = {
    onAnswer: vi.fn(),
    onReply: vi.fn(),
    onSaveSecrets: vi.fn(),
    onAskOnItem: vi.fn(),
    onQuestionOnItem: vi.fn(),
    onOpenItem: vi.fn(),
    onOpenThread: vi.fn(),
    onStep: vi.fn(),
    onClose: vi.fn(),
  };
  const show = (queue: ReviewQueue) => {
    walkthroughData.value = {
      queue,
      index: 0,
      progress: { cleared: 0, last: null },
      now: NOW,
      handlers,
      secretsGate: 'open',
    };
  };

  beforeEach(() => {
    history.replaceState(null, '', `/workspaces/${WS}/home`);
    document.body.replaceChildren();
    root = document.createElement('div');
    document.body.append(root);
  });
  afterEach(() => {
    dispose?.();
    dispose = null;
  });

  it('draws the excerpt in a sandboxed frame at the height the filer gave', () => {
    show(reviewQueue([], [row({ html: FORM, height: 180 })], NOW));
    dispose = mountWalkthroughIsland(root);
    const frame = expectContained(root, FORM);
    expect(frame.style.height).toBe('180px');
    expect(root.querySelector('.review-excerpt-cap')?.textContent).toBe('From the mock');
  });

  it('draws no frame for an ask with no excerpt (control)', () => {
    show(reviewQueue([], [row()], NOW));
    dispose = mountWalkthroughIsland(root);
    expect(root.querySelector('.board-walk-title')).not.toBeNull();
    expect(frameIn(root)).toBeNull();
  });

  it('an open card shows a revised excerpt when the new data arrives', () => {
    show(reviewQueue([], [row()], NOW));
    dispose = mountWalkthroughIsland(root);
    expect(frameIn(root)).toBeNull();
    show(reviewQueue([], [row({ html: FORM })], NOW));
    expectContained(root, FORM);
    show(reviewQueue([], [row({ html: REVISED })], NOW));
    expectContained(root, REVISED);
    expect(frameIn(root)?.getAttribute('srcdoc')).not.toContain('Create your account');
  });
});

describe('on the task card', () => {
  let live: (() => void) | null = null;
  const EMPTY: TaskDiscussion = { loading: false, threads: [] };
  const task: BoardTask = {
    id: 't-1',
    title: 'Alice can see the trial banner so that she starts a trial',
    status: 'todo',
    assignee: 'agent',
    goal: CHORES_ID,
    order: 1,
    after: [],
    links: [],
    transitions: [],
    bodyDocId: 'task:t-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const paint = (asks: ReviewThreadItem[]) => {
    const handlers: DetailHandlers = {
      onClose: vi.fn(),
      onStatusSet: vi.fn(),
      onTitleCommit: vi.fn(),
      onAnswer: vi.fn(),
      onAssign: vi.fn(),
      asks,
    };
    taskDetailData.value = { task: { ...task }, discussion: EMPTY, handlers };
  };
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement('div');
    host.className = 'board-detail hidden';
    document.body.replaceChildren(host);
    live = mountTaskDetailIsland(host);
  });
  afterEach(() => {
    live?.();
    live = null;
    taskDetailData.value = { task: null, handlers: taskDetailData.value.handlers };
  });

  it('draws the excerpt in a sandboxed frame, at the default height when none was given', () => {
    paint([row({ html: FORM })]);
    const frame = expectContained(host, FORM);
    expect(frame.style.height).toBe('240px');
  });

  it('draws no frame for an ask with no excerpt (control)', () => {
    paint([row()]);
    expect(host.querySelector('.board-decide-card')).not.toBeNull();
    expect(frameIn(host)).toBeNull();
  });

  it('an open card shows a revised excerpt when the new data arrives', () => {
    paint([row({ html: FORM })]);
    expectContained(host, FORM);
    paint([row({ html: REVISED })]);
    expectContained(host, REVISED);
  });
});
