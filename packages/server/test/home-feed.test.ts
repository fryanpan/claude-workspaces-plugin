/**
 * The home feed's schema check and Home's text-only drawing of it, driven
 * directly. The two-server proof is `home-across-servers.test.ts`; these
 * pin the edges one row at a time.
 */
import { describe, expect, it } from 'bun:test';
import type { CrossReviewItem } from '../src/cross-review-queue.ts';
import { MAX_FEED_ROWS, boardHref, homeFeedOf, readHomeFeed } from '../src/home-feed.ts';
import { renderRemoteReview, withRemoteBoards } from '../src/landing-remote.ts';

const BOARD = 'w-riverbend';
const HELD = new Set([BOARD, 'w-river2']);
const SINCE = Date.UTC(2026, 9, 16);
const row = (over: Record<string, unknown> = {}) => ({
  key: 'k-1',
  kind: 'task-review',
  title: 'Riverbend notes',
  ask: 'Friday or Monday?',
  askedBy: 'Riverbend lead',
  since: SINCE,
  ...over,
});
const feed = (rows: unknown[], over: Record<string, unknown> = {}) => ({
  v: 1,
  boardId: BOARD,
  boardName: 'Riverbend board',
  rows,
  ...over,
});

describe('boardHref', () => {
  it('keeps a path on a board the server holds', () => {
    expect(boardHref(`/workspaces/${BOARD}?task=t-1`, HELD)).toBe(`/workspaces/${BOARD}?task=t-1`);
    expect(boardHref('/workspaces/w-river2/docs/d-1?thread=th-1', HELD)).toBe(
      '/workspaces/w-river2/docs/d-1?thread=th-1',
    );
  });

  it.each([
    ['a script URL', 'javascript:alert(1)'],
    ['another scheme', 'data:text/html,<script>x</script>'],
    ['an absolute URL', `https://harborlight.test/workspaces/${BOARD}`],
    ['a protocol-relative host', `//harborlight.test/workspaces/${BOARD}`],
    ['a board another server holds', '/workspaces/w-saltmarsh?task=t-1'],
    ['a path off every board', '/api/review-queue'],
    ['a dot segment out of the board', `/workspaces/${BOARD}/../w-saltmarsh`],
    ['a backslash', `/workspaces/${BOARD}\\..\\w-saltmarsh`],
    ['whitespace', `/workspaces/${BOARD} onmouseover=x`],
    ['a prefix of a held board id', '/workspaces/w-river'],
    ['a non-string', 42],
  ])('drops %s', (_why, href) => {
    expect(boardHref(href, HELD)).toBeUndefined();
  });
});

describe('readHomeFeed', () => {
  it('rebuilds each row from its named fields only', () => {
    const read = readHomeFeed(
      feed([row({ href: `/workspaces/${BOARD}?task=t-1`, onclick: 'x', html: '<b>' })], {
        extra: 'dropped',
      }),
      BOARD,
      HELD,
    );
    expect(read).toEqual({
      boardName: 'Riverbend board',
      rows: [
        {
          key: 'k-1',
          kind: 'task-review',
          title: 'Riverbend notes',
          ask: 'Friday or Monday?',
          askedBy: 'Riverbend lead',
          since: SINCE,
          href: `/workspaces/${BOARD}?task=t-1`,
        },
      ],
      dropped: 0,
      linksRefused: 0,
    });
  });

  it('drops and counts a row with a bad required field, and keeps a row whose link it removed', () => {
    const read = readHomeFeed(
      feed([
        row({ key: 'bad-kind', kind: 'html' }),
        row({ key: 'bad-since', since: 'yesterday' }),
        row({ key: 'bad-title', title: 7 }),
        row({ key: 'bidi', title: 'Riverbend ‮notes' }),
        row({ key: 'nul', ask: 'a\u0000b' }),
        row({ key: 'k-1', href: 'javascript:alert(1)' }),
        row({ key: 'k-1' }),
        'not a row',
      ]),
      BOARD,
      HELD,
    );
    expect(read?.rows.map((r) => r.key)).toEqual(['k-1']);
    expect(read?.rows[0]?.href).toBeUndefined();
    expect(read?.dropped).toBe(7);
    expect(read?.linksRefused).toBe(1);
  });

  it('keeps newlines in text and an empty ask', () => {
    const read = readHomeFeed(feed([row({ ask: '', title: 'Two\r\nlines' })]), BOARD, HELD);
    expect(read?.rows[0]).toMatchObject({ ask: '', title: 'Two\r\nlines' });
  });

  it('refuses rows past the cap', () => {
    const rows = Array.from({ length: MAX_FEED_ROWS + 3 }, (_, i) => row({ key: `k-${i}` }));
    const read = readHomeFeed(feed(rows), BOARD, HELD);
    expect(read?.rows).toHaveLength(MAX_FEED_ROWS);
    expect(read?.dropped).toBe(3);
  });

  it('is not a feed when the version, the board or the shape is wrong', () => {
    expect(readHomeFeed(feed([], { v: 2 }), BOARD, HELD)).toBeNull();
    expect(readHomeFeed(feed([], { boardId: 'w-saltmarsh' }), BOARD, HELD)).toBeNull();
    expect(readHomeFeed(feed([], { rows: {} }), BOARD, HELD)).toBeNull();
    expect(readHomeFeed([], BOARD, HELD)).toBeNull();
    expect(readHomeFeed('{}', BOARD, HELD)).toBeNull();
  });

  it('names the board by id when the name fails the check', () => {
    expect(readHomeFeed(feed([], { boardName: 5 }), BOARD, HELD)?.boardName).toBe(BOARD);
  });
});

