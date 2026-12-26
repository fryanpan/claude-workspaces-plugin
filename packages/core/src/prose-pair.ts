/**
 * Which piece of an old text is which piece of a new one, when some of them
 * changed. `lcs.ts` keeps what is equal; this also pairs a piece with the
 * changed copy of itself, so a caller can edit it in place.
 *
 * A person may be typing in a piece while the new text arrives. A pair that
 * is wrong puts their next words in somebody else's, which is worse than no
 * pair, so a changed piece is paired only when nothing else could be it:
 *
 * - two pieces with different names, or different literal ids, never are;
 * - one id on both sides, used once on each, is enough;
 * - otherwise they share more than half their words, counting a word that
 *   several pieces hold for a tenth, and no other changed piece shares half
 *   as much;
 * - or each is the only changed piece of its name between two that did not
 *   change, and one of them has no words to tell it by.
 *
 * Pairs never cross: a piece that changed and moved past one that stayed is
 * a new piece.
 */

export interface Piece {
  /** What makes two pieces equal. */
  key: string;
  /** Only pieces of one name are ever the same piece. Null never pairs with
   *  a changed one. */
  name: string | null;
  /** A literal id, where the piece has one. */
  id?: string;
  /** Its words are read from this. */
  text: string;
  /** How much keeping it in place is worth. */
  weight: number;
}

const ALIKE = 0.5;
/** Fewer letters than this say nothing about which piece it is. */
const FEW_LETTERS = 3;
const ENOUGH_SHARED = 8;
const COMMON = 0.1;
/** Past this many comparisons of words no changed piece is paired. */
const LIKENESS_CELLS = 100_000;

/** A script written without spaces is read a character at a time. */
const WORD =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|[\p{L}\p{N}_]+/gu;

/** The words of a piece, without the names of its tags and attributes, which
 *  every piece of its kind has. */
