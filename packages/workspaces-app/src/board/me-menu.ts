import { escapeHtml, storeUserName } from '@claude-workspaces/core';
import { type LeaveResult, signOutDevice } from '../account/sign-out.ts';
import { hasSignInPage, signInHref } from '../signin/write-gate.ts';
import type { AgentConnectBar } from './agent-connect-bar.ts';

/**
 * The identity chip's menu — the sign-in entry point.
 *
 * The chip (`#board-me`) is where the app shows identity today, so it is where
 * a person claims one: tap → a small popover that says whether this browser
 * holds a verified session, with "Sign in" or "Sign out" accordingly. The
 * server is asked ON OPEN, not at boot — the session lives in an HttpOnly
 * cookie no script can read, and a stale cached answer would tell someone
 * they are signed in on a browser that is not.
 *
 * Every other page shows the same menu through `<cw-account>`
 * (`account/account-element.ts`), which runs this module too, so there is one
 * way out wherever a person is. "Sign out" and "Switch account" are one item:
 * both end the session and stop at the sign-in page, where the next account
 * is picked.
 */

export interface MeSession {
  authenticated: boolean;
  user?: { name: string };
  /** The address the session proved, shown under the name. */
  email?: string;
  /** Whether this deployment has a `/signin` page. Absent reads as yes, the
   *  way an unanswered session lookup does. */
  emailCodeSignIn?: boolean;
}

export interface MeMenuOpts {
  /** The chip. Left out where another control opens the menu. */
  button?: HTMLElement;
  menu: HTMLElement;
  /** The locally-stored display name the chip already renders. */
  localName: string;
  fetchSession?: () => Promise<MeSession>;
  /** Ends the session. `ok: false` or a throw leaves the person signed in,
   *  and the menu says so; anything else is done. */
  signOut?: (o: { stay: boolean }) => Promise<unknown>;
  /** Would signing out lose words the person typed? Asked first. */
  unsent?: () => Promise<boolean>;
  /** Where "Sign in" goes. Carries `next` so finishing lands back here.
   *  Required: the caller holds the address bar, this module does not. */
  signinHref: string;
  /** After sign-out. `next` is where the server sends the person, null for a
   *  reload, so nothing keeps rendering the old session.
   *  Required, for the same reason as `signinHref`. */
  onSignedOut: (next: string | null) => void;
  /** Saves a new display name; resolves false when the server refused. */
  saveName?: (name: string) => Promise<boolean>;
  /** Persist the confirmed name where `ensureUserIdentity` reads it. */
  storeName?: (name: string) => void;
  /** After a rename — a reload, so every surface repaints the new name.
   *  Required, for the same reason as `signinHref`. */
  onRenamed: () => void;
  /** False leaves out "Change name": the menu is only the way out. */
  rename?: boolean;
  /** Called as the menu is shown, to put it in its place. */
  onShow?: () => void;
  /** The reader's own connected agent, from the Connect your agent bar. */
  agent?: Pick<AgentConnectBar, 'state' | 'disconnect'>;
}

async function defaultFetchSession(): Promise<MeSession> {
  const res = await fetch('/api/auth/session');
  return (await res.json()) as MeSession;
}

/** The rename form's persist step when there is no session to write to —
 *  the local store, seeded by the caller, is the whole record. */
async function saveNothing(): Promise<boolean> {
  return true;
}

async function defaultSaveName(name: string): Promise<boolean> {
  const res = await fetch('/api/auth/profile', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: name }),
  });
  return res.ok;
}

const SIGN_OUT_FAILED =
  '<p class="board-me-row board-me-error" role="alert">Couldn’t sign out. Check your connection and try again.</p>';

/** Re-exported shape, one definition. The write gate raises the same link
 *  from a refused write, and two spellings of a URL drift. */
export function defaultSigninHref(pathname: string, search: string): string {
  return signInHref(pathname, search);
}