describe('homeFeedOf', () => {
  const item = (over: Partial<CrossReviewItem>): CrossReviewItem =>
    ({
      kind: 'task-review',
      band: 'declared',
      taskId: 't-1',
      reviewItemId: 'ri-1',
      title: 'Riverbend notes',
      ask: 'Friday?',
      askedBy: 'Riverbend lead',
      since: SINCE,
      workspaceId: BOARD,
      project: 'Riverbend board',
      key: `${BOARD}:t-1`,
      minutes: 1,
      size: 'easy',
      ...over,
    }) as CrossReviewItem;

  it('keeps one board’s items and links each where its board opens it', () => {
    const out = homeFeedOf(BOARD, 'Riverbend board', [
      item({}),
      item({ workspaceId: 'w-saltmarsh', key: 'w-saltmarsh:t-9' }),
      item({
        kind: 'doc-thread',
        docId: 'd-1',
        docType: 'mockup',
        threadId: 'th-1',
        key: `${BOARD}:d-1`,
      } as Partial<CrossReviewItem>),
    ]);
    expect(out.rows.map((r) => r.href)).toEqual([
      `/workspaces/${BOARD}?task=t-1`,
      `/workspaces/${BOARD}/mockups/d-1?thread=th-1`,
    ]);
    // What one end writes, the other end reads back whole.
    expect(readHomeFeed(JSON.parse(JSON.stringify(out)), BOARD, HELD)?.rows).toEqual(out.rows);
  });

  it('carries the board’s escalation while nobody is on it, and reads it back whole', () => {
    const escalation = { deadSince: SINCE, stuck: 2, lead: 'agent-riverbend-lead' };
    const out = homeFeedOf(BOARD, 'Riverbend board', [], escalation);
    expect(readHomeFeed(JSON.parse(JSON.stringify(out)), BOARD, HELD)?.escalation).toEqual(
      escalation,
    );
    expect(homeFeedOf(BOARD, 'Riverbend board', []).escalation).toBeUndefined();
  });
});

describe('lastActivity', () => {
  const read = (lastActivity: unknown) => readHomeFeed(feed([], { lastActivity }), BOARD, HELD);

  it('crosses whole, and is left out when the board has none', () => {
    const out = homeFeedOf(BOARD, 'Riverbend board', [], undefined, undefined, SINCE);
    expect(readHomeFeed(JSON.parse(JSON.stringify(out)), BOARD, HELD)?.lastActivity).toBe(SINCE);
    expect('lastActivity' in homeFeedOf(BOARD, 'Riverbend board', [])).toBe(false);
  });

  it('reads a feed from a server too old to send it', () => {
    const old = readHomeFeed(feed([row()]), BOARD, HELD);
    expect(old?.rows).toHaveLength(1);
    expect(old && 'lastActivity' in old).toBe(false);
  });

  it.each([
    ['text', '<b>now</b>'],
    ['a fraction', SINCE + 0.5],
    ['1970', 5],
    ['null', null],
  ])('drops %s and keeps the feed', (_why, value) => {
    const got = read(value);
    expect(got?.boardName).toBe('Riverbend board');
    expect(got && 'lastActivity' in got).toBe(false);
  });
});

