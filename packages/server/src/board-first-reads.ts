/**
 * What the board's page asks for before its script has arrived.
 *
 * The board shows its tasks once it has three answers: who is reading, the
 * board's record, and the board doc. Its bundle used to be the first thing
 * that asked, so on a slow link they waited behind the page, the bundle and
 * the bundle's chunks, one after another. The shell now carries a few hundred
 * bytes that ask for all three as the page is parsed, and the bundle picks
 * the answers up (`workspaces-app/src/board/board-early-reads.ts`).
 *
 * **They are the same requests, judged the same way.** Each is a same-origin
 * GET carrying this reader's cookie to an address the bundle already uses, so
 * sign-in, the share scope and the board's roles decide it exactly as before,
 * and nothing about the board is written into the page itself.
 *
 * **The board doc over HTTP.** `GET /workspaces/<ws>/y?snapshot=1` answers the
 * bytes the board's socket sends a new page as its first sync
 * (`routes/upgrade-stream.ts`, after that socket's own checks). The page
 * seeds its doc with them, so the socket that opens later is sent only what
 * changed since. A socket cannot be opened this early by the shell instead:
 * its handshake and sync are two trips after the connection's own.
 *
 * A doc's page does the same for its own doc
 * (`GET /workspaces/<ws>/docs/<docId>/y?snapshot=1`), from a script in its
 * own HTML (`workspaces-app/index.html`), and is answered from here too.
 */
import * as Y from 'yjs';

/** The global the shell's script leaves the answers on, read by the bundle. */
export const EARLY_READS_GLOBAL = '__cwEarly';

/** The query that asks the board room's address for the doc's bytes. */
export const SNAPSHOT_PARAM = 'snapshot';

/**
 * The type the bytes go out under. Its own name, because `compress.ts` gzips
 * by type and the general binary type also covers bytes that do not shrink.
 */
export const SNAPSHOT_TYPE = 'application/x-yjs-update';

/**
 * The inline script for the shell's head. It belongs ahead of the stylesheet
 * links: a script after one waits for it to load.
 *
 * Every promise settles to a value or null and never rejects, so a read that
 * failed is one the bundle makes again. The snapshot is read piece by piece,
 * and `got` counts its bytes, so the bundle can tell one still arriving from
 * one that has stalled; `stop` drops it.
 */
export function boardFirstReads(workspaceId: string): string {
  // Percent-encoding leaves no quote or `<` in the path, and JSON quotes it.
  const board = JSON.stringify(`/workspaces/${encodeURIComponent(workspaceId)}`);
  return (
    `<script>(function(w){if(!w.fetch||!w.AbortController)return;var b=${board},c=new AbortController(),` +
    `e=w.${EARLY_READS_GLOBAL}={got:0,stop:function(){c.abort()}};` +
    'function g(u,f,s){return fetch(u,{signal:s}).then(function(r){return r.ok?f(r):null})' +
    '.catch(function(){return null})}' +
    'function j(r){return r.json()}' +
    'function d(r){if(!r.body||!r.body.getReader)return r.arrayBuffer();var p=[],q=r.body.getReader();' +
    'function n(x){if(x.done)return new Response(new Blob(p)).arrayBuffer();' +
    'p.push(x.value);e.got+=x.value.length;return q.read().then(n)}return q.read().then(n)}' +
    'e.session=g("/api/auth/session",j);e.record=g(b+"?format=json",j);' +
    `e.doc=g(b+"/y?${SNAPSHOT_PARAM}=1",d,c.signal)` +
    '})(window)</script>'
  );
}

const SNAPSHOT_HEADERS = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
};

/** Whether this request asks for a Yjs doc's bytes and not for its socket. */
export function isSnapshotRead(req: Request, url: URL): boolean {
  return (
    req.method === 'GET' &&
    !req.headers.has('upgrade') &&
    url.searchParams.get(SNAPSHOT_PARAM) === '1'
  );
}

/**
 * A Yjs doc's whole state for one reader's page. Stored by nobody: a later
 * reader of a shared cache may not be on this board.
 */
export function snapshotResponse(ydoc: Y.Doc): Response {
  return new Response(new Uint8Array(Y.encodeStateAsUpdate(ydoc)), {
    headers: { 'content-type': SNAPSHOT_TYPE, ...SNAPSHOT_HEADERS },
  });
}

/** The answer for a doc whose page does not start from its bytes. */
export function noSnapshot(): Response {
  return new Response(null, { status: 204, headers: SNAPSHOT_HEADERS });
}
