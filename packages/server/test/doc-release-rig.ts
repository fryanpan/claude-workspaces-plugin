/**
 * Docs of every kind on a real server, loaded, used and evicted, with a
 * `WeakRef` to each `Y.Doc` so a test can ask the collector which are gone.
 *
 * Only `WeakRef`s leave this module. A strong reference to a `Y.Doc` in a
 * test's own variable would be the leak the test reports.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import type { ServerHandle } from '../src/server.ts';
import { workspaceDocId } from '../src/task-projection.ts';
import { taskBodyDocId } from '../src/task-row.ts';
import { signIn } from './auth-widget-token-harness.ts';
import { type Page, appendParagraph, openPage, proseText } from './collab-core-page.ts';
import { waitFor } from './wait-for.ts';
import { seedBoard } from './workspace-seed.ts';

const ALICE = { id: 'agent-alice', name: 'Alice', kind: 'agent' };

/** One kind of doc: how to make the nth, and what a load of it is for. */
export interface DocKind {
  name: string;
  /** Make doc `n` and say its id and its board. */
  make: (n: number) => Promise<DocAddress>;
  /** Load the doc through the server and use it. */
  use: (doc: DocAddress, round: number) => Promise<void>;
}

export interface DocAddress {
  ws: string;
  docId: string;
}

export interface Rig {
  kinds: DocKind[];
  /** Load, use and evict every doc once. Answers a ref to each `Y.Doc`. */
  cycle: (kind: DocKind, docs: readonly DocAddress[], round: number) => Promise<WeakRef<Y.Doc>[]>;
}

export async function createRig(h: ServerHandle, dataDir: string): Promise<Rig> {
  const base = `http://127.0.0.1:${h.port}`;
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return JSON.parse(text) as T;
  };
  const ws = await seedBoard(base, { name: 'Riverbend' });
  // Signed in, because a page that is not has its edits dropped unread.
  const cookie = await signIn(base, 'alice@example.com');
  const at = (d: DocAddress) => `/workspaces/${d.ws}/docs/${encodeURIComponent(d.docId)}`;

  const addTask = async (board: string, n: number): Promise<string> =>
    (
      await call<{ task: { id: string } }>('POST', `/workspaces/${board}/tasks`, {
        title: `Alice can read tide table ${n}`,
        body: `The Harborlight table for day ${n}.`,
        author: ALICE,
      })
    ).task.id;
  const addDoc = async (prefix: string, n: number): Promise<DocAddress> => {
    const file = join(dataDir, `${prefix}-${n}.md`);
    writeFileSync(file, `# Saltmarsh ${n}\n\nThe tide turns at noon.\n`);
    const { docId } = await call<{ docId: string }>('POST', `/workspaces/${ws}/docs`, {
      docId: `${prefix}-${n}`,
      type: 'markdown',
      sourceUrl: file,
    });
    return { ws, docId };
  };
  const comment = (d: DocAddress, round: number) =>
    call('POST', `${at(d)}/threads`, {
      author: ALICE,
      text: `Round ${round}`,
      anchor: { kind: 'subject' },
    });

  const left = async (page: Page, d: DocAddress): Promise<void> => {
    page.close();
    await waitFor(() => h.docStore.peek(d.docId)?.conns.size === 0, {
      describe: 'the page to leave',
    });
  };

  const kinds: DocKind[] = [
    {
      name: 'a task body whose comments are read',
      make: async (n) => ({ ws, docId: taskBodyDocId(await addTask(ws, n)) }),
      use: async (d) => {
        await call('GET', `${at(d)}/threads`);
      },
    },
    {
      name: 'a goal body whose comments are read',
      make: async (n) => {
        const { goal } = await call<{ goal: { id: string } }>(
          'POST',
          `/workspaces/${ws}/goals/add`,
          { title: `${n}. Harborlight charts`, author: ALICE },
        );
        return { ws, docId: taskBodyDocId(goal.id) };
      },
      use: async (d) => {
        await call('GET', `${at(d)}/threads`);
      },
    },
    {
      name: 'a board a task event reaches after it was evicted',
      make: async (n) => {
        const board = await seedBoard(base, { name: `Harborlight ${n}` });
        await addTask(board, n);
        return { ws: board, docId: workspaceDocId(board) };
      },
      use: async (d, round) => {
        await addTask(d.ws, round);
      },
    },
    {
      name: 'a board a page opened and left',
      make: async (n) => {
        const board = await seedBoard(base, { name: `Saltmarsh ${n}` });
        return { ws: board, docId: workspaceDocId(board) };
      },
      use: async (d) => {
        const page = openPage(`${base.replace('http', 'ws')}/workspaces/${d.ws}/y`, base);
        await page.ready;
        await left(page, d);
      },
    },
    {
      name: 'a markdown doc bound to a file',
      make: (n) => addDoc('bound', n),
      use: async (d) => {
        await call('GET', `${at(d)}/content`);
      },
    },
    {
      name: 'a doc an agent edited and commented on',
      make: (n) => addDoc('edited', n),
      use: async (d, round) => {
        await call('POST', `${at(d)}/find_and_replace`, {
          find: round % 2 === 0 ? 'noon' : 'dusk',
          replace: round % 2 === 0 ? 'dusk' : 'noon',
          author: ALICE,
        });
        await comment(d, round);
      },
    },
    {
      name: 'a doc a page opened, edited and left',
      make: (n) => addDoc('paged', n),
      use: async (d, round) => {
        const page = openPage(`${base.replace('http', 'ws')}${at(d)}/y`, base, { cookie });
        await page.ready;
        appendParagraph(page.ydoc, `Round ${round}`);
        const words = `Round ${round}`;
        await waitFor(
          () => proseText(h.docStore.peek(d.docId)?.ydoc ?? new Y.Doc()).includes(words),
          { describe: 'the edit to land' },
        );
        await left(page, d);
      },
    },
  ];

  /** Not async, so no suspended frame holds the doc. */
  const refTo = (docId: string): WeakRef<Y.Doc> => {
    const doc = h.docStore.peek(docId);
    if (!doc) throw new Error(`${docId} is not in memory after its use`);
    return new WeakRef(doc.ydoc);
  };

  return {
    kinds,
    cycle: async (kind, docs, round) => {
      const refs: WeakRef<Y.Doc>[] = [];
      for (const d of docs) {
        h.docStore.evictDoc(d.docId);
        await kind.use(d, round);
        refs.push(refTo(d.docId));
        h.docStore.evictDoc(d.docId);
      }
      return refs;
    },
  };
}

/** How many of these docs are still in memory after a full collection. */
export function heldAfterGc(refs: readonly WeakRef<Y.Doc>[]): number {
  Bun.gc(true);
  return refs.filter((r) => r.deref() !== undefined).length;
}

/**
 * Collect until at most `allowed` of the docs are left, or the wait runs out,
 * and answer how many are left. A doc just used is held a little longer by a
 * debounce it started, so one collection straight after the last eviction
 * would report docs that nothing keeps.
 */
export async function heldAtRest(
  refs: readonly WeakRef<Y.Doc>[],
  allowed: number,
): Promise<number> {
  let held = refs.length;
  await waitFor(
    () => {
      held = heldAfterGc(refs);
      return held <= allowed;
    },
    { timeout: 10_000, interval: 50 },
  ).catch(() => {});
  return held;
}
