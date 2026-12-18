/**
 * The full content of one item in the home feed (`home-feed.ts`): what Home
 * on another machine needs to show the item's card with no further request.
 *
 * Every field is optional, so a server that predates it and a Home that
 * predates it keep working: the first sends rows with no content, the second
 * drops the field.
 *
 * Both ends read this file. The sending side (`contentsWithin`) keeps the
 * whole answer inside one byte budget, cutting the longest details first and
 * marking what it cut. The reading side (`readItemContent`) treats what
 * arrived as hostile: each part is checked alone and a bad one is dropped
 * with the content marked `cut`. Neither ever drops the row itself.
 *
 * `detail` and the options' text are markdown as their author wrote it. Home
 * draws them as plain text and never parses them: they came from another
 * server, and the board's markdown renderer makes live links to any host.
 */
import type { HomeItemContent, HomeItemOption, HomeItemShape } from '@claude-workspaces/core';
import type { CrossReviewItem } from './cross-review-queue.ts';
import { HELD_ROW_THREAD } from './review-queue.ts';

const SHAPES: readonly HomeItemShape[] = ['decision', 'review', 'secret', 'grant'];

/** A detail holds 2,000 words (`REVIEW_LIMITS.detailMaxWords`); 20,000
 *  characters carries that. The label limit is `REVIEW_LIMITS.lineMaxChars`. */
export const CONTENT_LIMITS = {
  detail: 20_000,
  options: 12,
  optionId: 200,
  optionLabel: 500,
  optionDetail: 4_000,
} as const;

/** What a detail is cut to when the whole one does not fit the budget. */
const SHORT_DETAIL = 1_000;

/** C0 and C1 controls other than tab, newline and carriage return, and the
 *  bidi controls that make text read differently from the characters it
 *  holds. */
const UNSAFE_CLASS =
  '[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\u202a-\\u202e\\u2066-\\u2069]';
export const UNSAFE_TEXT = new RegExp(UNSAFE_CLASS);
const UNSAFE_EVERY = new RegExp(UNSAFE_CLASS, 'g');

/** The value as text inside the limits, or null. */
export function text(value: unknown, max: number, minLength = 1): string | null {
  if (typeof value !== 'string' || value.length < minLength || value.length > max) return null;
  return UNSAFE_TEXT.test(value) ? null : value;
}

/** The sending side clips to the same limits, so its long rows still arrive. */
export const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** Text the reading side accepts: unsafe characters out, then clipped. */
function sendable(value: string, max: number): { value: string; cut: boolean } {
  const clean = value.replace(UNSAFE_EVERY, '');
  return { value: clip(clean, max), cut: clean.length > max };
}

/** Whether words recorded on this item answer it. */
export function takesWords(item: CrossReviewItem): boolean {
  if (item.kind === 'task-review' && item.access) return false;
  if (item.kind !== 'task-review' && item.threadId === HELD_ROW_THREAD) return false;
  const shape = item.review?.shape;
  return shape !== 'secret' && shape !== 'grant';
}

/** One item's content before the budget is applied. */
export function itemContent(item: CrossReviewItem): HomeItemContent {
  const { review } = item;
  // A mock excerpt is HTML, and this feed carries only text. It stays on its
  // own board, and `cut` makes the card say something was left out.
  let cut = Boolean(review?.excerpt);
  const keep = (value: string, max: number): string => {
    const s = sendable(value, max);
    cut ||= s.cut;
    return s.value;
  };
  const detail = review?.detail ? keep(review.detail, CONTENT_LIMITS.detail) : '';
  const options: HomeItemOption[] = [];
  for (const o of review?.options ?? []) {
    // An id or a label that had to change would name another option.
    const id = text(o.id, CONTENT_LIMITS.optionId);
    const label = text(o.label, CONTENT_LIMITS.optionLabel);
    if (id === null || label === null || options.length >= CONTENT_LIMITS.options) {
      cut = true;
      continue;
    }
    const about = o.detail ? keep(o.detail, CONTENT_LIMITS.optionDetail) : '';
    options.push({ id, label, ...(about ? { detail: about } : {}) });
  }
  return {
    ...(review ? { shape: review.shape } : {}),
    ...(detail ? { detail } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(cut ? { cut: true as const } : {}),
    ...(takesWords(item) ? { answerable: true as const } : {}),
  };
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/**
 * Each item's content, in order, inside `budget` bytes of JSON altogether.
 * One that does not fit whole is tried with its detail cut short, then with
 * no detail and no option text, and is left out when even that is too much.
 */
export function contentsWithin(
  items: readonly CrossReviewItem[],
  budget: number,
): Array<HomeItemContent | undefined> {
  let left = budget;
  return items.map((item) => {
    const whole = itemContent(item);
    const { detail, options, ...rest } = whole;
    const short: HomeItemContent = {
      ...rest,
      ...(detail ? { detail: clip(detail, SHORT_DETAIL) } : {}),
      ...(options ? { options } : {}),
      cut: true,
    };
    const bare: HomeItemContent = {
      ...rest,
      ...(options ? { options: options.map(({ id, label }) => ({ id, label })) } : {}),
      cut: true,
    };
    for (const form of [whole, short, bare]) {
      // `,"content":` as well as the value itself.
      const size = bytes(form) + 12;
      if (size > left) continue;
      left -= size;
      return form;
    }
    return undefined;
  });
}

/**
 * One row's content as the other server sent it, checked part by part.
 * Undefined when there is none, or when it is not an object or names a shape
 * this Home does not know. A secret or a grant is never `answerable` here,
 * whatever the other server claims.
 */
export function readItemContent(raw: unknown): HomeItemContent | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const c = raw as Record<string, unknown>;
  const shape = SHAPES.find((s) => s === c.shape);
  if (c.shape !== undefined && !shape) return undefined;
  let cut = c.cut === true;
  const detail = c.detail === undefined ? '' : text(c.detail, CONTENT_LIMITS.detail, 0);
  if (detail === null) cut = true;
  const options: HomeItemOption[] = [];
  const ids = new Set<string>();
  const rawOptions = c.options === undefined ? [] : c.options;
  if (!Array.isArray(rawOptions)) cut = true;
  for (const entry of Array.isArray(rawOptions) ? rawOptions : []) {
    const o = (entry !== null && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const id = text(o.id, CONTENT_LIMITS.optionId);
    const label = text(o.label, CONTENT_LIMITS.optionLabel);
    if (id === null || label === null || ids.has(id) || options.length >= CONTENT_LIMITS.options) {
      cut = true;
      if (options.length >= CONTENT_LIMITS.options) break;
      continue;
    }
    ids.add(id);
    const about = o.detail === undefined ? '' : text(o.detail, CONTENT_LIMITS.optionDetail, 0);
    if (about === null) cut = true;
    options.push({ id, label, ...(about ? { detail: about } : {}) });
  }
  const answerable = c.answerable === true && shape !== 'secret' && shape !== 'grant';
  return {
    ...(shape ? { shape } : {}),
    ...(detail ? { detail } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(cut ? { cut: true as const } : {}),
    ...(answerable ? { answerable: true as const } : {}),
  };
}
