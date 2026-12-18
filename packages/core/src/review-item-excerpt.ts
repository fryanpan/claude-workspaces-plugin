/**
 * The part of a mock a UX ask is about, carried on the review item so the
 * reader judges the change on the card without opening the mock (Bryan,
 * 30 Oct: "have the agent filing the review item extract the chunk of mockup
 * code that's relevant and attach it to the review item").
 *
 * The HTML is written by an agent, so it is never put into the page's own
 * DOM. Every card renders it through `excerptSrcdoc` in an iframe whose
 * `sandbox` attribute is EMPTY: no scripts, no same origin, no forms, no
 * popups, no top navigation. The CSP at the head of the document blocks
 * every fetch, so nothing in the excerpt can load a resource or report that
 * somebody looked at it. Styles must be inline, and images must be data: URLs.
 *
 * Pure and dependency-free: the gate (`checkReviewPayload`), the reader
 * (`readReviewPayload`) and both card renderers share these rules, so the card
 * cannot render something the API refused.
 */

import type { ReviewExcerpt, ReviewItemRevision } from './review-item-types.ts';

export type { ReviewExcerpt } from './review-item-types.ts';

export const EXCERPT_LIMITS = {
  /** What a write may carry. A card-sized part of a mock with inline styles
   *  measures a few thousand characters; this is room for a large one, and it
   *  refuses a whole page pasted in. */
  htmlMaxChars: 16_000,
  /** The frame's height in CSS px. The frame cannot measure its own content
   *  (it has no same origin), so the filer says how tall the part is. */
  heightMin: 60,
  heightMax: 600,
  heightDefault: 240,
} as const;

/** How many earlier excerpts one item's history may hold. Old excerpts are
 *  never deleted (soft delete, project-wide), so a revision that would add one
 *  past this is refused: the next round is a new item. A constant of its own,
 *  not a row above, so the widget bundle (which reads `EXCERPT_LIMITS`) does
 *  not carry it. */
export const EXCERPT_REVISIONS_MAX = 8;

/** Every fetch blocked; inline styles and data: images and fonts only. */
export const EXCERPT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The refusal for a written excerpt, or undefined when it may be stored. */
export function excerptError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    return 'review.excerpt must be an object: { html, height? }.';
  }
  const { html, height } = value;
  if (typeof html !== 'string' || html.trim() === '') {
    return 'review.excerpt.html must be a non-empty string: the HTML of the part of the mock this ask is about.';
  }
  if (html.length > EXCERPT_LIMITS.htmlMaxChars) {
    return `review.excerpt.html is ${html.length} characters; at most ${EXCERPT_LIMITS.htmlMaxChars} fit a card. Attach only the part the ask is about, and link the whole mock in review.detail.`;
  }
  if (
    height !== undefined &&
    (typeof height !== 'number' ||
      !Number.isInteger(height) ||
      height < EXCERPT_LIMITS.heightMin ||
      height > EXCERPT_LIMITS.heightMax)
  ) {
    return `review.excerpt.height must be a whole number of pixels from ${EXCERPT_LIMITS.heightMin} to ${EXCERPT_LIMITS.heightMax}.`;
  }
  return undefined;
}

/** Read a stored excerpt back. Drops what would not render, and html past the
 *  write cap: no looser limit ever existed, so such a value went around the
 *  gate and is not shipped to every page. Never throws. */
export function readReviewExcerpt(value: unknown): ReviewExcerpt | undefined {
  if (!isRecord(value)) return undefined;
  const { html, height } = value;
  if (typeof html !== 'string' || !html.trim() || html.length > EXCERPT_LIMITS.htmlMaxChars)
    return undefined;
  const out: ReviewExcerpt = { html };
  if (typeof height === 'number' && Number.isFinite(height)) {
    out.height = Math.round(
      Math.min(EXCERPT_LIMITS.heightMax, Math.max(EXCERPT_LIMITS.heightMin, height)),
    );
  }
  return out;
}

/** Do two items show the same excerpt? A revision that changes only the
 *  excerpt is still a revision. */
