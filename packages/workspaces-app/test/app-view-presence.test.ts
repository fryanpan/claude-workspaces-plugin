/**
 * An app's view in the presence room: what the frame says about where its
 * viewer looks becomes that person's spot, a follower's host page hands a
 * leader's view back to its own frame, the frame can start and stop a follow,
 * and it is told who else is on the app.
 *
 * The view is the app's own JSON, checked for size; it changes only the
 * spot. Shared state is the app-state socket's, not presence's.
 */
import {
  PERSON_SPOT_FIELD,
  type PresenceSpot,
  parseSpot,
} from '@claude-workspaces/core/workspace-presence';
import { describe, expect, it } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { spotKey } from '../src/presence/follow-model.ts';
import { joinMockPresence, mockAtMessage } from '../src/presence/mock-presence.ts';

const WS = 'w-harbor';
const APP = 'riverbend-map';

describe('a view in a spot', () => {
  it('keeps an app view up to its cap, and drops one over it', () => {
    expect(parseSpot({ surface: 'mock', docId: APP, view: { zoom: 9 } })).toEqual({
      surface: 'mock',
      docId: APP,
      view: { zoom: 9 },
    });
    expect(parseSpot({ surface: 'mock', docId: APP, view: 'x'.repeat(5000) })?.view).toBe(
      undefined,
    );
  });

  it('is a new spot when only the view moved', () => {
    const a: PresenceSpot = { surface: 'mock', docId: APP, view: { zoom: 9 } };
    expect(spotKey(a)).not.toBe(spotKey({ ...a, view: { zoom: 10 } }));
    expect(spotKey(a)).toBe(spotKey({ ...a, view: { zoom: 9 } }));
  });

  it('is shown to the frame as an at message carrying the view', () => {
    expect(mockAtMessage({ surface: 'mock', docId: APP, view: { zoom: 4 } })).toEqual({
      cw: 'at',
      view: { zoom: 4 },
    });
  });
});

function hostPage() {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const client = {
    awareness,
    ydoc: doc,
    destroy: () => {},
    close: () => {},
    onReady: () => {},
  };
  let listener: ((ev: { source: unknown; data: unknown }) => void) | null = null;
  const toFrame: unknown[] = [];
  const frameWindow = { postMessage: (m: unknown) => toFrame.push(m) };
  const onLoad: (() => void)[] = [];
  const frame = {
    contentWindow: frameWindow,
    addEventListener: (type: string, cb: () => void) => {
      if (type === 'load') onLoad.push(cb);
    },
  };
  const presence = joinMockPresence({
    workspaceId: WS,
    docId: APP,
    user: { id: 'u-riverbend', name: 'Riverbend' },
    connect: () => client as never,
    win: {
      location: {
        pathname: `/workspaces/${WS}/apps/${APP}/`,
        search: '',
        origin: 'https://b.test',
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      } as unknown as Storage,
      addEventListener: (type: string, cb: never) => {
        if (type === 'message') listener = cb;
      },
    } as never,
    frame: () => frame as never,
    path: `/workspaces/${WS}/apps/${APP}/`,
  });
  const spots: PresenceSpot[] = [];
  presence.moveTo = (s) => {
    spots.push(s);
  };
  const realFollow = presence.follower.follow.bind(presence.follower);
  const follows: (string | null)[] = [];
  let followed: string | null = null;
  presence.follower.follow = (k) => {
    follows.push(k);
    followed = k;
  };
  presence.follower.key = () => followed;
  const fromFrame = (data: unknown) => listener?.({ source: frameWindow, data });
  return {
    presence,
    awareness,
    spots,
    follows,
    toFrame,
    fromFrame,
    realFollow,
    load: () => {
      for (const cb of onLoad) cb();
    },
    people: () =>
      toFrame.filter((m) => (m as { cw: string }).cw === 'app-people') as {
        people: Record<string, unknown>[];
      }[],
    setFollowed: (k: string) => (followed = k),
  };
}

