/**
 * Character and block diffs for the rich text editor: which parts of two
 * sequences match (Myers' O(ND) walk), the smallest changes that turn one
 * string into another, and moving changes past somebody else's.
 */

/** `n` items equal in both, at `a` in the first and `b` in the second. */
export interface Run {
  a: number;
  b: number;
  n: number;
}

/** Past this many differences the middle counts as wholly changed, which
 *  bounds the walk's memory at about four megabytes. */
const MAX_DIFFERENCES = 1000;

export function matchRuns<T>(
  a: ArrayLike<T>,
  b: ArrayLike<T>,
  same: (x: T, y: T) => boolean = (x, y) => x === y,
): Run[] {
  const eq = (i: number, j: number) => same(a[i] as T, b[j] as T);
  let head = 0;
  while (head < a.length && head < b.length && eq(head, head)) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    eq(a.length - 1 - tail, b.length - 1 - tail)
  )
    tail++;
  const runs: Run[] = head > 0 ? [{ a: 0, b: 0, n: head }] : [];
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n > 0 && m > 0) {
    for (const r of myers(n, m, (i, j) => eq(head + i, head + j))) {
      runs.push({ a: r.a + head, b: r.b + head, n: r.n });
    }
  }
  if (tail > 0) runs.push({ a: a.length - tail, b: b.length - tail, n: tail });
  return runs;
}

function myers(n: number, m: number, eq: (i: number, j: number) => boolean): Run[] {
  const max = Math.min(n + m, MAX_DIFFERENCES);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  /** `trace[d]` is `v` over diagonals -d..d once d differences are spent. */
  const trace: Int32Array[] = [];
  const down = (at: (k: number) => number, k: number, d: number) =>
    k === -d || (k !== d && at(k - 1) < at(k + 1));
  const live = (k: number) => v[off + k] ?? 0;
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : down(live, k, d) ? live(k + 1) : live(k - 1) + 1;
      while (x < n && x - k < m && eq(x, x - k)) x++;
      v[off + k] = x;
      if (x >= n && x - k >= m) {
        found = d;
        break;
      }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return [];
  const runs: Run[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const k = x - y;
    const prev = trace[d - 1] as Int32Array;
    const at = (kk: number) => (Math.abs(kk) <= d - 1 ? (prev[kk + d - 1] ?? 0) : -1);
    const goDown = down(at, k, d);
    const px = goDown ? at(k + 1) : at(k - 1);
    const start = goDown ? px : px + 1;
    if (x > start) runs.push({ a: start, b: start - k, n: x - start });
    x = px;
    y = px - (goDown ? k + 1 : k - 1);
  }
  if (x > 0) runs.push({ a: 0, b: 0, n: x });
  return runs.reverse();
}

/** One replacement: `insert` in place of `from`..`to`. */
export interface Change {
  from: number;
  to: number;
  insert: string;
}

/** A change that also says where in the new string its text came from. */
export interface Located extends Change {
  at: number;
}

/** A match shorter than this between two changes is a coincidence, and
 *  keeping it would cut one edit into several. */
const SHORTEST_MATCH = 3;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The changes that turn `a` into `b`, in order, none splitting a character
 *  written as a surrogate pair. */
export function changesBetween(a: string, b: string): Located[] {
  if (a === b) return [];
  const runs = matchRuns(a, b).filter(
    (r) =>
      r.n >= SHORTEST_MATCH ||
      (r.a === 0 && r.b === 0) ||
      (r.a + r.n === a.length && r.b + r.n === b.length),
  );
  const out: Located[] = [];
  let x = 0;
  let y = 0;
  for (const r of [...runs, { a: a.length, b: b.length, n: 0 }]) {
    if (r.a > x || r.b > y) {
      let [from, to, at, end] = [x, r.a, y, r.b];
      if (from > 0 && at > 0 && isHigh(a.charCodeAt(from - 1))) {
        from--;
        at--;
      }
      if (to < a.length && end < b.length && isLow(a.charCodeAt(to))) {
        to++;
        end++;
      }
      out.push({ from, to, insert: b.slice(at, end), at });
    }
    x = r.a + r.n;
    y = r.b + r.n;
  }
  return out;
}

export function applyChanges(text: string, changes: readonly Change[]): string {
  let out = '';
  let at = 0;
  for (const c of changes) {
    out += text.slice(at, c.from) + c.insert;
    at = c.to;
  }
  return out + text.slice(at);
}

/** Where `pos` lands after `changes`. `side` picks the end of text inserted
 *  exactly there: -1 before it, 1 after it. */
export function mapPos(changes: readonly Change[], pos: number, side: -1 | 1): number {
  let shift = 0;
  for (const c of changes) {
    if (c.to < pos || (c.to === pos && (c.from < c.to || side > 0))) {
      shift += c.insert.length - (c.to - c.from);
    } else if (c.from < pos) {
      return c.from + shift + (side > 0 ? c.insert.length : 0);
    } else break;
  }
  return pos + shift;
}

/** `changes`, made to the same text as `past`, moved to apply after it. What
 *  `past` wrote in or over words that `changes` take out is kept. `side` says
 *  whose words go first where both wrote: `past`'s (1) or `changes`' (-1). */
export function rebase(
  changes: readonly Change[],
  past: readonly Change[],
  side: -1 | 1 = 1,
): Change[] {
  let floor = 0;
  return changes.flatMap((c) => {
    const over = past.find(
      (p) => p.from <= c.from && c.to <= p.to && p.to - p.from > c.to - c.from,
    );
    if (over && c.from < c.to) {
      // `past` took out all of these words, and more.
      const at = mapPos(past, over.from, -1) + (side > 0 ? over.insert.length : 0);
      floor = Math.max(floor, at);
      return c.insert === '' ? [] : [{ from: floor, to: floor, insert: c.insert }];
    }
    const cuts = past.filter(
      (p) =>
        p.insert !== '' &&
        p.from >= c.from &&
        p.to <= c.to &&
        (p.from < p.to || (p.from > c.from && p.to < c.to)),
    );
    const starts = [c.from, ...cuts.map((p) => p.to)];
    const ends = [...cuts.map((p) => p.from), c.to];
    const first = side > 0 ? cuts.length : 0;
    return starts.flatMap((start, k) => {
      const stop = ends[k] as number;
      const from = Math.max(floor, mapPos(past, start, start === stop ? side : 1));
      const to = Math.max(from, mapPos(past, stop, -1));
      floor = to;
      const insert = k === first ? c.insert : '';
      return from === to && insert === '' ? [] : [{ from, to, insert }];
    });
  });
}

/** What turned `was` into `now`, one set of changes after another: as `told`
 *  by the source, whose changes may lie outside this text, or worked out from
 *  the two when those do not lead there. */
export function arrived(was: string, now: string, told: readonly Change[][]): Change[][] {
  let text = was;
  const out = told.map((set) => {
    const inside = set
      .filter((c) => !(c.from < 0 && c.to <= 0) && !(c.from >= text.length && c.to > text.length))
      .flatMap((c) => {
        if (c.from === c.to || c.insert === '') return [c];
        // Words written over others: what is in both was not touched.
        return changesBetween(text.slice(c.from, c.to), c.insert).map((d) => ({
          from: c.from + d.from,
          to: c.from + d.to,
          insert: d.insert,
        }));
      });
    text = applyChanges(text, inside);
    return inside;
  });
  return text === now ? out : [changesBetween(was, now)];
}
