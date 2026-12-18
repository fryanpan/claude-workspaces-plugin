/**
 * Every human-facing URL this server mints: the base, a thread's link, and a
 * doc's `reviewUrl`. One builder, so an operator override cannot reach some
 * links and miss others.
 *
 * Lifted verbatim out of `createServer`, which builds it before the doc store
 * because the store decorates every doc's metadata with `withReviewUrl`. So
 * the stores and the bound port arrive as functions, read only when a URL is
 * asked for.
 */
import { type DocType, contentKind } from '@claude-workspaces/core';
import type { DocStore } from './doc-store.ts';
import { taskDeepLink } from './home-brief.ts';
import { hasMockPage } from './mockup-capture.ts';
import { publicBaseUrl } from './public-host.ts';
import type { ServerOptions } from './server-options.ts';
import type { TaskStore } from './tasks.ts';

export interface ServerUrlsContext {
  opts: Pick<ServerOptions, 'publicBaseUrl'>;
  /** The port `Bun.serve` bound, known only once it has returned. */
  boundPort: () => number;
  taskStore: () => TaskStore;
  docStore: () => DocStore;
  resolveWorkspaceForDoc: (docId: string) => string | null;
}

export function createServerUrls(ctx: ServerUrlsContext) {
  const { opts, boundPort, taskStore, docStore, resolveWorkspaceForDoc } = ctx;
  /**
   * The base every human-facing URL this server emits is built on.
   *
   * One function, so the operator override cannot reach some links and miss
   * others. That is not hypothetical tidiness: the links are the deliverable
   * of a TLS deploy — a `reviewUrl` still pointing at `http://<host>:<port>`
   * sends the reader back to the origin the deploy existed to leave, where
   * the browser refuses the microphone. Missing one call site would look
   * entirely fine until someone pressed the mic on that particular link.
   *
   * A function rather than a captured constant because `server.port` is only
   * known after `Bun.serve` resolves port 0.
   */
  function externalBaseUrl(): string {
    return opts.publicBaseUrl ?? publicBaseUrl(boundPort());
  }

  /**
   * The link an agent hands over after posting a report — the URL that opens
   * where the thread now lives.
   *
   * Measured cost of not having it: 52,340 words — 40% of every word in the
   * user's chat window over 38 hours — were agent-to-agent reports relayed
   * through his terminal rather than posted on the task they belonged to.
   * The rule to post on the task already ships. What did not exist was a
   * cheap way to then TELL a peer where it went: the write succeeded and
   * returned no link, so handing over a pointer meant assembling one from
   * parts against a base URL the agent may not know — while answering in
   * chat cost nothing. This is the same fix `reviewGapAdvice` makes for a
   * thin review item: what the author needs next travels back on the success
   * response, rather than being something they are expected to know.
   *
   * Absolute, unlike `taskDeepLink`'s own relative output, and that
   * difference is the point: the brief renders on the page it points at, but
   * this URL is being pasted somewhere else entirely. It goes through
   * `externalBaseUrl()` for the reason that function exists — one base, so
   * an operator override cannot reach some links and miss others.
   *
   * Covers BOTH surfaces a thread can live on, and the second one is not a
   * nicety: the thread that asked you for something is very often a comment
   * on a markdown attachment, not a task. A version of this that answered
   * only for `task:` docs would hand back nothing on the commonest reply
   * path — reintroducing, one surface over, exactly the friction the whole
   * change exists to remove.
   *
   * OWNER ONLY, and deliberately more conservative than today's sharing
   * needs. Per-doc shares were removed (`POST /api/share/link` answers 410
   * `per_doc_sharing_removed`), so every visitor that can reach this code is
   * workspace-scoped and already holds the id this would tell them — the
   * guard closes no leak that is currently open. It stays because the value
   * is a URL capability and the cost of keeping it owner-only is nil, so the
   * default should already be right on the day doc-scoped visitors come
   * back. Returns undefined for an unknown doc, so callers can spread it.
   */
  function threadUrl(docId: string, isVisitor: boolean): string | undefined {
    if (isVisitor) return undefined;
    if (docId.startsWith('task:')) {
      const workspaceId = taskStore().workspaceOfDoc(docId);
      if (!workspaceId) return undefined;
      const taskId = docId.slice('task:'.length);
      return `${externalBaseUrl()}${taskDeepLink(workspaceId, taskId)}`;
    }
    // Reuse `withReviewUrl` rather than rebuild the doc path here: it already
    // branches on doc type (a mockup answers under `mockups/`, not `docs/`)
    // and it resolves the board the doc is on, which the address now needs.
    // One builder, the same reason `externalBaseUrl` is one function.
    const meta = docStore().peekMeta(docId);
    return meta ? withReviewUrl(meta).reviewUrl : undefined;
  }

  // Decorate doc metadata with a `reviewUrl` that's actually reachable from
  // other devices on the tailnet / LAN. Markdown docs render at
  // /workspaces/<ws>/docs/<docId>; mockup docs bound to a file on disk render
  // at /workspaces/<ws>/mockups/<docId> — same one-call-one-URL contract as
  // markdown. Both need the BOARD, which is why this resolves one: a doc id
  // on its own stopped being an address in the canonical-routes cutover, so a
  // doc no board holds gets no URL, exactly like a mockup without a sourceUrl
  // (e.g. dev-server surfaces hosted elsewhere) — there's nothing to serve.
  function withReviewUrl<
    T extends { docId: string; type: DocType; sourceUrl?: string; mockBoard?: string },
  >(
    meta: T,
    /**
     * The doc's board, when the caller already knows it. A LISTING knows it:
     * it resolves every row's board from one shared index (see
     * `homeForDocIndexed`) instead of paying `resolveWorkspaceForDoc`'s
     * per-row scan. `undefined` means "not supplied" and keeps the original
     * behaviour; `null` is a real answer meaning no board holds this doc, so
     * the two cannot be collapsed.
     */
    precomputedHome?: string | null,
  ): T & { reviewUrl?: string } {
    const base = externalBaseUrl();
    // The ONE place a resource URL is minted, which is why the whole fleet's
    // addresses move with this function. A doc is addressed under the board
    // holding it, and there is no other address: `/review/<id>` and
    // `/mockup/<id>` are gone, so a doc no board holds gets NO `reviewUrl`
    // rather than a link that 404s. That silence is the useful answer — it
    // says "file this on a board before you hand it to anyone", which is the
    // thing the caller has to do, where a legacy URL let them skip it and
    // find out later in front of the reviewer.
    const home =
      precomputedHome !== undefined ? precomputedHome : resolveWorkspaceForDoc(meta.docId);
    if (!home) return meta;
    const ws = `${base}/workspaces/${encodeURIComponent(home)}`;
    const id = encodeURIComponent(meta.docId);
    // A whiteboard has content but not the doc editor: it has its own page.
    if (meta.type === 'whiteboard') return { ...meta, reviewUrl: `${ws}/whiteboards/${id}` };
    if (contentKind(meta.type) !== 'none') {
      // Every doc kind with server-held content (markdown/code/diff) shares
      // the SPA route; the app branches the editor on the doc's type at boot.
      return { ...meta, reviewUrl: `${ws}/docs/${id}` };
    }
    if (hasMockPage(meta)) {
      return { ...meta, reviewUrl: `${ws}/mockups/${id}` };
    }
    if (meta.type === 'app' && meta.sourceUrl) {
      return { ...meta, reviewUrl: `${ws}/apps/${id}/` };
    }
    return meta;
  }

  return { externalBaseUrl, threadUrl, withReviewUrl };
}
