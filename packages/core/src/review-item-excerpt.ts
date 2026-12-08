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

import type { ReviewExcerpt } from './review-item-types.ts';

export const EXCERPT_LIMITS = {
  /** What a write may carry. A card-sized part of a mock with inline styles
   *  measures a few thousand characters; this is room for a large one, and it
   *  refuses a whole page pasted in. */
  htmlMaxChars: 16_000,
  /** What a read keeps. Looser than the write, like every reader here, so an
   *  item stored under an older limit still renders; a value past it is
   *  dropped rather than shipped to every page. */
  readMaxChars: 64_000,
  /** The frame's height in CSS px. The frame cannot measure its own content
   *  (it has no same origin), so the filer says how tall the part is. */
  heightMin: 60,
  heightMax: 600,
  heightDefault: 240,
} as const;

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

/** Read a stored excerpt back. Drops what would not render; never throws. */
export function readReviewExcerpt(value: unknown): ReviewExcerpt | undefined {
  if (!isRecord(value)) return undefined;
  const { html, height } = value;
  if (typeof html !== 'string' || html.trim() === '') return undefined;
  if (html.length > EXCERPT_LIMITS.readMaxChars) return undefined;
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

/** The frame's height in px, after the default. */
export function excerptHeight(excerpt: ReviewExcerpt): number {
  return excerpt.height ?? EXCERPT_LIMITS.heightDefault;
}

/**
 * The document the frame loads. The CSP comes first, so no tag in the
 * excerpt runs before it. `<meta>` and `<base>` tags in the excerpt are
 * renamed so they become inert elements: a `refresh` would navigate the frame
 * without a tap, and the CSP does not cover navigation.
 */
export function excerptSrcdoc(html: string): string {
  const inert = html.replace(/<(\/?)(meta|base)\b/gi, '<$1x-$2');
  return (
    '<!doctype html><html><head>' +
    `<meta http-equiv="Content-Security-Policy" content="${EXCERPT_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    '<style>html,body{margin:0}</style>' +
    `</head><body>${inert}</body></html>`
  );
}
