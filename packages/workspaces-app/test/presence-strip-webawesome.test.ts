import { beforeEach, describe, expect, it } from 'vitest';
/**
 * The board's presence strip on Web Awesome (D1 step 10), driven through the
 * real board boot against the fake server and feed.
 *
 * The board draws plain filled circles at once and swaps each for a
 * `<wa-avatar>` when that chunk has loaded. Both are fed by the same awareness
 * and roster, so the claims below are run against each: the same people in the
 * same order with the same labels, and the same follow ring armed by the same
 * long-press, with the follow taking the reader to the same place.
 *
 * Names are the house placeholders — the repo is public.
 */
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  type Booted,
  WS,
  bootTestBoard,
  el,
  longPress,
  resetBoardServer,
  server,
  settle,
} from './support/board-drive.ts';

const AGENT = 'agent-harborlight';

/** The strip's own chunk, as the page's entry loads it. */
const loadWa = () => import('../src/board/presence-island-wa.tsx');

type Face = 'plain' | 'wa';

/** Wait for the strip to show the face it should. The Web Awesome strip is an
 *  `import()`, so it arrives some turns after the boot. */
async function untilFace(face: Face): Promise<void> {
  const selector = face === 'wa' ? '.board-presence-wa' : '.board-presence-circle';
  for (let i = 0; i < 200; i++) {
    if (el('board-people').querySelector(selector)) return;
    await settle();
  }
  throw new Error(`the strip never showed the ${face} face`);
}

function joinBoard(board: Booted, user: { id: string; name: string }) {
  const peer = new Awareness(new Y.Doc());
  return async (where: { surface: string; docId?: string }): Promise<void> => {
    peer.setLocalState({ user, lastActive: Date.now(), ...where });
    applyAwarenessUpdate(
      board.sockets.first().awareness,
      encodeAwarenessUpdate(peer, [peer.clientID]),
      'remote',
    );
    await settle();
  };
}

/** What a reader can tell about each circle of the deck: who, which face,
 *  which ring. */
function strip() {
  return [
    ...el('board-people').querySelectorAll<HTMLElement>('.board-presence-deck > [data-key]'),
  ].map((b) => {
    const avatar = b.querySelector('wa-avatar');
    return {
      label: b.getAttribute('data-key'),
      kind: b.classList.contains('board-presence-agent') ? 'agent' : 'person',
      following: b.classList.contains('board-following'),
      // What the avatar drew in its shadow root, not the property it was
      // handed: a component that never rendered would still hold the prop.
      initials: avatar
        ? avatar.shadowRoot?.querySelector('[part="initials"]')?.textContent
        : b.textContent,
      shape: avatar?.getAttribute('shape') ?? null,
    };
  });
}

/** The row standing for `name` in the list the deck opens. */
async function rowFor(name: string): Promise<HTMLButtonElement> {
  const deck = el('board-people').querySelector<HTMLButtonElement>('.board-presence-deck');
  if (deck && deck.getAttribute('aria-expanded') !== 'true') {
    deck.click();
    await settle();
  }
  const found = [
    ...el('board-people').querySelectorAll<HTMLButtonElement>('.board-presence-who'),
  ].find((b) => b.title.startsWith(name));
  if (!found) throw new Error(`no presence row for ${name}`);
  return found;
}

beforeEach(() => {
  resetBoardServer();
  server.on(`/workspaces/${WS}/agents`, {
    workspaceId: WS,
    attachments: [
      { agentId: AGENT, state: 'active', stateLabel: 'active', lastToolCallAt: 1, listening: true },
    ],
  });
  for (const l of document.head.querySelectorAll('link[data-wa-theme]')) l.remove();
});

/** Boot a board, put Alice on it, follow her, and read the strip. */
async function followAlice(face: Face) {
  const board = await bootTestBoard(face === 'wa' ? { loadPresenceStrip: loadWa } : {});
  await untilFace(face);
  const alice = joinBoard(board, { id: 'u-alice', name: 'Alice' });
  await alice({ surface: 'board' });
  const before = strip();
  await longPress(board, await rowFor('Alice'));
  const after = strip();
  await alice({ surface: 'doc', docId: 'saltmarsh-notes' });
  return { board, before, after, navigations: board.location.navigations };
}

describe('the Web Awesome strip shows what the plain one does', () => {
  it('draws each circle from a wa-avatar: a circle for a person, a rounded square for an agent', async () => {
    const { before } = await followAlice('wa');
    const avatars = [...el('board-people').querySelectorAll('.board-presence-deck wa-avatar')];
    expect(avatars).toHaveLength(before.length);
    expect(customElements.get('wa-avatar'), 'the component registered itself').toBeDefined();
    expect(before.map((c) => [c.kind, c.shape])).toEqual(
      before.map((c) => [c.kind, c.kind === 'agent' ? 'rounded' : 'circle']),
    );
    expect(el('board-people').querySelector('.board-presence-circle')).toBeNull();
    // The theme file is linked once, for this strip.
    expect(document.querySelectorAll('link[data-wa-theme]')).toHaveLength(1);
  });

  it('shows the same people, labels, initials, follow ring and follow as the plain strip', async () => {
    const plain = await followAlice('plain');
    const wa = await followAlice('wa');

    const who = (s: ReturnType<typeof strip>) =>
      s.map(({ label, kind, following, initials }) => ({
        label,
        kind,
        following,
        initials: initials?.trim(),
      }));
    // A control: the deck has Alice and the agent (never the reader), and the
    // ring moved — so equal lists are not two empty strips agreeing.
    expect(plain.before.map((c) => c.kind).sort()).toEqual(['agent', 'person']);
    expect(who(plain.after).filter((c) => c.following)).toHaveLength(1);

    expect(who(wa.before)).toEqual(who(plain.before));
    expect(who(wa.after)).toEqual(who(plain.after));
    expect(wa.navigations).toEqual(plain.navigations);
    expect(wa.navigations).toEqual([`/workspaces/${WS}/docs/saltmarsh-notes`]);
  });
});
