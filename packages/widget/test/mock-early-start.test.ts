/**
 * What the live script does for a mock whose pictures are still arriving: the
 * comment controls and a half-typed comment are back before the page is
 * parsed. A mock sent whole starts when it is parsed, as it always did, so
 * one that draws itself then is not called usable first. The same page in a real browser is `mock-start.test.ts`.
 */
import { createAnchor } from '@claude-workspaces/core/anchor/element';
import { pictureStub } from '@claude-workspaces/core/mock-picture-stub';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftKey, writeDraft } from '../src/draft-store.ts';
import { openLinkedThread } from '../src/mock-thread-link.ts';

const DOC = 'd-riverbend';
const WORDS = 'Harborlight hours are wrong';
const MARKUP = `<h1 id="hours">Harborlight hours</h1><img src="${pictureStub(0, 400, 300)}">`;

class Quiet {
  readyState = 1;
  binaryType = 'arraybuffer';
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {}
}

describe('a mock whose pictures are still on the way', () => {
  const said: unknown[] = [];
  const parsed = () => document.dispatchEvent(new Event('DOMContentLoaded'));

  beforeEach(() => {
    sessionStorage.clear();
    said.length = 0;
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    vi.stubGlobal('WebSocket', Quiet);
    vi.stubGlobal('EventSource', Quiet);
    vi.spyOn(window.parent, 'postMessage').mockImplementation((m: unknown) => {
      said.push((m as { cw?: unknown }).cw);
    });
  });
  afterEach(() => {
    parsed();
    Reflect.deleteProperty(document, 'currentScript');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    history.replaceState(null, '', '/');
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  /** The page as far as the live script's own tag, which then runs. */
  async function arriving(markup: string) {
    document.body.innerHTML = markup;
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    const { FeedbackWidget } = await import('../src/widget.ts');
    const el = FeedbackWidget.init({ workspaceId: 'w-1', docId: DOC, user: 'user' });
    const root = el.shadowRoot as ShadowRoot;
    const before = root.querySelector('.composer');
    const script = document.createElement('script');
    script.src = 'http://localhost/widget/mockup-live.js';
    Object.assign(script.dataset, { docId: DOC, workspaceId: 'w-1' });
    Object.defineProperty(document, 'currentScript', { configurable: true, value: script });
    vi.resetModules();
    const live = await import('../src/mockup-live.ts');
    return { root, before, live };
  }

  it('brings a half-typed comment back at once, so a new one cannot replace it', async () => {
    document.body.innerHTML = MARKUP;
    const a = createAnchor(document.getElementById('hours') as HTMLElement);
    writeDraft(draftKey('comment', DOC), { t: WORDS, a, o: true });
    const { root, before } = await arriving(MARKUP);
    // The control: the widget alone waits for the page's load.
    expect(before).toBeNull();
    const field = root.querySelector('.composer textarea') as HTMLTextAreaElement | null;
    expect(field?.value).toBe(WORDS);
  });

  it("has the mock's own address before a comment can be made from a link to a thread", async () => {
    history.replaceState(null, '', '/?thread=t-riverbend&step=2');
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    openLinkedThread(window);
    expect(location.search).toBe('?thread=t-riverbend&step=2');
    await arriving(MARKUP);
    expect(location.search).toBe('?step=2');
    parsed();
    expect(location.search).toBe('?step=2');
  });

  it('has its controls and says it is usable before it is parsed, which a mock sent whole does not', async () => {
    await arriving('<h1>Harborlight hours</h1>');
    expect(said).not.toContain('usable');
    expect(document.querySelector('style[data-cw-page-list]')).toBeNull();
    parsed();
    expect(document.querySelector('style[data-cw-page-list]')).not.toBeNull();
    expect(said).not.toContain('usable');
    document.head.innerHTML = '';
    // A number of its own: this page looks for it for as long as it is open.
    await arriving(`<h1>Harborlight hours</h1><img src="${pictureStub(7, 400, 300)}">`);
    expect(document.querySelector('style[data-cw-page-list]')).not.toBeNull();
    (window as unknown as { cwPicture(n: number, src: string): void }).cwPicture(7, '/pier.png');
    parsed();
    // Not before the page has been painted once more, for a mock that draws then.
    expect(said).not.toContain('usable');
    await vi.waitFor(() => expect(said).toContain('usable'));
  });

  it("keeps the comment list's page styles through the next round", async () => {
    document.head.innerHTML = '<style id="own">h1{color:red}</style>';
    const { live } = await arriving(MARKUP);
    expect(document.querySelector('style[data-cw-page-list]')).not.toBeNull();
    parsed();
    live.swapDocument('<html><head></head><body><h1>Later hours</h1></body></html>');
    expect(document.getElementById('own')).toBeNull();
    expect(document.querySelector('style[data-cw-page-list]')).not.toBeNull();
  });
});
