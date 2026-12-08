/**
 * Opening a thread on a doc page or a task panel posts one seen mark per
 * OPEN (`createOpenThreadMarker`, `board/for-you-rows.ts`), never one per
 * repaint, and none for a thread the selection only passed through.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPEN_MARK_DELAY_MS, createOpenThreadMarker } from '../src/board/for-you-rows.ts';

describe('createOpenThreadMarker', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    const marks: string[] = [];
    const m = createOpenThreadMarker((d, t) => marks.push(`${d} ${t}`));
    return { marks, m };
  };

  it('marks a thread once it has stayed open, and once however often it repaints', () => {
    const { marks, m } = setup();
    m.opened('d1', 't1');
    vi.advanceTimersByTime(OPEN_MARK_DELAY_MS - 1);
    expect(marks).toEqual([]);
    m.opened('d1', 't1');
    m.opened('d1', 't1');
    vi.advanceTimersByTime(OPEN_MARK_DELAY_MS);
    m.opened('d1', 't1');
    vi.advanceTimersByTime(OPEN_MARK_DELAY_MS * 3);
    expect(marks).toEqual(['d1 t1']);
  });

  it('marks none of the threads a selection flicked past', () => {
    const { marks, m } = setup();
    m.opened('d1', 't1');
    m.opened('d1', 't2');
    m.opened('d1', 't3');
    vi.advanceTimersByTime(OPEN_MARK_DELAY_MS);
    expect(marks).toEqual(['d1 t3']);
  });

  it('a close cancels a waiting mark, and reopening the same thread marks it again', () => {
    const { marks, m } = setup();
    m.opened('d1', 't1');
    m.closed();
    vi.advanceTimersByTime(OPEN_MARK_DELAY_MS);
    expect(marks).toEqual([]);
    m.opened('d1', 't1');
    vi.advanceTimersByTime(OPEN_MARK_DELAY_MS);
    m.closed();
    m.opened('d1', 't1');
    vi.advanceTimersByTime(OPEN_MARK_DELAY_MS);
    expect(marks).toEqual(['d1 t1', 'd1 t1']);
  });
});
