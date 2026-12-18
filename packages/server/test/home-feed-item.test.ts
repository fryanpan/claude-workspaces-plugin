/**
 * The content one item carries in the home feed: what the sending side cuts
 * to fit, and what the reading side refuses from a server it does not trust.
 */
import { describe, expect, it } from 'bun:test';
import type { CrossReviewItem } from '../src/cross-review-queue.ts';
import {
  CONTENT_LIMITS,
  contentsWithin,
  itemContent,
  readItemContent,
  takesWords,
} from '../src/home-feed-item.ts';
import { MAX_FEED_BYTES, MAX_FEED_ROWS, homeFeedOf, readHomeFeed } from '../src/home-feed.ts';
import { HELD_ROW_THREAD } from '../src/review-queue.ts';

const BOARD = 'w-riverbend';
const SINCE = Date.UTC(2026, 9, 16);
const item = (over: Record<string, unknown> = {}): CrossReviewItem =>
  ({
    kind: 'task-review',
    band: 'declared',
    taskId: 't-1',
    reviewItemId: 'ri-1',
    title: 'Riverbend notes',
    ask: 'Friday or Monday?',
    askedBy: 'Riverbend lead',
    since: SINCE,
    workspaceId: BOARD,
    project: 'Riverbend board',
    key: `${BOARD}:task-review:t-1:ri-1`,
    minutes: 1,
    size: 'easy',
    review: {
      shape: 'decision',
      headline: 'Friday or Monday?',
      detail: 'The notes are ready.\n\n- Friday reaches more people',
      options: [
        { id: 'fri', label: 'Friday', detail: 'Sooner' },
        { id: 'mon', label: 'Monday' },
      ],
    },
    ...over,
  }) as unknown as CrossReviewItem;
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

describe('what the sending side puts in the feed', () => {
  it('carries the detail and every option, and the other end reads them back whole', () => {
    const sent = itemContent(item());
    expect(sent).toEqual({
      shape: 'decision',
      detail: 'The notes are ready.\n\n- Friday reaches more people',
      options: [
        { id: 'fri', label: 'Friday', detail: 'Sooner' },
        { id: 'mon', label: 'Monday' },
      ],
      answerable: true,
    });
    expect(readItemContent(JSON.parse(JSON.stringify(sent)))).toEqual(sent);
  });

  it('leaves a mock excerpt on its own board, at both ends, and says something is left out', () => {
    const excerpt = { html: '<b>Save</b>', height: 120 };
    const sent = itemContent(
      item({ review: { shape: 'review', headline: 'Look', detail: 'The new button', excerpt } }),
    );
    expect(sent).toEqual({
      shape: 'review',
      detail: 'The new button',
      cut: true,
      answerable: true,
    });
    expect(readItemContent({ ...sent, excerpt })).toEqual(sent);
  });

  it('cuts a detail past the limit and says so', () => {
    const long = itemContent(
      item({ review: { shape: 'review', headline: 'Read', detail: 'x'.repeat(30_000) } }),
    );
    expect(long.detail).toHaveLength(CONTENT_LIMITS.detail);
    expect(long.cut).toBe(true);
    expect(readItemContent(long)?.detail).toBe(long.detail ?? '');
  });

  it('leaves out an option whose label it would have to change', () => {
    const c = itemContent(
      item({
        review: {
          shape: 'decision',
          headline: 'Pick',
          options: [
            { id: 'a', label: 'y'.repeat(CONTENT_LIMITS.optionLabel + 1) },
            { id: 'b', label: 'Monday' },
          ],
        },
      }),
    );
    expect(c.options).toEqual([{ id: 'b', label: 'Monday' }]);
    expect(c.cut).toBe(true);
  });

  it('keeps all the content inside the budget, cutting the details first', () => {
    const big = item({
      review: {
        shape: 'decision',
        headline: 'Pick',
        detail: 'é'.repeat(5_000),
        options: [{ id: 'a', label: 'Yes', detail: 'z'.repeat(500) }],
      },
    });
    const all = contentsWithin([big, big, big, big], 14_000);
    expect(all.map((c) => c?.detail?.length)).toEqual([5_000, 1_000, undefined, undefined]);
    expect(all[0]?.cut).toBeUndefined();
    expect(all[2]).toEqual({
      shape: 'decision',
      options: [{ id: 'a', label: 'Yes' }],
      cut: true,
      answerable: true,
    });
    expect(all.reduce((sum, c) => sum + (c ? bytes(c) : 0), 0)).toBeLessThanOrEqual(14_000);
    expect(contentsWithin([big], 10)).toEqual([undefined]);
  });

  it('keeps a full board’s answer under what Home will read, with every row in it', () => {
    const items = Array.from({ length: MAX_FEED_ROWS }, (_, i) =>
      item({
        key: `${BOARD}:task-review:t-${i}:r`,
        ask: 'q'.repeat(3_000),
        review: { shape: 'review', headline: 'Read', detail: 'd'.repeat(20_000) },
      }),
    );
    const feed = homeFeedOf(BOARD, 'Riverbend board', items);
    expect(bytes(feed)).toBeLessThan(MAX_FEED_BYTES);
    const read = readHomeFeed(JSON.parse(JSON.stringify(feed)), BOARD, new Set([BOARD]));
    expect(read?.rows).toHaveLength(MAX_FEED_ROWS);
    expect(read?.dropped).toBe(0);
  });
});

