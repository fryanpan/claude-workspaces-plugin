import { createAnchor } from '@claude-workspaces/core/anchor/element';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { renderThreadsInto } from '../src/widget-threads.ts';
import { thread, widgetAt } from './page-fixture.ts';

/**
 * A page that changes every frame does not make the widget re-read its
 * threads every frame.
 *
 * Measured on a doc page with 113 threads and a grammar extension installed:
 * the extension changed its own nodes in the body on every frame, the widget
 * answered each change with a full render, and each render scored every
 * element anchor against every element of its tag. The renders took 14.7 s of
 * a 15 s trace, the main thread was busy for whole seconds while the reader
 * typed, and the extension's suggestion box closed under the pointer.
 *
 * Two bars, counted rather than timed: a page mutating every frame for a
 * second gets at most a few renders, and a render finds an element it has
 * already found without searching the page again. Fixture names only.
 */

const THREADS = 120;

/** One frame at 60 a second, on the driven clock. */
const FRAME_MS = 16;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      'Date',
      'performance',
      'setTimeout',
      'clearTimeout',
      'requestAnimationFrame',
      'cancelAnimationFrame',
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

/** Every frame for `ms`, call `change`. */
async function everyFrame(ms: number, change: (i: number) => void): Promise<void> {
  for (let i = 0; i * FRAME_MS < ms; i++) {
    change(i);
    await vi.advanceTimersByTimeAsync(FRAME_MS);
  }
}

/** The widget element itself, over a socket that never connects. */
async function liveWidget() {
  (globalThis as unknown as { fetch: unknown }).fetch = (async () =>
    new Response('{}', { headers: { 'content-type': 'application/json' } })) as never;
  class FakeWS {
    static OPEN = 1;
    readyState = 1;
    binaryType = 'arraybuffer';
    addEventListener() {}
    removeEventListener() {}
    send() {}
    close() {}
  }
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;
  const { FeedbackWidget } = await import('../src/widget.ts');
  const el = FeedbackWidget.init({ workspaceId: 'w-1', docId: 'd-churn', user: 'reviewer' });
  const ydoc = (el as unknown as { client: { ydoc: Y.Doc } }).client.ydoc;
  const paras: HTMLElement[] = [];
  const main = document.createElement('main');
  for (let n = 0; n < THREADS; n++) {
    const p = document.createElement('p');
    p.textContent = `Harborlight note ${n} about the Riverbend crossing.`;
    main.append(p);
    paras.push(p);
  }
  document.body.prepend(main);
  for (const [n, p] of paras.entries())
    thread(ydoc, `t-${n}`, createAnchor(p), 1_760_000_000_000 + n);
  // Let the renders the threads themselves asked for run before counting.
  await everyFrame(700, () => {});
  const renders = vi.spyOn(el as unknown as { renderThreads: () => void }, 'renderThreads');
  return { el, main, renders };
}

describe('a page that changes every frame', () => {
  it('renders the threads at most a few times a second under a foreign node', async () => {
    const { renders } = await liveWidget();
    // A grammar extension's own element, changing its children every frame.
    const foreign = document.createElement('grammarly-desktop-integration');
    document.body.append(foreign);
    await everyFrame(1000, (i) =>
      foreign.replaceChildren(document.createElement(i % 2 ? 'div' : 'span')),
    );
    // Positive control: the page did change, and the widget did notice.
    expect(renders.mock.calls.length).toBeGreaterThan(0);
    // One render per half second, plus the one in flight at the end.
    expect(renders.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('still draws a changed thread on the next frames, not after the page wait', async () => {
    const { el, main, renders } = await liveWidget();
    const foreign = document.createElement('grammarly-desktop-integration');
    document.body.append(foreign);
    // The page's change asks for a render in 500ms...
    foreign.replaceChildren(document.createElement('span'));
    await vi.advanceTimersByTimeAsync(0);
    expect(renders.mock.calls.length, 'CONTROL: nothing rendered yet').toBe(0);
    // ...and a new thread asks for one now.
    const ydoc = (el as unknown as { client: { ydoc: Y.Doc } }).client.ydoc;
    thread(ydoc, 't-new', createAnchor(main.firstElementChild as HTMLElement), 1_770_000_000_000);
    await everyFrame(120, () => {});
    expect(renders.mock.calls.length).toBeGreaterThan(0);
  });

  it('drops a waiting render when the widget leaves the page', async () => {
    const { el, renders } = await liveWidget();
    const foreign = document.createElement('grammarly-desktop-integration');
    document.body.append(foreign);
    foreign.replaceChildren(document.createElement('span'));
    await vi.advanceTimersByTimeAsync(0);
    el.remove();
    await vi.advanceTimersByTimeAsync(650 + FRAME_MS);
    expect(renders.mock.calls.length).toBe(0);
  });

  it('does not render the threads on every key typed into an editor', async () => {
    const { main, renders } = await liveWidget();
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    main.append(editor);
    // About eleven keys a second, each one a text node added, as an editor
    // splitting and rejoining its text does.
    for (let k = 0; k < 11; k++) {
      editor.append(document.createTextNode('s'));
      await vi.advanceTimersByTimeAsync(90);
    }
    expect(renders.mock.calls.length).toBeGreaterThan(0);
    expect(renders.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

describe('a render after the first', () => {
  it('finds an element it already found without searching the page again', () => {
    document.body.innerHTML = '<main></main>';
    const main = document.querySelector('main') as HTMLElement;
    const ydoc = new Y.Doc();
    for (let n = 0; n < THREADS; n++) {
      const p = document.createElement('p');
      p.textContent = `Saltmarsh note ${n} on the ferry timetable.`;
      main.append(p);
      thread(ydoc, `t-${n}`, createAnchor(p), 1_760_000_000_000 + n);
    }
    const el = widgetAt(ydoc, '/');
    renderThreadsInto(el);
    expect(el.threadPositions.size).toBe(THREADS);

    const search = vi.spyOn(document, 'querySelectorAll');
    renderThreadsInto(el);
    expect(el.threadPositions.size).toBe(THREADS);
    expect(search.mock.calls.length).toBe(0);

    // An element taken off the page is looked for again, and only it.
    main.firstElementChild?.remove();
    renderThreadsInto(el);
    expect(search.mock.calls.length).toBe(1);

    // An element still on the page but saying other words is looked for
    // again too: the page may have reused it for other content.
    const reused = main.firstElementChild as HTMLElement;
    reused.textContent = 'Riverbend opening hours.';
    renderThreadsInto(el);
    expect(search.mock.calls.length).toBeGreaterThan(1);
    expect(el.threadPositions.get('t-1')?.el).not.toBe(reused);
  });
});
