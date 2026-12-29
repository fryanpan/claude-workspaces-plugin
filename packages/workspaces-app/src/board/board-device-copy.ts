/**
 * The board's tasks from a copy kept in this browser, shown until the
 * server's state is in.
 *
 * **The copy never touches the board's live doc.** It is opened in a doc of
 * its own that only the drawing code reads, and dropped once the server's
 * whole state is in the live one. So the server never hears of it: it cannot
 * be refused for holding another build of the doc (`MSG_RESET`, which reloads
 * the page), nor mix with one, and what the page shows after the sync is what
 * a page without a copy shows. That is why nothing here compares histories
 * the way a doc's copy must (`serverLostHistory` in `doc-cache.ts`).
 *
 * **Who may see it.** It is a row in the doc copies' store, so an identity
 * change and sign-out delete it with them. It is drawn only once this load's
 * session has named the reader it was kept for, and the server has given that
 * reader the board's record. A refused or retired board deletes it.
 *
 * **It holds nothing up.** The boot never waits for it. A database that
 * answers late, or never, leaves the page loading as it did without one.
 */
import type { FeedbackClient } from '@claude-workspaces/core';
import * as Y from 'yjs';
import type { BootStorage, BootWindow } from '../boot-env.ts';
import {
  type DocCacheStore,
  boardCopyKey,
  cacheIdentity,
  recordedWho,
  settleCacheIdentity,
} from '../doc-cache.ts';
import type { BoardSeed } from './board-early-reads.ts';
import type { BoardGoal, BoardWorkspaceInfo } from './board-model.ts';

/** From the server's state to the first write, clear of the load itself. */
export const FIRST_WRITE_MS = 5_000;
/** Between writes on an open board. Each encodes the whole doc. */
export const WRITE_EVERY_MS = 5 * 60_000;

/** The answers that say this reader may not have the board. */
const REFUSED = [401, 403, 404];

export interface BoardDeviceCopyDeps {
  workspaceId: string;
  /** Null where the browser has no database, or a test hands none in. */
  store: DocCacheStore | null;
  storage: BootStorage;
  /** This load's `/api/auth/session` body. */
  session: Promise<unknown>;
  /** This load's board record; null when it was not answered with one. */
  record: Promise<{ workspace: Pick<BoardWorkspaceInfo, 'retiredAt'> } | null>;
  /** Ask for the record again and pass its status to `heard`. Null when it was
   *  not answered with one; never rejects. */
  ask: () => Promise<unknown>;
  seed: Pick<BoardSeed, 'serverStateIn' | 'onServerState'>;
  client: Pick<FeedbackClient, 'ydoc' | 'onStatus'>;
  /** Where the page says it is being hidden. */
  page: BootWindow;
  /** The copy can now be drawn, or was taken away before the server's state. */
  onChange: () => void;
}

export interface BoardDeviceCopy {
  /** The copy's task rows while it stands in for the server's, else null. */
  rows(): Y.Map<unknown> | null;
  /** The goals those rows sit under, as they were then. */
  goals(): BoardGoal[] | null;
  /** The status the board's record was answered with. */
  heard(status: number): void;
}

export function boardDeviceCopy(deps: BoardDeviceCopyDeps): BoardDeviceCopy {
  const { store, storage, seed, client, page } = deps;
  const key = boardCopyKey(deps.workspaceId);
  let copy: Y.Doc | null = null;
  let who: string | null = null;
  let refused = false;
  let dirty = false;
  let written = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const standing = (): Y.Doc | null => (seed.serverStateIn() ? null : copy);
  const drop = (): void => {
    copy?.destroy();
    copy = null;
  };
  const refuse = (): void => {
    if (refused) return;
    refused = true;
    void store?.delete(key);
    const shown = standing() !== null;
    drop();
    if (shown) deps.onChange();
  };

  const write = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!store || !dirty || refused || who === null || !seed.serverStateIn()) return;
    // Another tab may have signed out, or in as somebody else, since.
    if (recordedWho(storage) !== who) return;
    if (client.ydoc.getMap('workspace').has('retiredAt')) {
      refuse();
      return;
    }
    dirty = false;
    written = true;
    void store.put(key, {
      who,
      state: Y.encodeStateAsUpdate(client.ydoc),
      serverStateVector: Y.encodeStateVector(client.ydoc),
      // `code`: a doc page seeds an editor from markdown copies only.
      meta: { docType: 'code', sourceUrl: '', workspaceId: '', relPath: '', diffTarget: '' },
      savedAt: Date.now(),
    });
  };
  const arm = (): void => {
    if (timer !== null || !dirty || refused || who === null || !seed.serverStateIn()) return;
    timer = setTimeout(write, written ? WRITE_EVERY_MS : FIRST_WRITE_MS);
  };

  const show = async (kept: DocCacheStore): Promise<void> => {
    const found = kept.get(key).catch(() => null);
    // Unknown is not "nobody": with no answer there is no copy, and no write.
    const known = cacheIdentity(await deps.session.catch(() => null));
    if (known === null) return;
    who = await settleCacheIdentity(known, storage, kept);
    arm();
    const record = await deps.record.catch(() => null);
    if (!record) return;
    if (record.workspace.retiredAt !== undefined) {
      refuse();
      return;
    }
    const held = await found;
    if (!held || held.who !== who || refused || seed.serverStateIn()) return;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, held.state);
    } catch {
      return;
    }
    if (doc.getMap('tasks').size === 0) return;
    copy = doc;
    deps.onChange();
  };

  if (store) {
    void show(store);
    client.ydoc.on('update', () => {
      dirty = true;
      arm();
    });
    seed.onServerState(() => {
      drop();
      arm();
    });
    const onHide = (): void => {
      if (globalThis.document?.visibilityState !== 'visible') write();
    };
    page.addEventListener('pagehide', write);
    page.addEventListener('visibilitychange', onHide);

    // A socket turned away before it opened may be a reader taken off the
    // board, which the handshake does not say. The record's status does.
    let opened = false;
    let asking = false;
    /** The board answered since the socket was last open: it is the socket
     *  that cannot connect, and asking on every try would tell no more. */
    let answered = false;
    client.onStatus((s) => {
      if (s !== 'closed') {
        opened = s === 'open';
        if (opened) answered = false;
        return;
      }
      if (opened || asking || answered || refused) return;
      asking = true;
      void deps.ask().then((record) => {
        asking = false;
        answered = record !== null;
      });
    });
  }

  return {
    rows: () => standing()?.getMap('tasks') ?? null,
    goals: () => (standing()?.getMap('workspace').get('goals') as BoardGoal[] | undefined) ?? null,
    heard(status) {
      if (REFUSED.includes(status)) refuse();
    },
  };
}
