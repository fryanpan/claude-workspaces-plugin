/** Which readings of a page to believe (`app-page-live/steady-stamp.ts`). */
import { describe, expect, it } from 'bun:test';
import { SteadyStamp } from '../src/app-page-live/steady-stamp.ts';

const HOLD = 1200;
/** Believe `stamp`, reading it every 600ms from 0. */
function settled(stamp: string): SteadyStamp {
  const s = new SteadyStamp(HOLD);
  for (const at of [0, 600, 1200]) s.take(stamp, at);
  return s;
}

describe('a page that holds still', () => {
  it('is believed after three equal readings across the hold, not before', () => {
    const s = new SteadyStamp(HOLD);
    for (const at of [0, 100, 200, 1100]) s.take('a', at);
    expect(s.value).toBeNull();
    s.take('a', 1200);
    expect(s.value).toBe('a');
  });

  it('is believed at once on a change read twice the same', () => {
    const s = settled('a');
    expect(s.take('b', 1600)).toBe(true);
    expect(s.value).toBe('a');
    s.confirm('b', 'b', 1601);
    expect(s.value).toBe('b');
    expect(s.settled).toBe(true);
  });

  it('keeps its version when the second reading fails', () => {
    const s = settled('a');
    s.take('b', 1600);
    s.confirm('b', null, 1601);
    expect(s.value).toBe('a');
    expect(s.restless).toBe(false);
  });

  it('rides out a file read halfway through its save', () => {
    const s = settled('a');
    s.take('half', 1600);
    s.confirm('half', 'whole', 1601);
    expect(s.settled).toBe(false);
    s.take('whole', 2000);
    expect(s.value).toBe('whole');
  });
});

describe('a page that does not', () => {
  it('is given up on after three pairs of readings that differ', () => {
    const s = new SteadyStamp(HOLD);
    s.take('0', 0);
    for (let i = 1; i <= 3; i++) {
      expect(s.restless).toBe(false);
      expect(s.take(`${i}a`, i * 400)).toBe(true);
      s.confirm(`${i}a`, `${i}b`, i * 400 + 1);
    }
    expect(s.restless).toBe(true);
    expect(s.value).toBeNull();
    expect(s.take('x', 9000)).toBe(false);
  });

  it('is not given up on for three half-read saves minutes apart', () => {
    const s = settled('v0');
    for (let i = 1; i <= 4; i++) {
      const at = i * 90_000;
      s.take(`half${i}`, at);
      s.confirm(`half${i}`, `v${i}`, at + 1);
      s.take(`v${i}`, at + 400);
      expect(s.value).toBe(`v${i}`);
    }
    expect(s.restless).toBe(false);
  });

  it('has no version when it changes every second', () => {
    const s = new SteadyStamp(HOLD);
    for (let at = 0; at < 20_000; at += 400) {
      const second = String(Math.floor(at / 1000));
      if (s.take(second, at)) s.confirm(second, second, at + 1);
    }
    expect(s.value).toBeNull();
    expect(s.restless).toBe(false);
  });
});