describe('an app frame and its host page', () => {
  it("makes the frame's view this person's spot", () => {
    const h = hostPage();
    h.fromFrame({ cw: 'app-view', view: { center: [1, 2], zoom: 9 } });
    expect(h.spots.at(-1)).toMatchObject({
      surface: 'mock',
      docId: APP,
      view: { center: [1, 2], zoom: 9 },
    });
  });

  it('stops a follow only for a move the viewer made', () => {
    const h = hostPage();
    h.setFollowed('p-u-bob');
    h.fromFrame({ cw: 'app-view', view: { zoom: 4 } });
    expect(h.follows).toEqual([]);
    h.fromFrame({ cw: 'app-view', view: { zoom: 5 }, user: true });
    expect(h.follows).toEqual([null]);
  });

  it('forgets the frame’s view when the frame loads another page', () => {
    const h = hostPage();
    h.fromFrame({ cw: 'app-view', view: { zoom: 9 } });
    h.load();
    expect(h.spots.at(-1)?.view).toBeUndefined();
    h.fromFrame({ cw: 'here', scroll: 0.5 });
    expect(h.spots.at(-1)).toMatchObject({ scroll: 0.5 });
    expect(h.spots.at(-1)?.view).toBeUndefined();
  });

  it('starts and stops a follow the frame asks for, and ignores a bad key', () => {
    const h = hostPage();
    h.fromFrame({ cw: 'app-follow', key: 'p-u-bob' });
    h.fromFrame({ cw: 'app-follow', key: '../x' });
    h.fromFrame({ cw: 'app-follow', key: null });
    expect(h.follows).toEqual(['p-u-bob', null]);
  });

  it('tells the app at once when a follow starts or ends', () => {
    const h = hostPage();
    const bob = new Awareness(new Y.Doc());
    bob.setLocalState({
      user: { id: 'u-bob', name: 'Bob' },
      surface: 'mock',
      docId: APP,
      [PERSON_SPOT_FIELD]: { surface: 'mock', docId: APP },
      lastActive: 1,
    });
    applyAwarenessUpdate(h.awareness, encodeAwarenessUpdate(bob, [bob.clientID]), 'remote');
    h.fromFrame({ cw: 'app-ready' });
    h.fromFrame({ cw: 'app-follow', key: 'p-u-bob' });
    expect(h.people().at(-1)?.people[0]?.followed).toBe(true);
    h.fromFrame({ cw: 'app-view', view: { zoom: 2 }, user: true });
    expect(h.people().at(-1)?.people[0]?.followed).toBe(false);
  });

  it('asks the frame whether the app client is running', () => {
    const h = hostPage();
    expect(h.toFrame).toContainEqual({ cw: 'app-host' });
  });

  it('shows a leader’s view again to an app that connected after the frame loaded', () => {
    const h = hostPage();
    const bob = new Awareness(new Y.Doc());
    bob.setLocalState({
      user: { id: 'u-bob', name: 'Bob' },
      surface: 'mock',
      docId: APP,
      [PERSON_SPOT_FIELD]: { surface: 'mock', docId: APP, view: { zoom: 6 } },
      lastActive: 1,
    });
    applyAwarenessUpdate(h.awareness, encodeAwarenessUpdate(bob, [bob.clientID]), 'remote');
    // Following Bob posts his view at once, before the app listened.
    h.realFollow('p-u-bob');
    expect(h.toFrame).toContainEqual({ cw: 'at', view: { zoom: 6 } });
    h.toFrame.length = 0;
    h.fromFrame({ cw: 'app-ready' });
    expect(h.toFrame).toContainEqual({ cw: 'at', view: { zoom: 6 } });
  });

  it('tells the frame who is on this app only once the app client said it runs there', () => {
    const h = hostPage();
    const bob = new Awareness(new Y.Doc());
    bob.setLocalState({
      user: { id: 'u-bob', name: 'Bob' },
      surface: 'mock',
      docId: APP,
      [PERSON_SPOT_FIELD]: { surface: 'mock', docId: APP, view: { zoom: 7 } },
      lastActive: 1,
    });
    const elsewhere = new Awareness(new Y.Doc());
    elsewhere.setLocalState({
      user: { id: 'u-saltmarsh', name: 'Saltmarsh' },
      surface: 'doc',
      docId: 'd-other',
      lastActive: 1,
    });
    const share = () => {
      for (const a of [bob, elsewhere]) {
        applyAwarenessUpdate(h.awareness, encodeAwarenessUpdate(a, [a.clientID]), 'remote');
      }
    };
    share();
    // Nothing yet: the frame might hold a page that is not the app.
    expect(h.people()).toEqual([]);
    h.fromFrame({ cw: 'app-ready' });
    const told = h.people().at(-1);
    // What the follow picker needs, and no more: no view, no id.
    expect(told?.people).toEqual([{ key: 'p-u-bob', name: 'Bob', followed: false }]);

    // The frame navigates: it is asked again, and told nothing more until
    // the app says it runs again.
    const asked = h.toFrame.filter((m) => (m as { cw: string }).cw === 'app-host').length;
    h.load();
    expect(h.toFrame.filter((m) => (m as { cw: string }).cw === 'app-host').length).toBe(asked + 1);
    const before = h.people().length;
    bob.setLocalState({
      ...bob.getLocalState(),
      lastActive: 2,
      user: { id: 'u-bob', name: 'Harborlight' },
    });
    share();
    expect(h.people().length).toBe(before);
    h.fromFrame({ cw: 'app-ready' });
    expect(h.people().at(-1)?.people).toEqual([
      { key: 'p-u-bob', name: 'Harborlight', followed: false },
    ]);
  });
});