export function wireMeMenu(opts: MeMenuOpts): () => void {
  return accountMenu(opts).dispose;
}

export interface AccountMenu {
  open(): void;
  close(): void;
  /** Sign out now, as a link elsewhere on the page asks. Resolves false when
   *  the server refused, for the link to do what it does by itself. */
  leave(o: { stay: boolean }): Promise<boolean>;
  dispose(): void;
}

export function accountMenu(opts: MeMenuOpts): AccountMenu {
  const { button, menu, signinHref, onSignedOut, onRenamed } = opts;
  const canRename = opts.rename !== false;
  const fetchSession = opts.fetchSession ?? defaultFetchSession;
  const signOut = opts.signOut ?? signOutDevice;
  const saveName = opts.saveName ?? defaultSaveName;
  const storeName =
    opts.storeName ??
    ((name: string) =>
      storeUserName(
        { get: (k) => localStorage.getItem(k), set: (k, v) => localStorage.setItem(k, v) },
        name,
      ));

  /** Counts the times the menu was put away, so what was still being asked
   *  then knows that it was. */
  let closed = 0;
  const close = () => {
    closed++;
    stopAsking?.();
    menu.classList.add('hidden');
    button?.setAttribute('aria-expanded', 'false');
  };
  const show = () => {
    opts.onShow?.();
    menu.classList.remove('hidden');
    button?.setAttribute('aria-expanded', 'true');
  };

  const renderMenu = (session: MeSession | null, failed = false) => {
    asked = session;
    if (session === null) {
      menu.innerHTML = `<p class="board-me-row board-me-note">Checking session…</p>`;
      return;
    }
    if (session.authenticated && session.user) {
      const { name } = session.user;
      const email = session.email && session.email !== name ? session.email : '';
      menu.innerHTML = `
        <p class="board-me-row">Signed in as <b>${escapeHtml(name)}</b>${email ? `<br><span class="board-me-note">${escapeHtml(email)}</span>` : ''}</p>
        ${canRename ? '<div class="board-me-actions"><button type="button" class="board-me-action board-me-rename">Change name</button></div>' : ''}${agentRows()}
        <div class="board-me-actions"><button type="button" class="board-me-action board-me-signout">Sign out or switch account</button></div>
        ${failed ? SIGN_OUT_FAILED : ''}`;
      wireAgentRows(session);
      menu.querySelector('.board-me-rename')?.addEventListener('click', () => {
        renderRename(name, saveName);
      });
      menu.querySelector('.board-me-signout')?.addEventListener('click', () => {
        void leave({ stay: false }).then((done) => {
          if (!done) renderMenu(session, true);
        });
      });
      return;
    }
    // The chip's name comes from this browser's storage, not a session — say
    // so, or "Signed in as Bryan" (the chip's tooltip) reads as verified.
    // "Change name" is offered here as well as when signed in: the name on
    // this row is the one every comment from this browser is stamped with,
    // and until now the only way to change it was to sign in first.
    //
    // "Sign in" is offered only where the server still has a `/signin` page.
    // Under access-only it does not, and a link to a 404 is worse than none —
    // the session says which deployment this is.
    const offerSignIn = session.emailCodeSignIn !== false && hasSignInPage();
    menu.innerHTML = `
      <p class="board-me-row board-me-note">Commenting as <b>${escapeHtml(opts.localName)}</b> — not signed in</p>
      <div class="board-me-actions">
        ${canRename ? '<button type="button" class="board-me-action board-me-rename">Change name</button>' : ''}
        ${offerSignIn ? `<a class="board-me-action" href="${escapeHtml(signinHref)}">Sign in</a>` : ''}
      </div>${failed ? SIGN_OUT_FAILED : ''}`;
    menu.querySelector('.board-me-rename')?.addEventListener('click', () => {
      // No server call: an unsigned browser has no profile to write to, so
      // the local store IS the record. `saveNothing` keeps one submit path.
      renderRename(opts.localName, saveNothing);
    });
  };

  /** The session last rendered, to come back to after a question. */
  let asked: MeSession | null = null;
  let busy = false;

  /** Ask before words the person typed are lost. In the menu's own place, so
   *  nothing on the page moves. */
  const confirmLoss = (): Promise<boolean> =>
    new Promise((resolve) => {
      menu.innerHTML = `
        <p class="board-me-row"><b>Sign out?</b><br><span class="board-me-note">You have text that is not sent. It will be lost.</span></p>
        <div class="board-me-actions">
          <button type="button" class="board-me-action board-me-leave-cancel">Cancel</button>
          <button type="button" class="board-me-action board-me-leave-go">Sign out</button>
        </div>`;
      const answer = (yes: boolean) => {
        stopAsking = null;
        resolve(yes);
      };
      stopAsking = () => answer(false);
      menu.querySelector('.board-me-leave-cancel')?.addEventListener('click', () => answer(false));
      menu.querySelector('.board-me-leave-go')?.addEventListener('click', () => answer(true));
      menu.querySelector<HTMLElement>('.board-me-leave-cancel')?.focus();
    });
  /** Ends an open question with "no", when the menu goes away under it. */
  let stopAsking: (() => void) | null = null;

  const leave = async (o: { stay: boolean }): Promise<boolean> => {
    if (busy) return true;
    busy = true;
    try {
      const session = asked;
      const before = closed;
      if (await opts.unsent?.()) {
        // Put away while the other tabs were asked: a no, like Cancel.
        if (closed !== before) return true;
        show();
        const yes = await confirmLoss();
        if (!menu.classList.contains('hidden')) renderMenu(session);
        if (!yes) {
          if (session === null) close();
          return true;
        }
      }
      const item = menu.querySelector<HTMLButtonElement>('.board-me-signout');
      if (item) item.disabled = true;
      const done = (await signOut(o).catch(() => ({ ok: false, status: null }))) as
        | LeaveResult
        | undefined;
      if (done?.ok === false) {
        if (done.status === 403) return false;
        show();
        // A link asked, so the menu never said who is signed in.
        if (session === null) menu.innerHTML = SIGN_OUT_FAILED;
        else renderMenu(session, true);
        return true;
      }
      close();
      onSignedOut(done?.next ?? null);
      return true;
    } finally {
      busy = false;
    }
  };

  /** The reader's own agent on this board: connected, or set up and not yet
   *  proven (a link redeemed elsewhere), each with Disconnect behind a
   *  confirm; or a pointer to the bar. Nothing when they cannot connect one. */
  let confirmingAgent = false;
  const agentRows = (): string => {
    const me = opts.agent?.state();
    if (!me?.available) return '';
    const name = escapeHtml(`${me.name ?? 'Your'}'s agent`);
    if (!me.connection) {
      return '<p class="board-me-row board-me-note">No agent connected. Use Connect your agent at the top of the page.</p>';
    }
    if (confirmingAgent) {
      return `<p class="board-me-row"><b>Disconnect ${name}?</b><br><span class="board-me-note">It stops working on this board at once. You can connect it again any time.</span></p>
        <div class="board-me-actions"><button type="button" class="board-me-action board-me-agent-cancel">Cancel</button><button type="button" class="board-me-action board-me-agent-go">Disconnect</button></div>`;
    }
    const status = me.connection.provenAt
      ? 'is connected<br><span class="board-me-note">It works on this board as you can.</span>'
      : 'has a key and has not read the board yet<br><span class="board-me-note">If you did not set it up, disconnect it.</span>';
    return `<p class="board-me-row"><span class="byoa-dot" aria-hidden="true"></span><b>${name}</b> ${status}</p>
      <div class="board-me-actions"><button type="button" class="board-me-action board-me-agent-disconnect">Disconnect</button></div>`;
  };
  const wireAgentRows = (session: MeSession) => {
    const again = (confirm: boolean) => {
      confirmingAgent = confirm;
      renderMenu(session);
    };
    menu.querySelector('.board-me-agent-disconnect')?.addEventListener('click', () => again(true));
    menu.querySelector('.board-me-agent-cancel')?.addEventListener('click', () => again(false));
    menu.querySelector('.board-me-agent-go')?.addEventListener('click', () => {
      void opts.agent?.disconnect().then(() => {
        confirmingAgent = false;
        // Not over the question about unsent words, which comes back here.
        if (!stopAsking) renderMenu(session);
      });
    });
  };

  /** The rename form — what "You can change this later from the board"
   *  promises. `save` is where the name goes first: the profile route for a
   *  verified session, nowhere for an unsigned browser. Either way the
   *  confirmed name is seeded locally and the page reloads, so every surface —
   *  awareness, the chip, comment attribution — repaints as this name. */
  const renderRename = (current: string, save: (name: string) => Promise<boolean>) => {
    menu.innerHTML = `
      <form class="board-me-rename-form">
        <label class="board-me-row" for="board-me-name">Display name</label>
        <input id="board-me-name" type="text" maxlength="40" autocomplete="name" value="${escapeHtml(current)}" />
        <div class="board-me-actions">
          <button type="submit" class="board-me-action">Save</button>
        </div>
        <p class="board-me-row board-me-note board-me-error hidden" role="alert"></p>
      </form>`;
    const input = menu.querySelector<HTMLInputElement>('#board-me-name');
    menu.querySelector('form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = input?.value.trim() ?? '';
      if (!name) {
        input?.focus();
        return;
      }
      void save(name).then((ok) => {
        if (!ok) {
          const err = menu.querySelector<HTMLElement>('.board-me-error');
          if (err) {
            err.textContent = 'Couldn’t save the name. Try again.';
            err.classList.remove('hidden');
          }
          return;
        }
        storeName(name);
        close();
        onRenamed();
      });
    });
    input?.focus();
    input?.select();
  };

  const open = () => {
    show();
    confirmingAgent = false;
    renderMenu(null);
    void fetchSession()
      .then((s) => {
        if (waitsForSession()) renderMenu(s);
      })
      .catch(() => {
        if (waitsForSession()) renderMenu({ authenticated: false });
      });
  };

  /** Still open, and nothing else has been drawn since it asked. */
  const waitsForSession = () =>
    !menu.classList.contains('hidden') && asked === null && stopAsking === null;

  const onClick = () => {
    if (menu.classList.contains('hidden')) open();
    else close();
  };
  /**
   * Close on a click that landed outside the chip and its menu.
   *
   * Registered on the CAPTURE phase, and that is the whole fix for the bug
   * this comment exists for. In the bubble phase this handler runs AFTER the
   * in-menu button that was clicked has already run — and "Change name"
   * rewrites `menu.innerHTML`, which detaches the very node the event is
   * still carrying as its target. `menu.contains(t)` then answers false for a
   * click that came from inside the menu, so the menu closed itself the
   * instant it rendered the rename form: the input appeared for one frame and
   * vanished, which is exactly what a person sees as a flicker and no input.
   * Capture runs before any of that, while the target is still in the tree.
   */
  const onDocClick = (ev: Event) => {
    if (menu.classList.contains('hidden')) return;
    // The path as well as the target: a click inside a shadow root names its
    // host as the target.
    const path = ev.composedPath();
    const t = ev.target as Node;
    for (const own of [menu, button]) if (own && (own.contains(t) || path.includes(own))) return;
    close();
  };
  const onKeydown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') close();
  };

  // Without a chip, whatever opens the menu closes it too.
  if (button) {
    button.addEventListener('click', onClick);
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKeydown);
  }
  return {
    open,
    close,
    leave,
    dispose: () => {
      button?.removeEventListener('click', onClick);
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onKeydown);
    },
  };
}
