#!/usr/bin/env bun
/**
 * Two people on one attached app, in headless Chromium against a real board
 * server and the real bundles, at 1180x820.
 *
 * The app is a fixture map that loads `/widget/app-state.js`. Its view (a
 * zoom level) is each viewer's own; its layers are shared state. Riverbend and
 * Bob are signed in, each in their own browser, on the app's host page. The
 * driver taps the app's own buttons inside each frame and reads both frames:
 *
 * 1. Riverbend zooms; Bob's view stays where it was.
 * 2. Riverbend adds a layer; Bob's frame draws it. The board's agent sets a
 *    layer over its route; both frames draw it.
 * 3. Bob follows Riverbend from inside the app; Riverbend zooms again and Bob's view
 *    follows. The driver polls Bob's frame, bounded at 1s from Riverbend's tap.
 * 4. Bob zooms out on his own, which ends the follow; Riverbend zooms again and
 *    Bob's view stays put once his host page has seen Riverbend's new view.
 *
 * Spawned by `app-multiplayer-browser.test.ts`, which reads the JSON it
 * prints last.
 *
 * audit: no-text — every value it returns came from the running page and server.
 */
import type { Cdp } from '../../../scripts/headless-chrome.ts';
import {
  type Surface,
  frameSessions,
  frameSurface,
  tap,
} from '../../widget/test/frame-driver-kit.ts';
import { APP_HTML, LAYERS, ZOOM, button } from './app-multiplayer-fixture.ts';
import {
  bootBoard,
  deadline,
  navigate,
  openPerson,
  personIdOf,
  phase,
  shutdown,
  until,
} from './follow-browser-kit.ts';

const TAG = 'app-multiplayer';

export interface MultiplayerRun {
  /** After Riverbend zoomed to 3: each frame's zoom. */
  ownViews: { riverbend: number; bob: number };
  /** Riverbend's zoom as the server's presence room holds her spot. */
  riverbendSpotZoom: number | null;
  /** The layers each frame drew after Riverbend added one. */
  sharedByPerson: { riverbend: string[]; bob: string[] };
  /** The layers each frame drew after the agent set one. */
  sharedByAgent: { riverbend: string[]; bob: string[] };
  /** Bob's frame listed Riverbend as someone he could follow. */
  bobSawRiverbend: boolean;
  /** Bob's zoom once the follow landed, and after Riverbend zoomed to 4. */
  followLanded: number;
  followed: number;
  /** Bob's view reached Riverbend's within the 1s poll bound. */
  followWithinBound: boolean;
  /** After Bob zoomed out on his own and Riverbend zoomed to 5: Bob's zoom, and
   *  Riverbend's zoom as the presence room holds her spot. */
  afterOwnMove: { bob: number; riverbendAt: number | null; stillFollowing: boolean };
}

async function zoomOf(s: Surface): Promise<number> {
  return Number(await s.eval(ZOOM));
}

