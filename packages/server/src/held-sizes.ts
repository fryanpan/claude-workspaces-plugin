/**
 * How big each long-lived collection in this process is, so the memory line
 * can name the one that grows.
 *
 * In December 2026 prod's heap climbed for hours, a forced collection freed a
 * tenth of it, and every counter the line had was flat: something held the
 * rows and the line could not say what. So a collection that lives as long as
 * the server registers here where it is made, under a fixed label, and each
 * printed line carries the largest and the ones that grew.
 *
 * A reading is a `size` or a `length`, or one pass over the outer collection
 * to add up its inner ones. Nothing serializes or walks what an entry holds,
 * so a line costs 2 to 5 ms
 * (30 boards, 3,750 docs, on a CI runner). Where an entry's count hides its
 * bytes (a page cache, a doc), the reader answers with the bytes its owner
 * already counts.
 *
 * Labels are written in the source and never built from data: no doc id, name
 * or text can reach the log through here. Owners are held weakly, so a store
 * a test has finished with is not kept alive by being counted.
 */

/** What one collection holds: entries, and bytes where a count misleads. */
export interface HeldSize {
  n: number;
  bytes?: number;
  /** A reader threw, so the size is of the owners that answered. */
  unread?: true;
}

type Sized = { readonly size: number } | { readonly length: number };

interface Holder {
  owner: WeakRef<object>;
  read: (owner: object) => number | HeldSize;
}

/** Holders under one label past which finished owners are swept out. */
const SWEEP_AT = 32;

const lengthOf = (c: Sized): number => ('size' in c ? c.size : c.length);

export class HeldSizes {
  private readonly holders = new Map<string, Holder[]>();

  /** Count `owner` under `label`, by `read`. `read` is handed the owner and
   *  must not close over it, or the owner is never let go. */
  register<O extends object>(label: string, owner: O, read: (owner: O) => number | HeldSize): O {
    let list = this.holders.get(label) ?? [];
    if (list.length >= SWEEP_AT) list = list.filter((h) => h.owner.deref() !== undefined);
    list.push({ owner: new WeakRef(owner), read: read as Holder['read'] });
    this.holders.set(label, list);
    return owner;
  }

  /** Every label's size now, summed over its live owners. A reader that
   *  throws marks its label instead: a size must never cost the line, and a
   *  size that could not be read must not pass for zero. */
  read(): Map<string, HeldSize> {
    const out = new Map<string, HeldSize>();
    for (const [label, list] of this.holders) {
      const total: HeldSize = { n: 0 };
      for (const h of list) {
        const owner = h.owner.deref();
        if (owner === undefined) continue;
        try {
          const got = h.read(owner);
          const size = typeof got === 'number' ? { n: got } : got;
          total.n += size.n;
          if (size.bytes !== undefined) total.bytes = (total.bytes ?? 0) + size.bytes;
        } catch {
          total.unread = true;
        }
      }
      out.set(label, total);
    }
    return out;
  }
}

/** The process's one registry; the memory line reads it. */
export const heldSizes = new HeldSizes();

/** Count a Map, Set or array by its entries, and hand it back. For a field
 *  that is given a new collection later, register its owner instead: the
 *  label would go on counting the old one. */
export function tracked<C extends Sized>(label: string, collection: C): C {
  return heldSizes.register(label, collection, lengthOf);
}

/** Count a collection of collections by the entries inside them. */
export function trackedNested<C extends { values(): Iterable<Sized> }>(
  label: string,
  collection: C,
): C {
  return heldSizes.register(label, collection, (c) => {
    let n = 0;
    for (const inner of c.values()) n += lengthOf(inner);
    return n;
  });
}

/** Add up `of` over a collection's values, for a reader of its own. */
export function sumOf<T>(values: Iterable<T>, of: (value: T) => number): number {
  let n = 0;
  for (const v of values) n += of(v);
  return n;
}

/** Labels named per field, largest first. */
const LARGEST_PRINTED = 10;
const GREW_PRINTED = 8;
const BYTES_PRINTED = 5;

type Row = readonly [label: string, value: number];

const top = (rows: Row[], count: number, print: (n: number) => string): string =>
  rows
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, count)
    .map(([label, n]) => `${label}:${print(n)}`)
    .join(',') || 'none';

const kb = (n: number): string => `${Math.round(n / 1024)}KB`;

/**
 * `sizes=`, `sizesGrew=`, `sizesBytes=` and `sizesBytesGrew=`: the largest
 * collections, and those that grew since `previous`. The `Grew` fields are
 * left off the first line, which has nothing to compare with.
 */
export function formatHeldSizes(
  now: ReadonlyMap<string, HeldSize>,
  previous: ReadonlyMap<string, HeldSize> | null,
): string {
  const rows = (of: (s: HeldSize) => number): Row[] =>
    [...now].map(([label, s]) => [label, of(s)] as const);
  const grew = (of: (s: HeldSize) => number): Row[] =>
    [...now].map(([label, s]) => {
      const before = previous?.get(label);
      return [label, of(s) - (before ? of(before) : 0)] as const;
    });
  const n = (s: HeldSize) => s.n;
  const bytes = (s: HeldSize) => s.bytes ?? 0;
  const unread = [...now].filter(([, s]) => s.unread).map(([label]) => label);
  return [
    `sizes=${top(rows(n), LARGEST_PRINTED, String)}`,
    ...(previous ? [`sizesGrew=${top(grew(n), GREW_PRINTED, (d) => `+${d}`)}`] : []),
    `sizesBytes=${top(rows(bytes), BYTES_PRINTED, kb)}`,
    ...(previous ? [`sizesBytesGrew=${top(grew(bytes), BYTES_PRINTED, (d) => `+${kb(d)}`)}`] : []),
    ...(unread.length > 0 ? [`sizesUnread=${unread.sort().join(',')}`] : []),
  ].join(' ');
}

/** The sizes for each printed line, compared with the line before it. */
export class HeldSizesLine {
  private last: Map<string, HeldSize> | null = null;

  constructor(private readonly sizes: HeldSizes = heldSizes) {}

  take(): string {
    const now = this.sizes.read();
    const line = formatHeldSizes(now, this.last);
    this.last = now;
    return line;
  }
}

/** A reader of the process's sizes for one memory log: each call compares
 *  with that reader's last. */
export function sizesLine(): () => string {
  const line = new HeldSizesLine();
  return () => line.take();
}
