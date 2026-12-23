/**
 * A `Map` for entries that come and go all day, whose memory stays in
 * proportion to what it holds now.
 *
 * JavaScriptCore rebuilds a `Map`'s table once enough entries have been
 * deleted from it, and points the old table at the new one so that an iterator
 * paused in the old one can carry on. Anything that still refers to one old
 * table therefore keeps every later table, and every entry those held when
 * they were replaced. Bun 1.3.10 on macOS can leave such a reference behind
 * with no iterator in our code; it does not on Linux. In a soak shaped like
 * production, with the comment cache at its limit, the heap went from 167MB to
 * 1,075MB in 2.5 simulated hours with a plain `Map`, and stayed under 200MB
 * with this.
 *
 * So after as many deletes as it has entries, this copies them into a new
 * `Map`, which nothing old points at. One leftover reference then keeps one
 * generation, about as much as the map holds, instead of all of them. The copy
 * is paid for by the deletes before it, so a delete still costs the same on
 * average whatever the size.
 *
 * One difference from a `Map`: an iterator started before a copy goes on over
 * the entries of that moment, and does not see what changed after it.
 */

/** Deletes a small map waits for, so that it is not copied on every other one. */
const MIN_DELETES = 256;

export class ChurnMap<K, V> {
  private map = new Map<K, V>();
  private deletes = 0;

  get size(): number {
    return this.map.size;
  }

  get(key: K): V | undefined {
    return this.map.get(key);
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V): this {
    this.map.set(key, value);
    return this;
  }

  delete(key: K): boolean {
    if (!this.map.delete(key)) return false;
    this.deletes++;
    if (this.deletes >= Math.max(MIN_DELETES, this.map.size)) {
      this.map = new Map(this.map);
      this.deletes = 0;
    }
    return true;
  }

  values(): MapIterator<V> {
    return this.map.values();
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.map.entries();
  }
}
