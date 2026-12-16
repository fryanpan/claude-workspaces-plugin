/**
 * The app state relay driven directly, with a fake `docOf` and fake sockets:
 * a write fans out to every socket on the doc and to no other doc's, a
 * read-only socket's write changes nothing, the watch moves onto a doc's new
 * Y.Doc after an eviction and sends the state it holds, the token refresh,
 * and a doc that is gone closes its sockets with GONE. And the seed: written
 * into the head of a page that names the client, and nowhere else.
 */
import { describe, expect, it } from 'bun:test';
import {
  APP_STATE_CLOSE_GONE,
  APP_STATE_COMPONENT,
  APP_STATE_SEED_ATTR,
  type AppStateSeed,
} from '@claude-workspaces/core/app-state';
import { applyStateOps, readComponentState } from '@claude-workspaces/core/mdx-component-state';
import * as Y from 'yjs';
import { AppStateRelay, type AppStateSocket } from '../src/app-state/relay.ts';
import { withAppStateSeed } from '../src/app-state/seed.ts';
import { waitFor } from './wait-for.ts';

class FakeSocket implements AppStateSocket {
  sent: Record<string, unknown>[] = [];
  closed: number | null = null;
  constructor(public data: AppStateSocket['data']) {}
  send(msg: string): void {
    this.sent.push(JSON.parse(msg));
  }
  close(code?: number): void {
    this.closed = code ?? 1000;
  }
  last(type: string): Record<string, unknown> | undefined {
    return this.sent.filter((m) => m.type === type).at(-1);
  }
}

function relay(refreshMs = 60_000) {
  const docs = new Map<string, Y.Doc | null>([
    ['riverbend-map', new Y.Doc()],
    ['saltmarsh-map', new Y.Doc()],
  ]);
  const minted: string[] = [];
  const r = new AppStateRelay({
    docOf: (id) => docs.get(id) ?? null,
    mint: (_ws, _doc, viewer, role) => {
      minted.push(`${viewer}:${role}`);
      return { token: `t-${minted.length}`, expiresAt: Date.now() + 60_000 };
    },
    refreshMs,
  });
  const open = (docId: string, canWrite: boolean, viewer = 'p-riverbend') => {
    const s = new FakeSocket({ docId, workspaceId: 'w-harbor', appViewer: viewer, canWrite });
    r.onOpen(s);
    return s;
  };
  const write = (s: FakeSocket, value: unknown, id = 'w1') =>
    r.onText(s, JSON.stringify({ type: 'set', path: 'pins.ferry', value, id }));
  return { r, docs, minted, open, write };
}