export function sameExcerpt(a?: ReviewExcerpt, b?: ReviewExcerpt): boolean {
  return (a?.html ?? '') === (b?.html ?? '') && a?.height === b?.height;
}

/** The refusal for a revision that would file one excerpt too many into the
 *  item's history, or undefined. Only a replaced or cleared excerpt is filed. */
export function excerptHistoryFull(
  before: { excerpt?: ReviewExcerpt },
  after: { excerpt?: ReviewExcerpt },
  history: readonly ReviewItemRevision[] | undefined,
): string | undefined {
  if (before.excerpt === undefined || sameExcerpt(before.excerpt, after.excerpt)) return undefined;
  const kept = (history ?? []).filter((r) => r.excerpt !== undefined).length;
  if (kept < EXCERPT_REVISIONS_MAX) return undefined;
  return `this item already keeps ${EXCERPT_REVISIONS_MAX} earlier excerpts — raise a new item for the next round of the mock`;
}

/** The excerpt a revision files into the history: the one it replaced or
 *  cleared, and nothing when the excerpt did not change. */
export function filedExcerpt(
  before: { excerpt?: ReviewExcerpt },
  after: { excerpt?: ReviewExcerpt },
): { excerpt?: ReviewExcerpt } {
  if (before.excerpt === undefined || sameExcerpt(before.excerpt, after.excerpt)) return {};
  return { excerpt: before.excerpt };
}

/** The frame's height in px, after the default. */
export function excerptHeight(excerpt: ReviewExcerpt): number {
  return excerpt.height ?? EXCERPT_LIMITS.heightDefault;
}

/** Tags renamed to inert `x-` elements before the excerpt is framed. The CSP
 *  covers fetches but not navigation or DNS: `<meta refresh>` navigates
 *  without a tap, `<a>`/`<area>` navigate on one, `<link>` can prefetch DNS
 *  or preconnect, `<form>` submits, `<base>` re-points relative URLs, and
 *  `<iframe>`, `<frame>`, `<object>` and `<embed>` open a document inside
 *  this one. */
const INERT_TAGS = /<(\/?)(meta|base|a|area|link|form|iframe|frame|object|embed)(?=[\s/>]|$)/gi;

/**
 * The document the frame loads. The CSP comes first, so no tag in the
 * excerpt runs before it, and every tag in `INERT_TAGS` is renamed so it
 * renders as a plain element that does nothing.
 */
export function excerptSrcdoc(html: string): string {
  const inert = html.replace(INERT_TAGS, '<$1x-$2');
  return (
    '<!doctype html><html><head>' +
    `<meta http-equiv="Content-Security-Policy" content="${EXCERPT_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    '<style>html,body{margin:0}</style>' +
    `</head><body>${inert}</body></html>`
  );
}

/** Shown to an agent in place of an excerpt: its size, never the HTML. */
export interface AgentExcerptView {
  chars: number;
  height: number;
}

/**
 * A `JSON.stringify` replacer or `JSON.parse` reviver that swaps every
 * excerpt (and each one in a revision history) for its size and height. An
 * agent filed the HTML and cannot use it back; carrying it would spend up to
 * 16,000 characters of context per item on every read.
 */
export function agentExcerptView(key: string, value: unknown): unknown {
  if (key !== 'excerpt' || !isRecord(value) || typeof value.html !== 'string') return value;
  const view: AgentExcerptView = {
    chars: value.html.length,
    height: typeof value.height === 'number' ? value.height : EXCERPT_LIMITS.heightDefault,
  };
  return view;
}

/** True when a stored review value carries an excerpt the write gate would
 *  refuse, on the item or in its history. The socket gate reads this. */
export function storedExcerptRefused(review: unknown): boolean {
  if (!isRecord(review)) return false;
  if (review.excerpt !== undefined && excerptError(review.excerpt)) return true;
  const revisions = review.revisions;
  if (!Array.isArray(revisions)) return false;
  let kept = 0;
  for (const r of revisions) {
    if (!isRecord(r) || r.excerpt === undefined) continue;
    if (excerptError(r.excerpt)) return true;
    kept += 1;
  }
  return kept > EXCERPT_REVISIONS_MAX;
}
