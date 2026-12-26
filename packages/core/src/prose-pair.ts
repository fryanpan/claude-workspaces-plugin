/**
 * Which piece of an old MDX tag is which piece of the new one.
 *
 * A person may be typing in a piece while the file changes under it, and a
 * wrong answer puts their next words in somebody else's. So a piece is paired
 * only where the words leave no doubt, and everything else is a new piece:
 *
 * - one that did not change, and is the only one like it on both sides, unless
 *   it is the number of a list item;
 * - pieces that did not change, between two that are paired, when every piece
 *   there is still there but at most one, and nothing was put in;
 * - that one, when it holds others and has some of its words still;
 * - one that holds others and changed, when words that are in the old text
 *   once and in the new text once went from it to one place, and nothing else
 *   there came from anywhere else.
 *
 * An id, a position or a likeness is never enough: an id can be renumbered.
 * Pairs do not cross, so one of two pieces that change places is a new one.
 */

export interface Piece {
  /** What makes two pieces equal. */
  key: string;
  /** Only pieces of one name can be the same piece after a change. Null for
   *  one that never is. */
  name: string | null;
  /** The runs of words and numbers in it, for a piece that holds others. */
  words: readonly string[];
  /** Says nothing of what it stands beside, as the number of a list item. */
  weak?: boolean;
}

type Pair = readonly [number, number];

const hasLetter = (words: string) => /\p{L}/u.test(words);

/** The strings that are in `was` once and in `now` once. One with no letter, a
 *  number or a sign, says too little to be told by. */
export function inBothOnce(was: readonly string[], now: readonly string[]): Set<string> {
  const once = (list: readonly string[]) => {
    const count = new Map<string, number>();
    for (const s of list) count.set(s, (count.get(s) ?? 0) + 1);
    return new Set(list.filter((s) => count.get(s) === 1 && hasLetter(s)));
  };
  const there = once(now);
  return new Set([...once(was)].filter((s) => there.has(s)));
}

/** The pieces that changed and are certainly the same, by the words in `once`. */
function changedPairs(
  was: readonly Piece[],
  now: readonly Piece[],
  once: ReadonlySet<string>,
): Pair[] {
  const holder = (side: readonly Piece[]) => {
    const at = new Map<string, number>();
    side.forEach((p, i) => {
      for (const w of p.words) if (once.has(w)) at.set(w, i);
    });
    return at;
  };
  const [from, to] = [holder(was), holder(now)];
  const goes = new Map<number, Set<number>>();
  const comes = new Map<number, Set<number>>();
  const add = (map: Map<number, Set<number>>, k: number, v: number) =>
    map.set(k, (map.get(k) ?? new Set()).add(v));
  for (const [w, i] of from) {
    const j = to.get(w);
    if (j === undefined) continue;
    add(goes, i, j);
    add(comes, j, i);
  }
  const out: Pair[] = [];
  for (const [i, places] of goes) {
    const [j] = places;
    if (j === undefined || places.size > 1 || comes.get(j)?.size !== 1) continue;
    const [a, b] = [was[i], now[j]];
    if (a && b && a.key !== b.key && a.name !== null && a.name === b.name) out.push([i, j]);
  }
  return out;
}

/** The most of `pairs` that keep one order on both sides. */
function inOrder(pairs: Pair[]): Pair[] {
  const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
  // `ends[k]` is the pair that ends the best run of k + 1 so far.
  const ends: number[] = [];
  const before: number[] = [];
  sorted.forEach(([, j], at) => {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((sorted[ends[mid] as number] as Pair)[1] < j) lo = mid + 1;
      else hi = mid;
    }
    before[at] = lo > 0 ? (ends[lo - 1] as number) : -1;
    ends[lo] = at;
  });
  const out: Pair[] = [];
  for (let at = ends.at(-1) ?? -1; at >= 0; at = before[at] as number) {
    out.push(sorted[at] as Pair);
  }
  return out.reverse();
}

/** Whether one piece became the other: they hold some of the same words, or of
 *  the same numbers when they hold nothing else. */
function became(a: Piece, b: Piece): boolean {
  if (a.name === null || a.name !== b.name) return false;
  const numbers = ![...a.words, ...b.words].some(hasLetter);
  return a.words.some((w) => (numbers ? w !== '' : hasLetter(w)) && b.words.includes(w));
}

/** Pairs `[i, j]` in order on both sides. `once` is `inBothOnce` of the runs of
 *  words of the whole texts the pieces are from. */
export function pairPieces(
  was: readonly Piece[],
  now: readonly Piece[],
  once: ReadonlySet<string>,
): Pair[] {
  // A key starts with the name of its kind, so it always has a letter.
  const same = inBothOnce(
    was.map((p) => p.key),
    now.map((p) => p.key),
  );
  const place = new Map(now.map((p, j) => [p.key, j]));
  const pins = inOrder([
    ...was.flatMap((p, i): Pair[] =>
      !p.weak && same.has(p.key) ? [[i, place.get(p.key) as number]] : [],
    ),
    ...changedPairs(was, now, once),
  ]);
  const out: Pair[] = [];
  let [i, j] = [0, 0];
  for (const [p, q] of [...pins, [was.length, now.length] as const]) {
    const between = was.slice(i, p).map((x, k) => [x, now[j + k]] as const);
    const changed = between.filter(([x, y]) => x.key !== y?.key);
    if (p - i === q - j && changed.length < 2) {
      between.forEach(([x, y], k) => {
        if (y && (x.key === y.key || became(x, y))) out.push([i + k, j + k]);
      });
    }
    if (p < was.length) out.push([p, q]);
    [i, j] = [p + 1, q + 1];
  }
  return out;
}
