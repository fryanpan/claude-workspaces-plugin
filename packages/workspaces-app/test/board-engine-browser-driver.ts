#!/usr/bin/env bun
/**
 * Which engine the browser drivers' own server puts a board and a doc on.
 *
 * It boots the kit's server with no switch named, as every follow driver
 * does, opens the board and then the doc in headless Chromium, and reports
 * the rooms the core holds, how many sockets the doc has on either path, the
 * board record's `active`, and which presence strip the page drew.
 *
 * Spawned by `board-engine-browser.test.ts`, which reads the JSON it prints
 * last.
 */
import { workspaceDocId } from '../../server/src/task-projection.ts';
import {
  bootBoard,
  closePerson,
  deadline,
  navigate,
  openPerson,
  shutdown,
  until,
} from './follow-browser-kit.ts';

export interface PageEngine {
  /** Open sockets on the page's doc, whichever path serves them. */
  sockets: number;
  /** Whether the core holds a room for that doc. */
  onCore: boolean;
}

export interface BoardEngineRun {
  board: PageEngine;
  doc: PageEngine;
  /** `collabCore.active` in the record the board page reads. */
  active: boolean;
  /** Which strip the board page drew its circles with. */
  strip: 'wa' | 'classic';
}

const STRIP = `document.querySelector('#board-people .board-presence-wa wa-avatar') ? 'wa'
  : document.querySelector('#board-people .board-presence-circle') ? 'classic' : null`;

async function main(): Promise<void> {
  deadline('board-engine-driver', 100_000);
  const b = await bootBoard('board-engine');
  const engineOf = (docId: string) =>
    until(`a socket on ${docId}`, () => {
      const sockets = b.server.docStore.peek(docId)?.conns.size ?? 0;
      const onCore = b.server.collabCore.path.openRooms().includes(docId);
      return sockets > 0 ? { sockets, onCore } : null;
    });
  const alice = await openPerson(1180, 820, { anonId: 'alice-engine', name: 'Alice', ws: b.ws });
  await navigate(alice, `${b.base}/workspaces/${b.ws}`);
  const board = await engineOf(workspaceDocId(b.ws));
  const res = await fetch(`${b.base}/workspaces/${b.ws}?format=json`);
  const record = (await res.json()) as { collabCore?: { active?: boolean } };
  const active = record.collabCore?.active === true;
  // The strip starts as the old one and is swapped once its chunk loads, so
  // wait for the one the record names; a strip that never comes fails here.
  const strip = await until('the strip the record names', async () => {
    const face = (await alice.evaluate(STRIP)) as BoardEngineRun['strip'] | null;
    return face === (active ? 'wa' : 'classic') ? face : null;
  });
  await navigate(alice, `${b.base}/workspaces/${b.ws}/docs/${b.docId}`);
  const doc = await engineOf(b.docId);
  await closePerson(alice);
  await shutdown();
  process.stdout.write(
    `${JSON.stringify({ board, doc, active, strip } satisfies BoardEngineRun)}\n`,
  );
  process.exit(0);
}

main().catch(async (err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  await shutdown();
  process.exit(1);
});
