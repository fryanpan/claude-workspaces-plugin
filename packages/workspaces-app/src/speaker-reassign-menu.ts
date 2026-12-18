/**
 * The gesture that fixes an attribution: tap the name, pick the right voice.
 *
 * A menu rather than a text field, because the answer is always one of a
 * known, short list — the voices this meeting had — and because the thing
 * that tells two anonymous voices apart is not their labels but what they
 * said. Every row carries the last thing that voice said for exactly that
 * reason: "Speaker A" means nothing, "Speaker A — Move the gate." is the
 * person you remember.
 *
 * It is a POPOVER on a pointer and a BOTTOM SHEET on a narrow screen (the
 * stylesheet decides, at 560px). A menu anchored to a word works when the
 * word is next to the cursor; on a phone it lands under a thumb, half
 * off-screen, over the text you are trying to read.
 *
 * Scope is one mention, always — see `speaker-reassign.ts` for why the
 * larger gestures are deliberately absent.
 *
 * ONE THING ON IT IS NOT ABOUT THIS MENTION. "Rename" gives the voice a
 * name for the whole meeting, and it sits below a rule for that reason: the
 * rows above answer "who said this", it answers "what is this person
 * called". It is here because the notes are the only speaker surface that
 * outlives the capture — the live transcript zone is gone with the meeting
 * and the strip's row with it — so after the recording stops, a tag in the
 * notes is where a person meets a voice still called Speaker A. The rename
 * itself is somebody else's: `renameSpeaker` carries it over the meeting's
 * socket while one is open and over HTTP once it is not, and the server
 * rewrites every mention of that label in the notes already written. This
 * menu does not touch the document for it.
 *
 * TWO MORE WAYS TO SAY THAT NAME. The names on the meeting's calendar invite
 * sit above the rows (`speaker-invited.ts`), and a voice the note-taker has
 * only guessed at, shown as "Alice?", gets a row that says yes. Both name the
 * voice the same way Rename does. While the menu is open it hears a name
 * given anywhere else and shows it in place.
 */

import {
  type RosterVoice,
  normalizeSpeakerName,
  speakerIsGuess,
  speakerSureName,
} from '@claude-workspaces/core';
import type { Editor } from '@tiptap/core';
import { INVITED_GRACE_MS, type InvitedGroup, createInvitedSection } from './speaker-invited.ts';
import { type SpeakerTagRange, applyReassign, findSpeakerTagAt } from './speaker-reassign.ts';

export interface SpeakerReassignOpts {
  editor: Editor;
  /**
   * The voices to offer. A function rather than a list because a meeting is
   * still going while its notes are being read: the roster is refreshed when
   * the menu opens, so a voice that arrived a minute ago is on it.
   */
  loadVoices: () => Promise<RosterVoice[]>;
  /**
   * The roster ALREADY IN HAND, if there is one — rendered on the tap, with
   * `loadVoices` refreshing behind it.
   *
   * The menu used to open on "Loading…" and wait for two sequential
   * requests: list the doc's meetings, then fetch the latest meeting's whole
   * record, transcript included. That is a menu with a wait in it every
   * single time, and Bryan (2026-09-09) called it annoyingly slow. Nothing
   * about the answer needs to be fetched at the moment of the tap: the same
   * roster is already loaded for the strip when the doc mounts.
   */
  cachedVoices?: () => readonly RosterVoice[] | null;
  /**
   * Whether this reader may write to this doc. NOT the same question as
   * whether the editor is currently editable: view mode is a one-tap UI
   * preference and the default on a phone, and someone reading their own
   * notes in it can still fix an attribution — which is the whole gesture.
   * What must not open the menu is a reader who has no write access at all.
   * Defaults to allowed, so a caller that never had a permission model is
   * not silently given a broken control.
   */
  canWrite?: () => boolean;
  /** Where the menu is attached. Defaults to the document body, so no
   *  `overflow: hidden` in the editor's own layout can clip it. */
  root?: HTMLElement;
  /**
   * Name the voice a tag claims, for the whole meeting. Resolving false is a
   * refusal the menu says out loud — a name that only ever landed on screen
   * reads as saved. A string is a refusal with its reason, shown as given. Absent, the menu offers no rename at all: a doc with no
   * meeting behind it has nowhere to keep one.
   */
  renameSpeaker?: (label: string, name: string) => Promise<boolean | string>;
  /** Ask for the new name. `window.prompt` by default; injected by tests,
   *  which have no dialog to answer. */
  promptName?: (current: string) => string | null;
  /** The names on the meeting's calendar invite. Offered only with
   *  `renameSpeaker`: a name is for the voice, not the mention. */
  loadInvited?: () => Promise<InvitedGroup[]>;
  /** Whether a calendar is connected, once the voices have loaded. The menu
   *  holds room for its names only then. */
  mayInvite?: () => boolean;
  /** Hear that a voice was named somewhere else, until the returned call. */
  watchNames?: (changed: () => void) => () => void;
}

