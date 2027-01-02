/**
 * What signing out takes off this device, and when it takes nothing. The
 * databases and a real second tab are `account-menu-browser.test.ts`; the
 * kept pages are here, because a browser has no cache on the plain-http hosts
 * that test uses.
 */
import { SHELL_CACHE } from '@claude-workspaces/core/kept-shell';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGNED_OUT_AT, whoOf } from '../src/account/other-tabs.ts';
import { signOutDevice } from '../src/account/sign-out.ts';
import { pageHasUnsent } from '../src/account/unsent.ts';
import { CACHE_WHO_KEY, SIGNED_OUT } from '../src/doc-cache-dbs.ts';
import { attachMarkdownComposer } from '../src/md-composer.ts';

let logout: () => Promise<Response>;
let sent: Array<{ url: string; body: unknown }>;
let dropped: string[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** What `fetch` hands back for a redirect it was told not to follow. */
const sentElsewhere = () =>
  Object.defineProperty(new Response(null), 'type', { value: 'opaqueredirect' });

beforeEach(() => {
  sent = [];
  dropped = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/session') return json({ authenticated: true, user: { id: 'u-1' } });
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return logout();
    }),
  );
  vi.stubGlobal('caches', {
    delete: async (name: string) => {
      dropped.push(name);
      return true;
    },
  });
  window.history.replaceState(null, '', '/workspaces/w-1/home?x=1');
  localStorage.setItem('feedback-user-name', 'Alice');
  localStorage.setItem('cw-frame-held:w-1', 'read');
  localStorage.setItem('lfb.editor.width', '720');
  localStorage.setItem(CACHE_WHO_KEY, 'user:u-1');
  sessionStorage.setItem('cfw:draft:tides', 'Harborlight question');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = '';
});

describe('signOutDevice', () => {
  it('goes where the server says, and takes the person off the device', async () => {
    logout = async () => json({ ok: true, next: '/auth/sign-in?next=%2F' });
    expect(await signOutDevice({ stay: false })).toEqual({
      ok: true,
      next: '/auth/sign-in?next=%2F',
    });
    expect(sent).toEqual([
      { url: '/api/auth/logout', body: { page: '/workspaces/w-1/home?x=1', stay: false } },
    ]);
    expect(dropped).toEqual([SHELL_CACHE]);
    expect(localStorage.getItem('feedback-user-name')).toBeNull();
    expect(localStorage.getItem('cw-frame-held:w-1')).toBeNull();
    expect(sessionStorage.length).toBe(0);
    // Nobody is recorded, so no copy left in a silent database is read.
    expect(localStorage.getItem(CACHE_WHO_KEY)).toBe(SIGNED_OUT);
    expect(Number(localStorage.getItem(SIGNED_OUT_AT))).toBeGreaterThan(0);
    // How the device lays out its panes is nobody's.
    expect(localStorage.getItem('lfb.editor.width')).toBe('720');
  });

  it.each([
    ['the network is down', async () => Promise.reject(new TypeError('offline')), null],
    ['the server could not end it', async () => json({ error: 'sign_out_failed' }, 503), 503],
  ])('clears nothing when %s', async (_what, answer, status) => {
    logout = answer as () => Promise<Response>;
    expect(await signOutDevice({ stay: false })).toEqual({ ok: false, status });
    expect(dropped).toEqual([]);
    expect(localStorage.getItem('feedback-user-name')).toBe('Alice');
    expect(sessionStorage.getItem('cfw:draft:tides')).toBe('Harborlight question');
    expect(localStorage.getItem(CACHE_WHO_KEY)).toBe('user:u-1');
  });

  it('ends the Access session itself when Access answered in the server’s place', async () => {
    logout = async () => sentElsewhere();
    expect(await signOutDevice({ stay: false })).toEqual({
      ok: true,
      next: `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${location.origin}/`)}`,
    });
  });

  it('never leaves for another site, whatever the answer says', async () => {
    for (const next of ['https://evil.example/', '//evil.example/', '/\\evil.example', 7]) {
      logout = async () => json({ ok: true, next });
      expect(await signOutDevice({ stay: false })).toEqual({ ok: true, next: null });
    }
  });
});

describe('whoOf', () => {
  it('tells two people apart and answers null for nobody', () => {
    const at = (email: string) => whoOf({ authenticated: true, user: { id: 'u' }, email });
    expect(at('alice@harborlight.example')).not.toBe(at('bob@harborlight.example'));
    expect(whoOf({ authenticated: false })).toBeNull();
    expect(whoOf(null)).toBeNull();
  });
});

describe('pageHasUnsent', () => {
  it('sees a kept draft, and nothing on a page with none', () => {
    expect(pageHasUnsent()).toBe(true);
    sessionStorage.clear();
    expect(pageHasUnsent()).toBe(false);
  });

  it('sees words typed in a box, in a shadow root too, but not what the page put there', () => {
    sessionStorage.clear();
    const host = document.createElement('div');
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<textarea>as it came</textarea>';
    expect(pageHasUnsent()).toBe(false);
    const box = root.querySelector('textarea');
    if (box) box.value = 'Riverbend needs a second pass';
    expect(pageHasUnsent()).toBe(true);
  });

  it('sees an unsent reply in the rich composer', () => {
    sessionStorage.clear();
    document.body.innerHTML = '<form><textarea></textarea></form>';
    const box = document.querySelector('textarea') as HTMLTextAreaElement;
    attachMarkdownComposer(box);
    expect(pageHasUnsent()).toBe(false);
    box.value = 'Saltmarsh, maybe';
    expect(pageHasUnsent()).toBe(true);
  });
});