describe('the app state relay', () => {
  it('sends a write to every socket on the doc and to none on another doc', () => {
    const h = relay();
    const riverbend = h.open('riverbend-map', true);
    const bob = h.open('riverbend-map', false, 'p-bob');
    const other = h.open('saltmarsh-map', true, 'p-other');
    expect(riverbend.last('ready')).toEqual({ type: 'ready', state: {}, canWrite: true });
    expect(bob.last('ready')?.canWrite).toBe(false);

    h.write(riverbend, { at: [1, 2] });
    expect(riverbend.last('ok')).toEqual({ type: 'ok', id: 'w1' });
    expect(bob.last('state')).toEqual({
      type: 'state',
      state: { pins: { ferry: { at: [1, 2] } } },
    });
    expect(other.last('state')).toBeUndefined();
  });

  it('refuses a read-only socket’s write and changes nothing', () => {
    const h = relay();
    const riverbend = h.open('riverbend-map', true);
    const bob = h.open('riverbend-map', false, 'p-bob');
    h.write(bob, 'nope', 'w9');
    expect(bob.last('error')).toMatchObject({ code: 'read_only', id: 'w9' });
    expect(riverbend.last('state')).toBeUndefined();
    expect(readComponentState(h.docs.get('riverbend-map') as Y.Doc, APP_STATE_COMPONENT)).toEqual(
      {},
    );
  });

  it('refuses a message larger than any write could be, without parsing it', () => {
    const h = relay();
    const bob = h.open('riverbend-map', false, 'p-bob');
    // Not even JSON: a parse would answer bad_message; the size check answers first.
    h.r.onText(bob, `{${'x'.repeat(400 * 1024)}`);
    expect(bob.last('error')).toMatchObject({ code: 'refused' });
    expect(String(bob.last('error')?.message)).toContain('too large');
  });

  it('moves onto the doc’s new Y.Doc after an eviction and sends what it holds', () => {
    const h = relay();
    const riverbend = h.open('riverbend-map', true);
    const bob = h.open('riverbend-map', true, 'p-bob');
    const old = h.docs.get('riverbend-map') as Y.Doc;

    // The doc is evicted and hydrated again: a new Y.Doc holding the state
    // the old one persisted, plus a change an agent made after.
    const fresh = new Y.Doc();
    applyStateOps(fresh, APP_STATE_COMPONENT, [{ op: 'set', path: 'layers', value: ['tides'] }]);
    h.docs.set('riverbend-map', fresh);

    h.write(riverbend, { at: [3, 4] });
    expect(bob.last('state')?.state).toEqual({
      layers: ['tides'],
      pins: { ferry: { at: [3, 4] } },
    });

    // The old Y.Doc's observer is gone: a change there reaches nobody.
    const before = bob.sent.length;
    applyStateOps(old, APP_STATE_COMPONENT, [{ op: 'set', path: 'stale', value: 1 }]);
    expect(bob.sent.length).toBe(before);
  });

  it('stops watching a doc when its last socket closes', () => {
    const h = relay();
    const riverbend = h.open('riverbend-map', true);
    h.r.onClose(riverbend);
    expect(h.r.openOn('riverbend-map')).toBe(0);
    const before = riverbend.sent.length;
    applyStateOps(h.docs.get('riverbend-map') as Y.Doc, APP_STATE_COMPONENT, [
      { op: 'set', path: 'x', value: 1 },
    ]);
    expect(riverbend.sent.length).toBe(before);
  });

  it('sends each open socket a fresh token for its role, and closes with GONE once the doc is gone', async () => {
    const h = relay(5);
    const riverbend = h.open('riverbend-map', true);
    const bob = h.open('riverbend-map', false, 'p-bob');
    await waitFor(() => riverbend.last('token') && bob.last('token'), {
      describe: 'both sockets sent a token',
    });
    expect(h.minted).toContain('p-riverbend:edit');
    expect(h.minted).toContain('p-bob:view');

    h.docs.set('riverbend-map', null);
    await waitFor(() => riverbend.closed !== null && bob.closed !== null, {
      describe: 'both sockets closed',
    });
    expect(riverbend.closed).toBe(APP_STATE_CLOSE_GONE);
    h.r.onClose(riverbend);
    h.r.onClose(bob);
  });

  it('re-reads the viewer’s access: a demoted socket is told, refused, and minted a view token', async () => {
    const h = relay(5);
    let editor = true;
    const s = new FakeSocket({
      docId: 'riverbend-map',
      workspaceId: 'w-harbor',
      appViewer: 'p-alice',
      canWrite: true,
      stillMayWrite: () => editor,
    });
    h.r.onOpen(s);
    await waitFor(() => h.minted.includes('p-alice:edit'), { describe: 'an edit token' });

    editor = false;
    const mintedBefore = h.minted.length;
    await waitFor(() => h.minted.length > mintedBefore, { describe: 'the next refresh' });
    expect(h.minted.slice(mintedBefore)).not.toContain('p-alice:edit');
    expect(h.minted.at(-1)).toBe('p-alice:view');
    expect(s.last('ready')?.canWrite).toBe(false);
    expect(s.data.canWrite).toBe(false);

    h.write(s, { at: [3, 4] });
    expect(s.last('error')).toMatchObject({ code: 'read_only', id: 'w1' });
    expect(readComponentState(h.docs.get('riverbend-map') as Y.Doc, APP_STATE_COMPONENT)).toEqual(
      {},
    );
    h.r.onClose(s);
  });

  it('refuses the first write after a demotion, before any refresh', () => {
    const h = relay();
    let editor = true;
    const s = new FakeSocket({
      docId: 'riverbend-map',
      workspaceId: 'w-harbor',
      appViewer: 'p-bob',
      canWrite: true,
      stillMayWrite: () => editor,
    });
    h.r.onOpen(s);
    h.write(s, 1, 'a');
    expect(s.last('ok')).toEqual({ type: 'ok', id: 'a' });
    editor = false;
    h.write(s, 2, 'b');
    expect(s.last('error')).toMatchObject({ code: 'read_only', id: 'b' });
    expect(s.last('ready')?.canWrite).toBe(false);
    h.r.onClose(s);
  });

  it('closes a socket that opens on a doc that is gone', () => {
    const h = relay();
    const s = h.open('harborlight-gone', true);
    expect(s.closed).toBe(APP_STATE_CLOSE_GONE);
    expect(s.last('ready')).toBeUndefined();
  });
});

describe('the app state seed', () => {
  const seed: AppStateSeed = {
    socket: '/workspaces/w-harbor/docs/riverbend-map/app-state',
    token: 'as1.x',
    expiresAt: 1,
    viewer: {
      id: 'p-riverbend',
      name: 'Riverbend </script><script>alert(1)',
      role: 'edit',
      canWrite: true,
    },
  };
  const CLIENT = '<script src="/widget/app-state.js"></script>';

  it('goes into the head of a page that names the client, as data that cannot close its tag', () => {
    const out = withAppStateSeed(
      `<html><head lang="en">${CLIENT}</head><body></body></html>`,
      () => seed,
    );
    expect(
      out.startsWith(
        `<html><head lang="en"><script type="application/json" ${APP_STATE_SEED_ATTR}>`,
      ),
    ).toBe(true);
    expect(out.match(/<\/script>/g)?.length).toBe(2);
  });

  it('goes first in a page with no head', () => {
    const out = withAppStateSeed(`${CLIENT}<p>map</p>`, () => seed);
    expect(out.startsWith(`<script type="application/json" ${APP_STATE_SEED_ATTR}>`)).toBe(true);
  });

  it('leaves a page that does not name the client alone, and mints nothing for it', () => {
    let minted = 0;
    const page = '<html><head><script src="/widget/app-state.json"></script></head></html>';
    expect(
      withAppStateSeed(page, () => {
        minted++;
        return seed;
      }),
    ).toBe(page);
    expect(minted).toBe(0);
  });
});
