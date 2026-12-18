/**
 * A mock whose HTML arrives in the request, not as a path.
 *
 * A lead on another machine has no file this server can read, so
 * `POST /workspaces/<board>/docs` takes the page itself in `html`. It is kept
 * in the data directory under the id the server mints, in the files every
 * mock already has (`mockup-capture.ts`, `mockup-versions.ts`), and served by
 * the same route through the same sandbox. Sending the name again replaces
 * the page in place: the round before it stays readable at `?v=<n>`, up to
 * `MAX_MOCKUP_VERSIONS` of them.
 *
 * `DocMeta.mockBoard` marks such a mock and names the board it was sent to.
 * Only a send on that board replaces it, so a name that belongs to another
 * board's doc, or to a doc bound to a file, is refused. A mock with no file
 * that this board alone holds may be sent too: one that arrived with a board
 * moved from another server has lost both its file and its mark.
 */
import { RESERVED_DOC_PREFIXES, isReservedDocId } from '../doc-ids.ts';
import { isOutsider } from '../middleware/lead-scope.ts';
import { type BoardApp, mockupLinkWarning, rootRelativePageLinks } from '../mockup-page-links.ts';
import type { DocCreateAnswer, DocCreateBody } from './doc-lifecycle-contract.ts';
import { DOC_TITLE_MAX } from './doc-title.ts';
import type { DocRouteRequest, DocRoutesContext } from './docs-routes-context.ts';
import { readBounded } from './home-feed.ts';
import { type Sent, answerAs } from './route-contract.ts';

/** The largest mock a request may carry. The relay reads no larger a file
 *  (`packages/mcp/src/relay/mock-inline.ts`). */
export const MOCK_HTML_MAX_BYTES = 4 * 1024 * 1024;
/** JSON doubles a quote or a newline; the rest of the body is small. */
const CREATE_BODY_MAX_BYTES = 2 * MOCK_HTML_MAX_BYTES + 64 * 1024;

const TOO_LARGE = {
  error: 'mockup_too_large',
  message: `A mock's HTML may be at most ${MOCK_HTML_MAX_BYTES / (1024 * 1024)} MB. Shrink or drop the images embedded in it.`,
};

/** What a lead that named a path for a mock is told. */
export const LEAD_MOCK_PATH_MESSAGE =
  'A lead’s mock is sent as HTML; this server reads no file for it. Pass `html`, or update the claude-workspaces plugin to 0.1.417 or later, which reads sourceHtmlPath on the lead’s own machine and sends its contents.';

/** The create body, read up to the cap. Null when it is not JSON. */
export async function readDocCreateBody(
  req: Request,
): Promise<Record<string, unknown> | null | 'too-large'> {
  try {
    const text = await readBounded(req, CREATE_BODY_MAX_BYTES);
    return text === null ? 'too-large' : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    return null;
  }
}

export const tooLarge = (j: DocRoutesContext['j']): Response => j(413, TOO_LARGE);

/** `POST …/docs` with `html`: put the mock on the board, or replace it. */
export async function handleMockupUpload(
  ctx: DocRoutesContext,
  rq: DocRouteRequest,
  body: Sent<DocCreateBody>,
  boardApp: () => BoardApp | undefined,
): Promise<Response> {
  const { docStore, j } = ctx;
  const boardId = rq.scope?.workspaceId;
  if (boardId === undefined || isOutsider(rq.visitor, rq.leadBoard, boardId))
    return j(403, { error: 'not available to share visitors' });
  const { html } = body;
  const name = body.docId as string;
  if (body.type !== 'mockup')
    return j(400, { error: 'bad_html', message: '`html` is for a doc of type "mockup".' });
  if (body.sourceUrl !== undefined)
    return j(400, { error: 'bad_html', message: 'Send `html` or a path, not both.' });
  if (typeof html !== 'string' || html.trim() === '')
    return j(400, { error: 'bad_html', message: '`html` must be the page’s HTML text.' });
  if (Buffer.byteLength(html) > MOCK_HTML_MAX_BYTES) return tooLarge(j);
  if (isReservedDocId(name))
    return j(400, {
      error: 'reserved-namespace',
      hint: `"${name}" is in a namespace the server owns (${RESERVED_DOC_PREFIXES.join(', ')}). Pick a docId that isn't.`,
    });
  const title = typeof body.title === 'string' ? body.title : undefined;
  if (title !== undefined && title.length > DOC_TITLE_MAX)
    return j(400, { error: `title must be ${DOC_TITLE_MAX} characters or fewer` });
  // Asked of the index, not `get`: loading a doc opens the file it is bound
  // to, and this name may be any doc's on the server.
  if (docStore.docExists(name)) {
    const held = docStore.peekMeta(name);
    const boards = held ? ctx.workspacesOfDoc(held.docId) : [];
    const ours =
      held?.type === 'mockup' &&
      held.sourceUrl === undefined &&
      boards.includes(boardId) &&
      (held.mockBoard === boardId || boards.length === 1);
    if (!ours)
      return j(409, {
        error: 'doc_exists',
        hint: `"${name}" is already in use by a doc this call cannot replace. Pick a name that is not in use.`,
      });
  }
  const created = docStore.createForCaller(name, { type: 'mockup', title });
  if (!created.ok) return j(400, { error: created.error });
  const { doc } = created;
  const stored = docStore.storeMockup(doc.docId, boardId, html);
  const boardWorkspaceId = ctx.fileUnderBoardWorkspace(doc.docId, boardId);
  if (!stored)
    return j(500, {
      error: 'mockup_capture_failed',
      docId: doc.docId,
      message: 'The server could not store the mock. Its log says why; send it again after.',
    });
  const pageLinks = rootRelativePageLinks(html);
  const warning = mockupLinkWarning(pageLinks, pageLinks.length ? boardApp() : undefined);
  const decorated = ctx.withReviewUrl(doc.meta);
  return j(
    200,
    answerAs<DocCreateAnswer>({
      warning: warning?.message,
      linkWarning: warning,
      docId: doc.docId,
      url: decorated.reviewUrl || undefined,
      meta: rq.metaFor(decorated),
      hubWorkspaceId: boardWorkspaceId,
    }),
  );
}
