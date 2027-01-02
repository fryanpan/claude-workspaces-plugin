/** The doc page's More menu opens, closes, and holds the account rows. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAccount } from '../src/account/account-element.ts';
import { wireMoreMenu } from '../src/doc/doc-more-menu.ts';

const el = (id: string) => document.getElementById(id) as HTMLElement;
const open = () => !el('more-menu').classList.contains('hidden');
let undo = () => {};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            authenticated: true,
            user: { id: 'u-alice', name: 'Alice' },
            email: 'alice@harborlight.example',
          }),
          { status: 200 },
        ),
    ),
  );
  startAccount();
  document.body.innerHTML = `
    <button id="doc-more">⋯</button>
    <div id="more-menu" class="more-menu hidden" aria-hidden="true">
      <button id="menu-archive" hidden>Archive this doc</button>
      <cw-account inline></cw-account>
    </div><p>the doc</p>`;
  undo = wireMoreMenu();
});
afterEach(() => {
  undo();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('the More menu', () => {
  it('opens on More, and closes on More, outside and Escape', () => {
    el('doc-more').click();
    expect(open()).toBe(true);
    expect(el('doc-more').getAttribute('aria-expanded')).toBe('true');
    el('doc-more').click();
    expect(open()).toBe(false);
    el('doc-more').click();
    document.querySelector('p')?.click();
    expect(open()).toBe(false);
    el('doc-more').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(open()).toBe(false);
  });

  it('shows who is signed in and the way out to every reader, and stays open on a click in it', async () => {
    el('doc-more').click();
    const root = document.querySelector('cw-account')?.shadowRoot;
    await vi.waitFor(() => {
      expect(root?.querySelector('b')?.textContent).toBe('Alice');
    });
    expect(root?.querySelector('.board-me-signout')?.textContent).toBe(
      'Sign out or switch account',
    );
    root?.querySelector<HTMLElement>('b')?.click();
    expect(open()).toBe(true);
  });

  it('comes back to say that a sign-out failed, when it was closed meanwhile', async () => {
    const session = globalThis.fetch;
    let fail: (e: Error) => void = () => {};
    const logout = vi.fn(() => new Promise<Response>((_, no) => void (fail = no)));
    vi.stubGlobal('fetch', (url: string) => (url === '/api/auth/logout' ? logout() : session(url)));
    el('doc-more').click();
    const root = document.querySelector('cw-account')?.shadowRoot;
    const out = () => root?.querySelector<HTMLElement>('.board-me-signout');
    await vi.waitFor(() => expect(out()).toBeTruthy());
    out()?.click();
    await vi.waitFor(() => expect(logout).toHaveBeenCalled());
    document.querySelector('p')?.click();
    expect(open()).toBe(false);
    fail(new TypeError('offline'));
    await vi.waitFor(() => expect(open()).toBe(true));
    expect(root?.querySelector('[role=alert]')?.textContent).toContain('Couldn’t sign out');
  });
});