async function main(): Promise<void> {
  deadline(TAG, 170_000);
  phase(TAG, 'boot the board');
  const board = await bootBoard(TAG);
  const dev = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  });
  try {
    const app = String(
      (
        await board.post(`/workspaces/${board.ws}/apps`, {
          docId: 'riverbend-map',
          origin: `http://127.0.0.1:${dev.port}/`,
        })
      ).docId,
    );
    const page = `${board.base}/workspaces/${board.ws}/apps/${app}/`;
    const marker = "!!document.getElementById('zoom-in')";
    const open = async (anonId: string, name: string): Promise<{ cdp: Cdp; frame: Surface }> => {
      const cdp = await openPerson(1180, 820, { anonId, name, ws: board.ws, signIn: true });
      const frame = frameSurface(cdp, await frameSessions(cdp), marker);
      await navigate(cdp, page);
      await until(`${name}'s app connected`, () => frame.eval('window.__ready ? true : null'));
      return { cdp, frame };
    };
    phase(TAG, 'open Riverbend and Bob');
    const riverbend = await open('riverbend', 'Riverbend');
    const bob = await open('bob', 'Bob');
    const riverbendId = personIdOf('riverbend');

    phase(TAG, 'Riverbend zooms; Bob stays');
    await tap(riverbend.cdp, riverbend.frame, button('zoom-in'), 'Riverbend zoom in');
    await tap(riverbend.cdp, riverbend.frame, button('zoom-in'), 'Riverbend zoom in');
    await until('Riverbend at zoom 3', async () =>
      (await zoomOf(riverbend.frame)) === 3 ? true : null,
    );
    const riverbendSpotZoom = await until('Riverbend spot carries her view', () => {
      const z = (board.spotOf(riverbendId)?.view as { zoom?: number } | undefined)?.zoom;
      return z === 3 ? z : null;
    }).catch(() => null);
    const ownViews = { riverbend: await zoomOf(riverbend.frame), bob: await zoomOf(bob.frame) };

    phase(TAG, 'Riverbend adds a layer; Bob draws it');
    await tap(riverbend.cdp, riverbend.frame, button('add-layer'), 'Riverbend add layer');
    const layersOn = async (s: Surface, n: number) => {
      const l = (await s.eval(LAYERS)) as string[] | null;
      return l && l.length >= n ? l : null;
    };
    const sharedByPerson = {
      riverbend: await until('Riverbend drew her layer', () => layersOn(riverbend.frame, 1)),
      bob: await until('Bob drew Riverbend’s layer', () => layersOn(bob.frame, 1)),
    };

    phase(TAG, 'the agent adds a layer; both draw it');
    await board.post(`/workspaces/${board.ws}/docs/${app}/agent-components/app/state`, {
      ops: [{ op: 'push', path: 'layers', value: 'harborlight-tides' }],
      author: { id: 'agent-house-lead', name: 'Harborlight', kind: 'agent' },
    });
    const sharedByAgent = {
      riverbend: await until('Riverbend drew the agent layer', () => layersOn(riverbend.frame, 2)),
      bob: await until('Bob drew the agent layer', () => layersOn(bob.frame, 2)),
    };

    phase(TAG, 'Bob follows Riverbend from inside the app');
    const bobSawRiverbend =
      (await until('Bob sees Riverbend on the app', () =>
        bob.frame.eval(
          `(window.__app?.people ?? []).some((p) => p.key === ${JSON.stringify(`p-${riverbendId}`)}) || null`,
        ),
      )) === true;
    await tap(bob.cdp, bob.frame, button('follow'), 'Bob follow');
    const followLanded = await until('Bob lands on Riverbend’s view', async () =>
      (await zoomOf(bob.frame)) === 3 ? 3 : null,
    );
    await tap(riverbend.cdp, riverbend.frame, button('zoom-in'), 'Riverbend zoom in');
    let followWithinBound = true;
    const followed = await until(
      'Bob follows Riverbend to zoom 4',
      async () => ((await zoomOf(bob.frame)) === 4 ? 4 : null),
      1_000,
    ).catch(() => {
      followWithinBound = false;
      return zoomOf(bob.frame);
    });

    phase(TAG, 'Bob moves on his own; the follow ends');
    await tap(bob.cdp, bob.frame, button('zoom-out'), 'Bob zoom out');
    await until('Bob at his own zoom', async () => ((await zoomOf(bob.frame)) === 3 ? true : null));
    // Bob's host page heard his own move before Riverbend's next one: the follow
    // is off in his presence before Riverbend zooms.
    await until('Bob stopped following', () =>
      bob.frame.eval('(window.__app?.people ?? []).every((p) => !p.followed) || null'),
    );
    await tap(riverbend.cdp, riverbend.frame, button('zoom-in'), 'Riverbend zoom in');
    const riverbendAt = await until('Riverbend’s spot at zoom 5', () => {
      const z = (board.spotOf(riverbendId)?.view as { zoom?: number } | undefined)?.zoom;
      return z === 5 ? z : null;
    }).catch(() => null);
    const afterOwnMove = {
      bob: await zoomOf(bob.frame),
      riverbendAt,
      stillFollowing:
        (await bob.frame.eval('(window.__app?.people ?? []).some((p) => p.followed)')) === true,
    };

    const run: MultiplayerRun = {
      ownViews,
      riverbendSpotZoom,
      sharedByPerson,
      sharedByAgent,
      bobSawRiverbend,
      followLanded,
      followed,
      followWithinBound,
      afterOwnMove,
    };
    process.stdout.write(`${JSON.stringify(run)}\n`);
  } finally {
    dev.stop(true);
    await shutdown();
  }
}

await main().then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(`[${TAG}] ${err instanceof Error ? err.stack : String(err)}\n`);
    void shutdown().finally(() => process.exit(1));
  },
);
