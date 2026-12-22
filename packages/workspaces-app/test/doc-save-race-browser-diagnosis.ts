/**
 * Where a try's words were when the doc's file did not hold them once
 * (`doc-save-race-browser-driver.ts`). A count of 0 alone cannot tell words
 * that were lost from words the server held and had not written yet, so a
 * failed try reports the page, the browser's own copy, the server's doc, the
 * `.ydoc` on disk and the file, with the socket and server log of that try.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import type { Cdp } from '../../../scripts/headless-chrome.ts';
import type { ServerHandle } from '../../server/src/server.ts';
import { boundFiles } from '../../server/src/slow-fs.ts';
import type { WhereWordsWere } from './doc-save-race-browser-reading.ts';

const has = (bytes: Uint8Array, words: string): boolean =>
  Buffer.from(bytes).includes(Buffer.from(words));

/** Both of the page's IndexedDB stores for one doc, as base64, or null for a
 *  database that is not there. The list is read first: opening one that does
 *  not exist would create it. */
const browserCopy = (docId: string): string => `(async () => {
  const id = ${JSON.stringify(docId)};
  const names = (await indexedDB.databases()).map((d) => d.name);
  const b64 = (u) => { let s = ''; for (const c of u) s += String.fromCharCode(c); return btoa(s); };
  const all = (name, store, range) => !names.includes(name) ? null : new Promise((r) => {
    const o = indexedDB.open(name);
    o.onerror = () => r(null);
    o.onsuccess = () => {
      if (!o.result.objectStoreNames.contains(store)) return r(null);
      const g = o.result.transaction(store).objectStore(store).getAll(range);
      g.onsuccess = () => r(g.result);
      g.onerror = () => r(null);
    };
  });
  const full = await all('cw-doc-cache', 'docs', id);
  const edits = await all('cw-doc-cache-updates', 'updates', IDBKeyRange.bound([id], [id, []]));
  return {
    full: full && full.map((d) => b64(d.state)),
    edits: edits && edits.map((e) => b64(e.update)),
  };
})()`;

export interface SaveWatch {
  /** Forget the lines kept so far: a new try starts. */
  reset(): void;
  look(words: string): Promise<WhereWordsWere>;
}

/** Keep each try's socket events and server log, and look for its words. */
export function watchSaves(o: {
  cdp: Cdp;
  server: () => ServerHandle | undefined;
  docId: string;
  dataDir: string;
  file: string;
}): SaveWatch {
  let lines: string[] = [];
  let from = Date.now();
  const note = (line: string): void => {
    if (lines.length < 200) lines.push(`+${Date.now() - from}ms ${line}`);
  };
  const socket = (event: string, say: (p: Record<string, unknown>) => string): void =>
    o.cdp.on(`Network.webSocket${event}`, (p) =>
      note(`socket ${p.requestId} ${say(p as Record<string, unknown>)}`),
    );
  const size = (p: Record<string, unknown>): number =>
    (p.response as { payloadData?: string } | undefined)?.payloadData?.length ?? 0;
  socket('Created', (p) => `created ${new URL(String(p.url)).pathname}`);
  socket('FrameSent', (p) => `sent ${size(p)}`);
  socket('FrameReceived', (p) => `received ${size(p)}`);
  socket('FrameError', (p) => `error ${p.errorMessage}`);
  socket('Closed', () => 'closed');
  // The server runs in this process, so its log is this console's.
  for (const level of ['log', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => {
      const line = args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ');
      note(line);
      process.stderr.write(`${line}\n`);
    };
  }
  return {
    reset() {
      lines = [];
      from = Date.now();
    },
    async look(words) {
      const copy = (await o.cdp.evaluate(browserCopy(o.docId))) as {
        full: string[] | null;
        edits: string[] | null;
      };
      const held = (list: string[] | null): boolean =>
        (list ?? []).some((b) => has(Buffer.from(b, 'base64'), words));
      const page = await o.cdp.evaluate(
        `document.querySelector('#editor .ProseMirror')?.textContent ?? ''`,
      );
      const store = o.server()?.docStore;
      // Peeked, never opened: opening could bind the file and end the miss.
      const live = store?.peek(o.docId);
      const ydoc = join(o.dataDir, `${o.docId}.ydoc`);
      const backups = join(o.dataDir, 'clobber-backups');
      return {
        onPage: String(page).includes(words),
        inBrowserCopy: held(copy.full),
        inBrowserEdits: held(copy.edits),
        inServerDoc: live ? has(Y.encodeStateAsUpdate(live.ydoc), words) : false,
        inYdoc: existsSync(ydoc) && has(readFileSync(ydoc), words),
        inBackups: existsSync(backups)
          ? readdirSync(backups).filter((f) =>
              readFileSync(join(backups, f), 'utf8').includes(words),
            )
          : [],
        inFile: readFileSync(o.file, 'utf8').includes(words),
        fileBound: store?.boundPathOf(o.docId) === o.file,
        writePending: store?.bindings.hasPendingWrite(o.docId) ?? false,
        filePaused: boundFiles.quarantined(o.file) || boundFiles.busy(),
        syncError: store?.getSyncError(o.docId)?.message ?? null,
        log: [...lines],
      };
    },
  };
}