describe('takesWords', () => {
  it.each([
    ['a decision', item(), true],
    ['a secret', item({ review: { shape: 'secret', headline: 'Key' } }), false],
    ['a grant', item({ review: { shape: 'grant', headline: 'Allow' } }), false],
    ['an access change', item({ access: { kind: 'x' } }), false],
    [
      'a merge held for a person',
      item({ kind: 'task-thread', docId: 'd', threadId: HELD_ROW_THREAD }),
      false,
    ],
    ['a thread', item({ kind: 'doc-thread', docId: 'd', threadId: 'th-1' }), true],
  ])('%s', (_what, it_, expected) => {
    expect(takesWords(it_ as CrossReviewItem)).toBe(expected as boolean);
    expect(itemContent(it_ as CrossReviewItem).answerable === true).toBe(expected as boolean);
  });
});

describe('what Home takes from a server it does not trust', () => {
  it.each([
    ['nothing', undefined],
    ['a string', '<b>x</b>'],
    ['an array', [{}]],
    ['null', null],
    ['a shape this Home does not know', { shape: 'script', detail: 'x' }],
  ])('reads %s as no content', (_why, raw) => {
    expect(readItemContent(raw)).toBeUndefined();
  });

  it('never calls a secret or a grant answerable, whatever the feed says', () => {
    for (const shape of ['secret', 'grant']) {
      expect(readItemContent({ shape, answerable: true })).toEqual({ shape } as never);
    }
    expect(readItemContent({ shape: 'review', answerable: 'yes' })?.answerable).toBeUndefined();
  });

  it('drops each bad part alone, says something is missing, and takes no unnamed field', () => {
    const read = readItemContent({
      shape: 'decision',
      detail: 'text that reads \u202ebackwards',
      html: '<script>x</script>',
      options: [
        { id: 'a', label: 'Yes', detail: 7, href: 'https://evil.harborlight.test' },
        { id: 'a', label: 'The same id again' },
        { id: 'b', label: 'x'.repeat(CONTENT_LIMITS.optionLabel + 1) },
        { id: '', label: 'No id' },
        'not an option',
        null,
      ],
      answerable: true,
    });
    expect(read).toEqual({
      shape: 'decision',
      options: [{ id: 'a', label: 'Yes' }],
      cut: true,
      answerable: true,
    });
  });

  it('refuses a detail past the limit and options past the count', () => {
    expect(readItemContent({ detail: 'x'.repeat(CONTENT_LIMITS.detail + 1) })).toEqual({
      cut: true,
    });
    const options = Array.from({ length: 40 }, (_, i) => ({ id: `o${i}`, label: `Option ${i}` }));
    const read = readItemContent({ shape: 'decision', options });
    expect(read?.options).toHaveLength(CONTENT_LIMITS.options);
    expect(read?.cut).toBe(true);
    expect(readItemContent({ options: 'x' })).toEqual({ cut: true });
  });

  it('keeps a row whose content is refused, and one from a server too old to send any', () => {
    const row = {
      kind: 'task-review',
      title: 'Riverbend notes',
      ask: 'Friday?',
      askedBy: 'Riverbend lead',
      since: SINCE,
    };
    const read = readHomeFeed(
      {
        v: 1,
        boardId: BOARD,
        boardName: 'Riverbend board',
        rows: [
          { ...row, key: 'bad', content: 'x' },
          { ...row, key: 'old' },
          { ...row, key: 'new', content: { shape: 'review', detail: 'Read it' } },
        ],
      },
      BOARD,
      new Set([BOARD]),
    );
    expect(read?.dropped).toBe(0);
    expect(read?.rows.map((r) => [r.key, r.content])).toEqual([
      ['bad', undefined],
      ['old', undefined],
      ['new', { shape: 'review', detail: 'Read it' }],
    ]);
  });
});
