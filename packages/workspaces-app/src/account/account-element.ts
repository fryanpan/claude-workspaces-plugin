/**
 * `<cw-account>`: who is signed in and the way out, on every page but the
 * board's own, whose chip (`#board-me`) runs the same menu.
 *
 * By itself it is a round chip at the end of a page's top bar. With `inline`
 * it is the menu's rows alone, inside another menu: a doc's More, whose bar
 * keeps its places for who is here. The host reserves its size in the page's
 * HTML, so nothing moves when this script arrives.
 *
 * It also takes over the page's own links out (`a[data-account-signout]`),
 * which work without it: they go to Cloudflare Access's logout, and only
 * leave this device's copies behind. `data-stay` comes back to the same page.
 */
import { type AccountMenu, accountMenu, defaultSigninHref } from '../board/me-menu.ts';
import { ACCOUNT_CSS } from './account-css.ts';
import { otherTabs } from './other-tabs.ts';
import { hasUnsent } from './sign-out.ts';

const TAG = 'cw-account';
/** Asks the menu an inline element stands in to open (doc/doc-more-menu.ts). */
export const SHOW_PARENT = 'cw-account-show';
const PERSON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c.6-3.8 3.4-6 7-6s6.4 2.2 7 6"/></svg>';

const storedName = (): string => {
  try {
    return localStorage.getItem('feedback-user-name')?.trim() ?? '';
  } catch {
    return '';
  }
};

/** Up to two initials, as the board's chip has them. */
const initials = (name: string): string =>
  name
    .split(/[\s\-_./@]+/)
    .filter((w) => w !== '' && !w.startsWith('('))
    .slice(0, 2)
    .map((w) => [...w][0] ?? '')
    .join('')
    .toUpperCase();

/** The name of whoever is signed in, for a page that stored none. */
let sessionName: Promise<string> | null = null;
const askName = (): Promise<string> => {
  sessionName ??= fetch('/api/auth/session', { redirect: 'manual' })
    .then(async (r) => {
      if (!r.ok) return '';
      const b = (await r.json()) as { authenticated?: boolean; user?: { name?: string } };
      return b.authenticated === true ? (b.user?.name ?? '') : '';
    })
    .catch(() => '');
  return sessionName;
};

/** Go where the sign-out says, or load this page again. */
const go = (next: string | null): void => {
  if (next === null) location.reload();
  else location.assign(next);
};

function defineElement(): void {
  if (customElements.get(TAG)) return;
  class AccountElement extends HTMLElement {
    menu: AccountMenu | null = null;
    private undo: Array<() => void> = [];
    /** Show the menu this stands in. */
    private reveal: () => void = () => {};

    connectedCallback(): void {
      const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
      const inline = this.hasAttribute('inline');
      root.innerHTML = `<style>${ACCOUNT_CSS}</style>${
        inline
          ? '<div class="menu hidden" role="group" aria-label="Your account"></div>'
          : `<button type="button" class="me" aria-haspopup="true" aria-expanded="false"></button><div class="menu float hidden" role="region" aria-label="Your account"></div>`
      }`;
      const panel = root.querySelector<HTMLElement>('.menu');
      const chip = root.querySelector<HTMLElement>('.me');
      if (!panel) return;
      const place = (): void => {
        if (!chip) return;
        const r = chip.getBoundingClientRect();
        panel.style.top = `${r.bottom + 6}px`;
        panel.style.right = `${Math.max(8, document.documentElement.clientWidth - r.right)}px`;
      };
      this.menu = accountMenu({
        menu: panel,
        // Inside More, a question or a failure brings More back with it.
        onShow: () => (chip ? place() : this.reveal()),
        ...(chip ? { button: chip } : {}),
        localName: storedName() || 'Anonymous',
        signinHref: defaultSigninHref(location.pathname, location.search),
        rename: false,
        unsent: hasUnsent,
        onSignedOut: go,
        onRenamed: () => location.reload(),
      });
      this.undo = [() => this.menu?.dispose()];
      if (chip) this.wireChip(chip);
      else this.followParent();
    }

    disconnectedCallback(): void {
      for (const f of this.undo) f();
      this.undo = [];
      this.menu = null;
    }

    private wireChip(chip: HTMLElement): void {
      const draw = (name: string): void => {
        const letters = initials(name);
        if (letters) chip.textContent = letters;
        else chip.innerHTML = PERSON;
        const label = name ? `Your account: ${name}` : 'Your account';
        chip.title = label;
        chip.setAttribute('aria-label', label);
      };
      draw(storedName());
      if (!storedName()) void askName().then((name) => draw(storedName() || name));
      const away = (): void => this.menu?.close();
      const named = (e: StorageEvent): void => {
        if (e.key === 'feedback-user-name') draw(storedName());
      };
      window.addEventListener('scroll', away, { passive: true });
      window.addEventListener('resize', away);
      window.addEventListener('storage', named);
      this.undo.push(() => {
        window.removeEventListener('scroll', away);
        window.removeEventListener('resize', away);
        window.removeEventListener('storage', named);
      });
    }

    /** Open and close with the menu this stands in. */
    private followParent(): void {
      const parent = this.parentElement;
      if (!parent) return;
      let shown = false;
      const follow = (): void => {
        const now = !parent.classList.contains('hidden');
        if (now === shown) return;
        shown = now;
        if (now) this.menu?.open();
        else this.menu?.close();
      };
      this.reveal = () => {
        if (!parent.classList.contains('hidden')) return;
        shown = true;
        parent.dispatchEvent(new Event(SHOW_PARENT));
      };
      const watch = new MutationObserver(follow);
      watch.observe(parent, { attributes: true, attributeFilter: ['class'] });
      follow();
      this.undo.push(() => watch.disconnect());
    }
  }
  customElements.define(TAG, AccountElement);
}

/**
 * Send the page's own links out through `leave`. False from it is a refusal,
 * and the link then does what it does without this.
 */
export function wireSignOutLinks(
  doc: Document,
  leave: (o: { stay: boolean }) => Promise<boolean> | undefined,
  assign: (href: string) => void,
): void {
  doc.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const link = (e.target as Element | null)?.closest?.<HTMLAnchorElement>(
      'a[data-account-signout]',
    );
    if (!link) return;
    const left = leave({ stay: link.hasAttribute('data-stay') });
    if (!left) return;
    e.preventDefault();
    void left.then((ok) => {
      if (!ok) assign(link.href);
    });
  });
}

let started = false;
/**
 * Once per page: the element, its links, and what other tabs say. `leave` is
 * for a page whose menu is not the element's: the board's.
 */
export function startAccount(
  leave: (o: { stay: boolean }) => Promise<boolean> | undefined = (o) =>
    document.querySelector<HTMLElement & { menu?: AccountMenu | null }>(TAG)?.menu?.leave(o),
): void {
  if (started || typeof customElements === 'undefined') return;
  started = true;
  otherTabs();
  defineElement();
  wireSignOutLinks(document, leave, (href) => location.assign(href));
}
