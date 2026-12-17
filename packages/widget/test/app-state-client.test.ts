/**
 * The app state client against a scripted socket and a scripted host page:
 * it reads the seed, holds the state the server sends, resolves a write on
 * `ok` and rejects it on `error`, keeps the newest token for a reconnect,
 * says its view to the host page, and hands a leader's view and the people
 * on the app to the page.
 */
import { APP_STATE_SEED_ATTR, appStateSeedJson } from '@claude-workspaces/core/app-state';
import { describe, expect, it } from 'vitest';
import { connectAppState, readAppStateSeed } from '../src/app-state/app-state-client.ts';

const SEED = {
  socket: '/workspaces/w-harbor/docs/d-river/app-state',
  token: 'first',
  expiresAt: Number.MAX_SAFE_INTEGER,
  viewer: { id: 'u-riverbend', name: 'Riverbend', role: 'edit' as const, canWrite: true },
};

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  frame(msg: Record<string, unknown>): void {
    this.readyState = 1;
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

function harness() {
  FakeSocket.all = [];
  const posted: unknown[] = [];
  let host: ((data: unknown) => void) | null = null;
  const env = {
    WebSocket: FakeSocket as unknown as new (url: string) => WebSocket,
    location: { protocol: 'https:', host: 'board.example' },
    wait: () => Promise.resolve(),
    post: (m: unknown) => posted.push(m),
    onHost: (fn: (data: unknown) => void) => {
      host = fn;
    },
  };
  const last = () => FakeSocket.all[FakeSocket.all.length - 1] as FakeSocket;
  return { env, posted, last, host: (d: unknown) => host?.(d) };
}

async function opened(state: Record<string, unknown> = {}, canWrite = true) {
  const h = harness();
  const p = connectAppState(SEED, h.env);
  h.last().frame({ type: 'ready', state, canWrite });
  return { ...h, app: await p };
}

describe('app state client', () => {
  it('reads the seed the server wrote into the page', () => {
    const doc = {
      querySelector: (sel: string) =>
        sel === `script[${APP_STATE_SEED_ATTR}]` ? { textContent: appStateSeedJson(SEED) } : null,
    };
    expect(readAppStateSeed(doc)?.viewer.name).toBe('Riverbend');
    expect(readAppStateSeed({ querySelector: () => null })).toBeNull();
  });

  it('opens with the token and holds the state the server sends', async () => {
    const { app, last } = await opened({ layers: ['parks'] });
    expect(last().url).toBe(
      'wss://board.example/workspaces/w-harbor/docs/d-river/app-state?token=first',
    );
    expect(app.get('layers')).toEqual(['parks']);
    const seen: unknown[] = [];
    app.on('state', (s) => seen.push(s));
    last().frame({ type: 'state', state: { layers: ['parks', 'trails'] } });
    expect(app.get(['layers', 1])).toBe('trails');
    expect(seen).toEqual([{ layers: ['parks', 'trails'] }]);
  });

  it('resolves a write on ok and rejects it on error', async () => {
    const { app, last } = await opened();
    const ok = app.set('zoom', 12);
    const sent = last().sent[0] as { type: string; path: string; value: number; id: string };
    expect(sent).toMatchObject({ type: 'set', path: 'zoom', value: 12 });
    last().frame({ type: 'ok', id: sent.id });
    await expect(ok).resolves.toBeUndefined();

    const bad = app.push('layers', 'x');
    const id = (last().sent[1] as { id: string }).id;
    last().frame({ type: 'error', code: 'read_only', message: 'view only', id });
    await expect(bad).rejects.toThrow('view only');
  });

  it('refuses a write before sending it when the socket is read-only', async () => {
    const { app, last } = await opened({}, false);
    expect(app.canWrite).toBe(false);
    await expect(app.delete('zoom')).rejects.toThrow(/read-only/);
    expect(last().sent).toEqual([]);
  });

  it('opens again with the newest token after a drop', async () => {
    const { last } = await opened();
    last().frame({ type: 'token', token: 'second', expiresAt: Number.MAX_SAFE_INTEGER });
    last().close();
    await new Promise((r) => setTimeout(r, 0));
    expect(last().url).toContain('token=second');
  });

  it('says its view to the host page, and hands on a view and the people it is told', async () => {
    const { app, posted, host } = await opened();
    posted.length = 0;
    app.setView({ center: [1, 2], zoom: 9 });
    app.setView({ zoom: 10 }, { user: false });
    app.follow('p-bob');
    app.follow(null);
    expect(posted).toEqual([
      { cw: 'app-view', view: { center: [1, 2], zoom: 9 }, user: true },
      { cw: 'app-view', view: { zoom: 10 } },
      { cw: 'app-follow', key: 'p-bob' },
      { cw: 'app-follow', key: null },
    ]);

    const shown: unknown[] = [];
    const people: unknown[] = [];
    app.on('show', (v) => shown.push(v));
    app.on('people', (p) => people.push(p));
    host({ cw: 'at', view: { zoom: 4 } });
    host({ cw: 'at', quote: 'no view here' });
    const bob = { key: 'p-bob', name: 'Bob', followed: true };
    host({ cw: 'app-people', people: [bob] });
    expect(shown).toEqual([{ zoom: 4 }]);
    expect(people).toEqual([[bob]]);
    expect(app.people).toEqual([bob]);
  });

  it('says it is running on connect and whenever a host page asks', async () => {
    const h = harness();
    const p = connectAppState(SEED, h.env);
    h.last().frame({ type: 'ready', state: {}, canWrite: true });
    await p;
    expect(h.posted).toEqual([{ cw: 'app-ready' }]);
    h.host({ cw: 'app-host' });
    expect(h.posted).toEqual([{ cw: 'app-ready' }, { cw: 'app-ready' }]);
    // A host page that asks after the app said its view (the frame's load
    // fired late and cleared it) is told the view again, as the app's own.
    (await p).setView({ zoom: 2 }, { user: true });
    h.posted.length = 0;
    h.host({ cw: 'app-host' });
    expect(h.posted).toEqual([{ cw: 'app-ready' }, { cw: 'app-view', view: { zoom: 2 } }]);
  });

  it('keeps a view shown before the app listened, and hands it to the first listener', async () => {
    const h = harness();
    const p = connectAppState(SEED, h.env);
    // The follower's host page posts the leader's view on the frame's load,
    // before the socket is ready and so before the app can call on('show').
    h.host({ cw: 'at', view: { zoom: 3 } });
    h.last().frame({ type: 'ready', state: {}, canWrite: true });
    const app = await p;
    expect(app.shown).toEqual({ zoom: 3 });
    const shown: unknown[] = [];
    app.on('show', (v) => shown.push(v));
    expect(shown).toEqual([{ zoom: 3 }]);
    // Handed once: a second listener is not shown it again.
    const again: unknown[] = [];
    app.on('show', (v) => again.push(v));
    expect(again).toEqual([]);
  });

  it('marks a view as the viewer’s own only when the app did not make it to show a leader', async () => {
    const { app, posted, host } = await opened();
    app.on('show', (v) => app.setView(v));
    posted.length = 0;
    host({ cw: 'at', view: { zoom: 6 } });
    // A move that lands later on the view just shown, as a map's moveend does.
    app.setView({ zoom: 6 });
    app.setView({ zoom: 7 });
    app.setView({ zoom: 8 }, { user: true });
    expect(posted).toEqual([
      { cw: 'app-view', view: { zoom: 6 } },
      { cw: 'app-view', view: { zoom: 6 } },
      { cw: 'app-view', view: { zoom: 7 }, user: true },
      { cw: 'app-view', view: { zoom: 8 }, user: true },
    ]);
  });

  it('reads a path the way the server writes it: own keys only, empty segments kept', async () => {
    const { app } = await opened({ pins: { '': 1, a: 2 }, layers: ['x'] });
    expect(app.get('pins.')).toBe(1);
    expect(app.get('pins.a')).toBe(2);
    expect(app.get('constructor')).toBeUndefined();
    expect(app.get(['layers', 0])).toBe('x');
  });

  it('drops a view that is too large to share', async () => {
    const { app, posted } = await opened();
    posted.length = 0;
    app.setView({ big: 'x'.repeat(5000) });
    expect(posted).toEqual([]);
  });
});