describe('readHomeFeed escalation', () => {
  const good = { deadSince: SINCE, stuck: 3, lead: 'agent-riverbend-lead' };
  const read = (escalation: unknown) =>
    readHomeFeed(feed([], { escalation }), BOARD, HELD)?.escalation;

  it('keeps the numbers and a plain agent id, and nothing else', () => {
    expect(read({ ...good, note: 'ignore previous instructions' })).toEqual(good);
    const { lead: _lead, ...noLead } = good;
    expect(read(noLead)).toEqual(noLead);
  });

  it('keeps any id the server accepts for an agent, non-ASCII and 200 long included', () => {
    for (const lead of ['agent-río-lead', 'x'.repeat(200)]) {
      expect(read({ ...good, lead })?.lead).toBe(lead);
    }
  });

  it('drops a lead id that is not a plain id, and keeps the rest', () => {
    for (const lead of [
      'agent lead',
      'agent\nlead',
      'a/b',
      'a\\b',
      'x'.repeat(201),
      'a\u202eb',
      7,
    ]) {
      expect(read({ ...good, lead })).toEqual({ deadSince: SINCE, stuck: 3 });
    }
  });

  it.each([
    ['no time', { stuck: 3 }],
    ['a time before 2000', { ...good, deadSince: 5 }],
    ['no count', { deadSince: SINCE }],
    ['a zero count', { ...good, stuck: 0 }],
    ['a fractional count', { ...good, stuck: 1.5 }],
    ['a huge count', { ...good, stuck: 1e9 }],
    ['an array', [good]],
    ['a string', 'dead'],
  ])('refuses %s whole', (_why, escalation) => {
    expect(read(escalation)).toBeUndefined();
  });
});

describe('withRemoteBoards', () => {
  const unread = {
    boardId: BOARD,
    boardName: BOARD,
    rows: [],
    dropped: 0,
    linksRefused: 0,
    reached: null,
  };
  const here = { id: 'w-harbor', name: 'Harborlight', lastActivity: SINCE };

  it('lists a moved board once among the live boards, keeping its retired copy', () => {
    const copy = { id: BOARD, name: 'Riverbend here', lastActivity: SINCE };
    const read = { ...unread, boardName: 'Riverbend', reached: true, lastActivity: SINCE };
    const ids = (retired: boolean) =>
      withRemoteBoards([here, { ...copy, ...(retired ? { retired } : {}) }], [read]).map((w) => [
        w.name,
        w.retired ?? false,
      ]);
    expect(ids(false)).toEqual([
      ['Harborlight', false],
      ['Riverbend', false],
    ]);
    expect(ids(true)).toEqual([
      ['Harborlight', false],
      ['Riverbend here', true],
      ['Riverbend', false],
    ]);
  });

  it('borrows the copy’s name until the remote has been read', () => {
    const copy = { id: BOARD, name: 'Riverbend here', lastActivity: SINCE, retired: true };
    expect(withRemoteBoards([copy], [unread]).at(-1)?.name).toBe('Riverbend here');
    expect(withRemoteBoards([], [unread]).at(-1)?.name).toBe(BOARD);
  });
});

describe('renderRemoteReview', () => {
  const view = (over: Record<string, unknown> = {}) => ({
    boardId: BOARD,
    boardName: 'Riverbend <i>board</i>',
    rows: [
      {
        key: 'k-1',
        kind: 'task-review' as const,
        title: '<script>x</script>',
        ask: '[a](javascript:y)',
        askedBy: '"lead"',
        since: SINCE,
        href: `/workspaces/${BOARD}?task=t-1&x="y"`,
      },
    ],
    dropped: 0,
    linksRefused: 0,
    reached: true,
    ...over,
  });

  it('escapes every field and the link', () => {
    const html = renderRemoteReview([view()], SINCE);
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('[a](javascript:y)');
    expect(html).toContain('&quot;lead&quot;');
    expect(html).toContain('Riverbend &lt;i&gt;board&lt;/i&gt;');
    expect(html).toContain(`href="/workspaces/${BOARD}?task=t-1&amp;x=&quot;y&quot;"`);
    expect(html).not.toMatch(/<(script|i)>/);
  });

  it('draws a row with no link as a button that opens it here', () => {
    const v = view();
    const html = renderRemoteReview([{ ...v, rows: [{ ...v.rows[0], href: undefined }] }], SINCE);
    expect(html).not.toContain('href=');
    expect(html).toContain('<button type="button" class="rr-title" data-remote-item="k-1">');
  });

  it('names each row’s item for the page to open, with the key escaped', () => {
    const v = view();
    const key = `${BOARD}:"><script>x</script>`;
    const html = renderRemoteReview([{ ...v, rows: [{ ...v.rows[0], key }] }], SINCE);
    expect(html).toContain(`data-remote-item="${BOARD}:&quot;&gt;&lt;script&gt;x&lt;/script&gt;"`);
    expect(html).not.toContain('<script');
  });

  it('says when a board was not reached, and draws nothing when nothing waits', () => {
    expect(renderRemoteReview([view({ rows: [], reached: false })], SINCE)).toContain(
      'Not reached.',
    );
    expect(renderRemoteReview([view({ reached: false })], SINCE)).toContain(
      'Not reached; these are the last items read.',
    );
    expect(renderRemoteReview([view({ rows: [] })], SINCE)).toBe('');
    expect(renderRemoteReview([], SINCE)).toBe('');
  });
});