export interface SpeakerReassignHandle {
  destroy(): void;
}

export function mountSpeakerReassign(opts: SpeakerReassignOpts): SpeakerReassignHandle {
  const { editor, loadVoices } = opts;
  const canWrite = opts.canWrite ?? (() => true);
  const root = opts.root ?? document.body;
  const renameSpeaker = opts.renameSpeaker;
  const promptName =
    opts.promptName ?? ((current: string) => window.prompt('Who is this?', current));
  let open: {
    menu: HTMLElement;
    scrim: HTMLElement;
    anchor: HTMLElement;
    unwatch?: (() => void) | undefined;
  } | null = null;
  // Every open gets a number, so a slow roster arriving after the menu was
  // closed and reopened cannot render itself into the newer menu.
  let opened = 0;

  function close(): void {
    if (!open) return;
    open.anchor.setAttribute('aria-expanded', 'false');
    open.menu.remove();
    open.scrim.remove();
    open.unwatch?.();
    open = null;
  }

  function onKeyDown(ev: KeyboardEvent): void {
    if (ev.key === 'Escape' && open) {
      close();
      // The tag keeps the focus it had: closing a menu should not move a
      // reader somewhere they did not ask to be.
      editor.view.focus();
    }
  }

  function onClick(ev: MouseEvent): void {
    const target = ev.target as HTMLElement | null;
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    // An ordinary link is somebody's link and is left entirely alone — not
    // even the roster request, which would be a fetch per footnote click.
    if (!anchor.getAttribute('href')?.startsWith('speaker:')) return;
    // Reassigning is writing, and a transaction dispatched from here does
    // not consult anything on its own — so without this a signed-out reader
    // could retag somebody else's notes by tapping a name. Checked before
    // the roster is requested: a menu that cannot act should not appear, and
    // should not cost a fetch to find that out.
    if (!canWrite()) return;
    ev.preventDefault();
    ev.stopPropagation();
    const pos = editor.view.posAtDOM(anchor, 0);
    const tag = findSpeakerTagAt(editor.state, pos);
    if (!tag) return;
    openMenu(anchor, tag);
  }

  function openMenu(anchor: HTMLElement, tag: SpeakerTagRange): void {
    close();
    const mine = ++opened;
    const scrim = document.createElement('div');
    scrim.className = 'speaker-menu-scrim';
    scrim.addEventListener('click', () => close());
    const menu = document.createElement('div');
    menu.className = 'speaker-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Who said this');
    const heading = document.createElement('div');
    heading.className = 'speaker-menu-head';
    heading.textContent = 'Who said this';
    menu.append(heading);
    const list = document.createElement('div');
    list.className = 'speaker-menu-list';
    const nameOf = (voices: readonly RosterVoice[]): string =>
      voices.find((v) => v.label === tag.label)?.name ?? tag.text.replace(/^@/, '');
    const invited = createInvitedSection((name, button) => nameVoice(list, tag, name, button));
    invited.naming(tag.text.replace(/^@/, ''));
    menu.append(invited.el);
    const offersInvited = renameSpeaker !== undefined && opts.loadInvited !== undefined;
    // The cached roster paints before the menu is even in the document, so
    // the first frame the person sees is the finished menu rather than a
    // spinner that resolves into one.
    const cached = opts.cachedVoices?.() ?? null;
    let painted: readonly RosterVoice[] | null = cached;
    if (cached) {
      renderVoices(list, [...cached], tag);
      if (offersInvited && opts.mayInvite?.()) invited.reserve();
    } else list.textContent = 'Loading…';
    menu.append(list);
    root.append(scrim, menu);
    anchor.setAttribute('aria-expanded', 'true');
    open = { menu, scrim, anchor };
    place(menu, anchor);
    const stillOpen = (): boolean => mine === opened && open?.menu === menu;

    let asked = 0;
    const refresh = (): void => {
      const ask = ++asked;
      loadVoices().then(
        async (voices) => {
          if (!painted && offersInvited) await firstOf(invitedLoad, INVITED_GRACE_MS);
          if (!stillOpen() || ask !== asked) return;
          // A refresh that says the same thing must not repaint: a row
          // rebuilt under a finger that is already on it is a mis-tap.
          if (painted && sameVoices(painted, voices)) return;
          if (!painted && !invitedHere && opts.mayInvite?.()) invited.reserve();
          painted = voices;
          invited.naming(nameOf(voices));
          renderVoices(list, voices, tag);
          place(menu, anchor);
        },
        () => {
          // A refresh that fails over a roster already on screen leaves it
          // alone: what is shown came from the same server a moment ago.
          if (!stillOpen() || ask !== asked || painted) return;
          list.textContent = "Couldn't load the voices for this meeting.";
        },
      );
    };
    refresh();
    let invitedHere = !offersInvited;
    // After the voices were asked for, so it can ride that request.
    const invitedLoad: Promise<void> = offersInvited
      ? (opts.loadInvited?.() ?? Promise.resolve([]))
          .catch(() => [])
          .then((groups) => {
            invitedHere = true;
            if (stillOpen()) invited.show(groups);
          })
      : Promise.resolve();
    open.unwatch = opts.watchNames?.(refresh);
  }

  /** `work`, or `ms`, whichever comes first. */
  function firstOf(work: Promise<unknown>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      void work.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Name the voice behind this tag, and say so in the menu if it was not
   *  kept. The control stays, disabled, while the answer is out. */
  function nameVoice(
    list: HTMLElement,
    tag: SpeakerTagRange,
    name: string,
    control: HTMLButtonElement,
  ): void {
    control.disabled = true;
    const mine = opened;
    const failed = (why: string): void => {
      if (mine !== opened) return;
      control.disabled = false;
      const line = document.createElement('div');
      line.className = 'speaker-menu-empty speaker-menu-failed';
      line.setAttribute('role', 'status');
      line.textContent = why;
      list.querySelector('.speaker-menu-failed')?.remove();
      list.append(line);
    };
    void (renameSpeaker?.(tag.label, name) ?? Promise.resolve(false)).then(
      (kept) => {
        if (mine !== opened) return;
        if (kept === true) close();
        else failed(typeof kept === 'string' ? kept : "That name wasn't saved.");
      },
      () => failed("That name wasn't saved."),
    );
  }

  /** Whether a refreshed roster says anything new. Compared on what the menu
   *  actually renders, so an unchanged answer costs no repaint. */
  function sameVoices(a: readonly RosterVoice[], b: readonly RosterVoice[]): boolean {
    return (
      a.length === b.length &&
      a.every((voice, i) => {
        const other = b[i];
        return (
          other !== undefined &&
          voice.label === other.label &&
          voice.name === other.name &&
          voice.given === other.given &&
          voice.lastSaid === other.lastSaid
        );
      })
    );
  }

  function renderVoices(list: HTMLElement, voices: RosterVoice[], tag: SpeakerTagRange): void {
    list.textContent = '';
    // Every voice EXCEPT the one this tag already claims would be the tidier
    // list, but the current voice is what tells a reader the menu is about
    // the mention they tapped and not the one above it. It is shown, marked.
    for (const voice of voices) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'speaker-menu-voice';
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', voice.label === tag.label ? 'true' : 'false');
      const who = document.createElement('span');
      who.className = 'speaker-menu-who';
      who.textContent = voice.name;
      row.append(who);
      if (voice.lastSaid) {
        const said = document.createElement('span');
        said.className = 'speaker-menu-said';
        said.textContent = voice.lastSaid;
        row.append(said);
      }
      row.addEventListener('click', () => {
        applyReassign(editor, tag, voice);
        close();
      });
      list.append(row);
    }
    if (voices.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'speaker-menu-empty';
      empty.textContent = 'No other voices in this capture.';
      list.append(empty);
    }
    const nobody = document.createElement('button');
    nobody.type = 'button';
    nobody.className = 'speaker-menu-nobody';
    nobody.setAttribute('role', 'menuitem');
    nobody.textContent = 'Nobody — this is not a quote';
    nobody.addEventListener('click', () => {
      applyReassign(editor, tag, null);
      close();
    });
    list.append(nobody);
    if (!renameSpeaker) return;
    list.append(renameRow(list, voices, tag));
    // Last, so that its going once the guess is settled moves no other row.
    const guess = voices.find((v) => v.label === tag.label)?.given;
    if (guess && speakerIsGuess(guess)) {
      const sure = speakerSureName(guess);
      const confirm = voiceRow(`Yes, this is ${sure}`);
      confirm.classList.add('speaker-menu-confirm');
      confirm.addEventListener('click', () => nameVoice(list, tag, sure, confirm));
      list.append(confirm);
    }
  }

  /** A row about the voice rather than this mention of it. */
  function voiceRow(text: string): HTMLButtonElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'speaker-menu-rename';
    row.setAttribute('role', 'menuitem');
    row.textContent = text;
    return row;
  }

  /**
   * "Rename Speaker A" — the voice, not the mention.
   *
   * The name it offers to start from is the roster's, not the tag's text:
   * the tag reads whatever the composer wrote when it wrote it, and a voice
   * renamed since then is already called something else everywhere. The row
   * stays in the menu while the rename is in flight, disabled, because the
   * answer is what says whether it was kept.
   */
  function renameRow(list: HTMLElement, voices: RosterVoice[], tag: SpeakerTagRange): HTMLElement {
    const voice = voices.find((v) => v.label === tag.label);
    const shown = voice?.name ?? tag.text.replace(/^@/, '');
    // WHAT THE PROMPT STARTS FROM IS THE SAVED NAME, NOT THE SHOWN ONE. An
    // anonymous voice starts from an empty box rather than from the words
    // "Room Speaker C", which is what somebody pressing OK used to save as
    // that voice's name — and what then read back as its own placeholder.
    // A guess opens without its "?", so pressing OK confirms it.
    const saved = voice ? (voice.given ?? '') : (normalizeSpeakerName(shown) ?? '');
    const seed = speakerSureName(saved);
    const row = voiceRow(`Rename ${shown}`);
    row.addEventListener('click', () => {
      const answer = promptName(seed)?.trim() ?? '';
      if (!answer || answer === saved) return;
      nameVoice(list, tag, answer, row);
    });
    return row;
  }

  /** Under the tag, nudged left if it would run off the right edge. The
   *  bottom sheet ignores all of it — at that width the stylesheet pins the
   *  menu to the bottom of the screen, where the thumb is. */
  function place(menu: HTMLElement, anchor: HTMLElement): void {
    const box = anchor.getBoundingClientRect();
    const width = menu.offsetWidth || 260;
    const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8));
    menu.style.top = `${box.bottom + window.scrollY + 6}px`;
    menu.style.left = `${left + window.scrollX}px`;
  }

  editor.view.dom.addEventListener('click', onClick);
  document.addEventListener('keydown', onKeyDown);

  return {
    destroy(): void {
      close();
      editor.view.dom.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKeyDown);
    },
  };
}