function wordsOf(text: string): string[] {
  const bare = text.replace(/<\/?[\w$.:-]*/g, ' ').replace(/[\w$:-]+\s*=(?=\s*["'{])/g, ' ');
  return bare.toLowerCase().match(WORD) ?? [];
}

const lettersIn = (word: string) => (/^\d+$/.test(word) ? word.length * COMMON : word.length);

interface Bag {
  words: Map<string, number>;
  total: number;
  /** Letters, whether or not another piece has the word. */
  letters: number;
}

/** The changed pieces of both sides and how alike any two of them are. */
class Likeness {
  private readonly bags: [Map<number, Bag>, Map<number, Bag>];
  private readonly ids: [Map<string, number>, Map<string, number>];

  constructor(
    private readonly was: readonly Piece[],
    private readonly now: readonly Piece[],
    loose: [Set<number>, Set<number>],
  ) {
    const words = [was, now].map((side, s) => {
      const out = new Map<number, string[]>();
      for (const i of loose[s] as Set<number>) out.set(i, wordsOf((side[i] as Piece).text));
      return out;
    });
    const common = new Set<string>();
    for (const [s, side] of words.entries()) {
      const seen = new Map<string, string>();
      const others = new Set((s === 0 ? now : was).map((p) => p.key));
      for (const [i, list] of side) {
        const { key } = (s === 0 ? was : now)[i] as Piece;
        if (others.has(key)) continue;
        for (const w of list) {
          if ((seen.get(w) ?? key) !== key) common.add(w);
          seen.set(w, key);
        }
      }
    }
    this.bags = words.map((side) => {
      const out = new Map<number, Bag>();
      for (const [i, list] of side) {
        const bag: Bag = { words: new Map(), total: 0, letters: 0 };
        for (const w of new Set(list)) {
          const weight = lettersIn(w) * (common.has(w) ? COMMON : 1);
          bag.words.set(w, weight);
          bag.total += weight;
          bag.letters += lettersIn(w);
        }
        out.set(i, bag);
      }
      return out;
    }) as [Map<number, Bag>, Map<number, Bag>];
    this.ids = [was, now].map((side) => {
      const out = new Map<string, number>();
      for (const p of side) if (p.id !== undefined) out.set(p.id, (out.get(p.id) ?? 0) + 1);
      return out;
    }) as [Map<string, number>, Map<string, number>];
  }

  /** From 0 to 1, or null for two that can never be one piece. */
  of(i: number, j: number): number | null {
    const [a, b] = [this.was[i], this.now[j]];
    const [x, y] = [this.bags[0].get(i), this.bags[1].get(j)];
    if (!a || !b || !x || !y || a.name === null || a.name !== b.name) return null;
    if (a.id !== undefined && b.id !== undefined) {
      if (a.id !== b.id) return null;
      if (this.ids[0].get(a.id) === 1 && this.ids[1].get(b.id) === 1) return 1;
    }
    let shared = 0;
    for (const [w, weight] of x.words) if (y.words.has(w)) shared += weight;
    if (shared === 0) return 0;
    const both = (2 * shared) / (x.total + y.total);
    // One that grew or shrank a lot still holds the other's words.
    const inside = shared >= ENOUGH_SHARED ? (0.8 * shared) / Math.min(x.total, y.total) : 0;
    return Math.min(1, Math.max(both, inside));
  }

  /** Whether one of the two has no words to tell it by. */
  wordless(i: number, j: number): boolean {
    const letters = [this.bags[0].get(i), this.bags[1].get(j)].map((b) => b?.letters ?? 0);
    return Math.min(...letters) < FEW_LETTERS;
  }
}

/** The places whose key one side holds more often than the other: only these
 *  can have changed. */
function looseOf(a: readonly Piece[], b: readonly Piece[]): Set<number> {
  const count = new Map<string, number>();
  for (const p of a) count.set(p.key, (count.get(p.key) ?? 0) + 1);
  for (const p of b) count.set(p.key, (count.get(p.key) ?? 0) - 1);
  return new Set(a.flatMap((p, i) => (count.get(p.key) !== 0 && p.name !== null ? [i] : [])));
}

/** Pairs `[i, j]` in order on both sides, equal ones and changed ones.
 *  `changedWorth` is what a changed pair counts for beside an equal one of
 *  the same weight. Callers bound `was.length * now.length` themselves. */
export function pairPieces(
  was: readonly Piece[],
  now: readonly Piece[],
  changedWorth: number,
): Array<[number, number]> {
  const [n, m] = [was.length, now.length];
  let loose: [Set<number>, Set<number>] = [looseOf(was, now), looseOf(now, was)];
  if (loose[0].size * loose[1].size > LIKENESS_CELLS) loose = [new Set(), new Set()];
  const like = new Likeness(was, now, loose);
  const worth = (i: number, j: number): number => {
    const [a, b] = [was[i] as Piece, now[j] as Piece];
    if (a.key === b.key) return a.weight;
    if (!loose[0].has(i) || !loose[1].has(j)) return 0;
    const alike = like.of(i, j);
    if (alike === null) return 0;
    // One with too few words to pair by may still be the only candidate.
    return alike <= ALIKE ? 1e-9 : alike * Math.min(a.weight, b.weight) * changedWorth;
  };
  const w = m + 1;
  const best = new Float64Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const gain = worth(i, j);
      const skip = Math.max(best[(i + 1) * w + j] as number, best[i * w + j + 1] as number);
      best[i * w + j] =
        gain > 0 ? Math.max(skip, gain + (best[(i + 1) * w + j + 1] as number)) : skip;
    }
  }
  const found: Array<[number, number]> = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    const here = best[i * w + j] as number;
    const gain = worth(i, j);
    if (gain > 0 && here === gain + (best[(i + 1) * w + j + 1] as number)) found.push([i++, j++]);
    else if (here === best[(i + 1) * w + j]) i++;
    else j++;
  }
  return onlyCertain(was, now, found, loose, like);
}

/** `found` without the changed pairs that something else could be. */
function onlyCertain(
  was: readonly Piece[],
  now: readonly Piece[],
  found: Array<[number, number]>,
  loose: [Set<number>, Set<number>],
  like: Likeness,
): Array<[number, number]> {
  const same = ([i, j]: [number, number]) => was[i]?.key === now[j]?.key;
  const kept = found.filter(same);
  const open = loose.map((side, s) => {
    const taken = new Set(kept.map((p) => p[s]));
    return [...side].filter((i) => !taken.has(i));
  }) as [number[], number[]];
  /** Whether each is the only changed piece of its name between the same two
   *  pieces that stayed. */
  const alone = (i: number, j: number) => {
    const at = [i, j];
    const name = was[i]?.name;
    return [was, now].every((side, s) => {
      const lo = Math.max(-1, ...kept.map((p) => p[s] as number).filter((k) => k < (at[s] ?? 0)));
      const hi = Math.min(
        side.length,
        ...kept.map((p) => p[s] as number).filter((k) => k > (at[s] ?? 0)),
      );
      return (open[s] as number[]).every(
        (k) => k === at[s] || k <= lo || k >= hi || side[k]?.name !== name,
      );
    });
  };
  return found.filter((pair) => {
    if (same(pair)) return true;
    const [i, j] = pair;
    const alike = like.of(i, j) ?? 0;
    const rivals = [
      ...open[0].filter((k) => k !== i).map((k) => like.of(k, j) ?? 0),
      ...open[1].filter((k) => k !== j).map((k) => like.of(i, k) ?? 0),
    ];
    if (alike > ALIKE && rivals.every((r) => r <= alike / 2)) return true;
    return alone(i, j) && (alike > ALIKE || like.wordless(i, j));
  });
}
