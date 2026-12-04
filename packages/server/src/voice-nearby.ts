/**
 * What the speaker could see when they spoke, for the agent the request goes
 * to: the doc's title, about 400 characters of its text around where they
 * were, and the open thread they had in front of them with its last comment.
 * On a mock or an app, which holds no text the server can read, the element
 * on screen and the page's address instead.
 *
 * With this an agent can give a first answer without a tool call. It is short
 * and bounded on purpose: every `voice.request` carries it, and it rides the
 * agent's context for the rest of the session.
 *
 * Built from a VALIDATED context only (`VoiceRouter.nearbyFor`): the doc is on
 * the speaker's board, or there is no doc. The thread is read through the
 * doc store's agent-facing reader, which reads the doc's posted threads only.
 * A commenter's comment an editor has not released lives in another root
 * (`core/held-threads.ts`) and is out of its reach, so held words never get
 * here; a comment marked `held` is dropped as well, in case a caller hands
 * over a page's merged list.
 */
import type { Thread } from '@claude-workspaces/core';

/** Characters of the doc's text sent around the speaker's position. */
export const NEARBY_TEXT_MAX = 400;
/** Characters of the thread's last comment. */
export const NEARBY_COMMENT_MAX = 300;
/** Characters of the text a thread is anchored on. */
export const NEARBY_QUOTE_MAX = 120;
const TITLE_MAX = 200;
const NAME_MAX = 80;

export interface VoiceNearby {
  title?: string;
  /** About `NEARBY_TEXT_MAX` characters of the doc's text near the speaker. */
  text?: string;
  /** On a mock or app: the element (its section heading) on screen. */
  element?: string;
  /** On a mock or app: the page's address on this board. */
  url?: string;
  /** The open thread under the speaker's cursor. */
  thread?: {
    id: string;
    /** The words it is anchored on, when it has some. */
    quote?: string;
    comments: number;
    last?: { author: string; text: string };
  };
}

/** The doc store as this needs it. */
export interface VoiceNearbyReader {
  meta(docId: string): { type?: string; title?: string; relPath?: string } | undefined;
  /** The doc's text as markdown, or null. */
  body(docId: string): string | null;
  /** A posted thread, never a held one. */
  thread(docId: string, threadId: string): Thread | null;
}

/** Doc kinds whose text is a page the server serves, not text it holds. */
const PAGE_KINDS = new Set(['mockup', 'app']);

function cut(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function quoteOf(t: Thread): string | undefined {
  const a = t.anchor as { snippet?: { text?: unknown } };
  const q = a.snippet?.text;
  return typeof q === 'string' && q.trim() ? cut(q, NEARBY_QUOTE_MAX) : undefined;
}

/** The text around the thread's words, else from the heading on screen,
 *  else from the top. */
export function textNear(body: string, at: { quote?: string; heading?: string }): string {
  const flat = plainInline(body).replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const quote = at.quote?.replace(/…$/, '').trim();
  let from = 0;
  const q = quote ? flat.indexOf(quote) : -1;
  if (q >= 0) {
    from = Math.max(0, q - Math.floor((NEARBY_TEXT_MAX - (quote?.length ?? 0)) / 2));
  } else if (at.heading) {
    // The heading line first; its bare words, which prose may also use,
    // only when no heading carries them.
    const words = at.heading.trim();
    const line = flat.search(new RegExp(`#+ ${words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const h = line >= 0 ? flat.indexOf(words, line) : flat.indexOf(words);
    // Back over the heading's own `## ` so the slice starts at the heading.
    if (h >= 0) for (from = h; from > 0 && /[# ]/.test(flat[from - 1] ?? ''); ) from--;
  }
  const slice = flat.slice(from, from + NEARBY_TEXT_MAX).trim();
  return `${from > 0 ? '…' : ''}${slice}${from + NEARBY_TEXT_MAX < flat.length ? '…' : ''}`;
}

/**
 * Markdown's inline marks taken off, so an anchor's plain words are found in
 * the text and the agent reads words rather than syntax: a link or image is
 * its label, and code, bold, italic and strike marks go. A heading's `#`
 * stays, since it says where a section starts. `snake_case` keeps its `_`.
 */
export function plainInline(md: string): string {
  return md
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`+|\*+|~~/g, '')
    .replace(/(?<!\w)_+(?=\S)|(?<=\S)_+(?!\w)/g, '');
}

/** The parts of a voice context this reads (`VoiceContext`, voice-prompt.ts). */
export interface NearbyAt {
  docId?: string;
  threadId?: string;
  visibleHeading?: string;
  link?: string;
}

export function voiceNearby(
  reader: VoiceNearbyReader,
  context: NearbyAt | undefined,
): VoiceNearby | undefined {
  const docId = context?.docId;
  if (!docId) return undefined;
  const meta = reader.meta(docId);
  if (!meta) return undefined;
  const out: VoiceNearby = {};
  // Title, else the file's basename — never the path, which names the host.
  const title = meta.title || meta.relPath?.split('/').pop();
  if (title) out.title = cut(title, TITLE_MAX);

  const t = context.threadId ? reader.thread(docId, context.threadId) : null;
  if (t && t.status === 'open') {
    const posted = t.comments.filter((c) => c.held !== true);
    const last = posted.at(-1);
    const quote = quoteOf(t);
    out.thread = {
      id: t.id,
      ...(quote ? { quote } : {}),
      comments: posted.length,
      ...(last
        ? {
            last: {
              author: cut(last.author?.name ?? '', NAME_MAX),
              text: cut(last.text ?? '', NEARBY_COMMENT_MAX),
            },
          }
        : {}),
    };
  }

  if (meta.type && PAGE_KINDS.has(meta.type)) {
    if (context.visibleHeading) out.element = cut(context.visibleHeading, TITLE_MAX);
    if (context.link) out.url = context.link;
  } else {
    const body = reader.body(docId);
    const text = body
      ? textNear(body, {
          ...(out.thread?.quote ? { quote: out.thread.quote } : {}),
          ...(context.visibleHeading ? { heading: context.visibleHeading } : {}),
        })
      : '';
    if (text) out.text = text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
