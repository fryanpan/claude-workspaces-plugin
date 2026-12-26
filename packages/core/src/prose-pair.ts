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
 * - one id on both sides, used once on each, is enough, unless the words of
 *   one are now more like another piece's: an id can be a place in a list;
 * - otherwise they share more than half their words, counting a word that
 *   several pieces hold for a tenth, and no other changed piece shares half
 *   as much;
 * - or each is the only changed piece of its name between two that did not
 *   change, and the old one had no words that could be lost.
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
  /** What else is written on it, such as a tag's attributes. It tells two
   *  pieces apart only when the old one has no words. */
  about?: string;
  /** How much keeping it in place is worth. */
  weight: number;
}

const ALIKE = 0.5;
/** Fewer letters than this say nothing about which piece it is. */
const FEW_LETTERS = 3;
const ENOUGH_SHARED = 8;
const COMMON = 0.1;
/** A piece this much like another has some claim to its id. */
const CLAIMS = 0.25;
/** Past these many pairs, or words looked up, no changed piece is paired. */
const LIKENESS_PAIRS = 100_000;
const LIKENESS_WORDS = 10_000_000;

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

type Bags = Map<number, Bag>;

/** The words of the changed pieces of both sides, as `read` finds them. */
function bagsOf(
  sides: readonly [readonly Piece[], readonly Piece[]],
  loose: readonly [Set<number>, Set<number>],
  read: (piece: Piece) => string,
): [Bags, Bags] {
  const words = sides.map(
    (side, s) =>
      new Map([...(loose[s] as Set<number>)].map((i) => [i, wordsOf(read(side[i] as Piece))])),
  );
  const common = new Set<string>();
  for (const [s, side] of words.entries()) {
    const seen = new Map<string, string>();
    const others = new Set((sides[1 - s] as readonly Piece[]).map((p) => p.key));
    for (const [i, list] of side) {
      const { key } = (sides[s] as readonly Piece[])[i] as Piece;
      if (others.has(key)) continue;
      for (const w of list) {
        if ((seen.get(w) ?? key) !== key) common.add(w);
        seen.set(w, key);
      }
    }
  }
  return words.map((side) => {
    const out: Bags = new Map();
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
  }) as [Bags, Bags];
}

function sharedOf(x: Bag, y: Bag): number {
  let shared = 0;
  for (const [w, weight] of x.words) if (y.words.has(w)) shared += weight;
  if (shared === 0) return 0;
  const both = (2 * shared) / (x.total + y.total);
  // One that grew or shrank a lot still holds the other's words.
  const inside = shared >= ENOUGH_SHARED ? (0.8 * shared) / Math.min(x.total, y.total) : 0;
  return Math.min(1, Math.max(both, inside));
}

/** The changed pieces of both sides and how alike any two of them are. */
class Likeness {
  private readonly text: [Bags, Bags];
  private readonly about: [Bags, Bags];
  private readonly ids: [Map<string, number>, Map<string, number>];
  private readonly known = new Map<number, number>();

  constructor(
    private readonly was: readonly Piece[],
    private readonly now: readonly Piece[],
    loose: [Set<number>, Set<number>],
  ) {
    this.text = bagsOf([was, now], loose, (p) => p.text);
    this.about = bagsOf([was, now], loose, (p) => p.about ?? '');
    let looked = 0;
    for (const bag of this.text[0].values()) looked += bag.words.size;
    if (looked * loose[1].size > LIKENESS_WORDS) {
      this.text = [new Map(), new Map()];
    }
    this.ids = [was, now].map((side) => {
      const out = new Map<string, number>();
      for (const p of side) if (p.id !== undefined) out.set(p.id, (out.get(p.id) ?? 0) + 1);
      return out;
    }) as [Map<string, number>, Map<string, number>];
  }

  /** How alike they are to read, from 0 to 1, whatever their ids. */
  words(i: number, j: number): number {
    const at = i * this.now.length + j;
    const known = this.known.get(at);
    if (known !== undefined) return known;
    const [x, y] = [this.text[0].get(i), this.text[1].get(j)];
    let alike = 0;
    if (x && y && this.was[i]?.name === this.now[j]?.name) {
      if (x.letters >= FEW_LETTERS) alike = sharedOf(x, y);
      else alike = sharedOf(this.about[0].get(i) as Bag, this.about[1].get(j) as Bag);
    }
    this.known.set(at, alike);
    return alike;
  }

  /** Whether each is the one piece with their id. */
  sameId(i: number, j: number): boolean {
    const id = this.was[i]?.id;
    if (id === undefined || id !== this.now[j]?.id) return false;
    return this.ids[0].get(id) === 1 && this.ids[1].get(id) === 1;
  }

  /** From 0 to 1, or null for two that can never be one piece. */
  of(i: number, j: number): number | null {
    const [a, b] = [this.was[i], this.now[j]];
    if (!this.text[0].has(i) || !this.text[1].has(j)) return null;
    if (!a || !b || a.name === null || a.name !== b.name) return null;
    if (a.id !== undefined && b.id !== undefined && a.id !== b.id) return null;
    return this.sameId(i, j) ? 1 : this.words(i, j);
  }

  /** Whether the old one has no words that a wrong pair would put on another,
   *  and nothing written on the two says they are different. */
  wordless(i: number, j: number): boolean {
    const letters = (bags: Bags, k: number) => bags.get(k)?.letters ?? 0;
    if (letters(this.text[0], i) >= FEW_LETTERS) return false;
    return Math.min(letters(this.about[0], i), letters(this.about[1], j)) < FEW_LETTERS;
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
  if (loose[0].size * loose[1].size > LIKENESS_PAIRS) loose = [new Set(), new Set()];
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
    const alike = like.words(i, j);
    const rivals = [
      ...open[0].filter((k) => k !== i).map((k) => like.words(k, j)),
      ...open[1].filter((k) => k !== j).map((k) => like.words(i, k)),
    ];
    if (like.sameId(i, j)) return rivals.every((r) => r <= Math.max(alike, CLAIMS));
    if (alike > ALIKE && rivals.every((r) => r <= alike / 2)) return true;
    return alone(i, j) && (alike > ALIKE || like.wordless(i, j));
  });
}
