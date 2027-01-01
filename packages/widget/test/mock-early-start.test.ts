/**
 * What the live script does for a mock whose pictures are still arriving: the
 * comment controls and a half-typed comment are back before the page is
 * parsed, and the page is called usable only when nothing of the mock's own is
 * still to draw it. The same page in a real browser is `mock-start.test.ts`.
 */
import { createAnchor } from '@claude-workspaces/core/anchor/element';
import { pictureStub } from '@claude-workspaces/core/mock-picture-stub';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftKey, writeDraft } from '../src/draft-store.ts';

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

  it('is usable at once, unless a script of its own waits for the page to be parsed', async () => {
    await arriving('<h1>Harborlight hours</h1>');
    expect(said).toContain('usable');
    parsed();
    said.length = 0;
    await arriving(
      `<div id="rows"></div><script type="text/plain">addEventListener('DOMContentLoaded', draw)</script>`,
    );
    expect(said).not.toContain('usable');
    parsed();
    expect(said).toContain('usable');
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
