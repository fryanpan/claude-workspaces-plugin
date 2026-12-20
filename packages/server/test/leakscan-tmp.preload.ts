// TEMPORARY: removed before the branch's final head.
// Runs any test file with every idle doc evicted at once, and reports the
// evicted docs that are still in memory two seconds later.
import { afterAll } from 'bun:test';
import { appendFileSync } from 'node:fs';
import { DocStore } from '../src/doc-store.ts';
import { EvictedMark, printPaths } from './paths-tmp.ts';

type Inner = {
  docs: Map<string, { ydoc: object }>;
  stopped: boolean;
  evictionHold: (id: string, doc: unknown, now: number) => string | null;
};
const OUT = process.env.LEAKSCAN_OUT ?? '/tmp/leakscan.txt';
const write = (line: string) => appendFileSync(OUT, `${line}\n`);
const stores = new Set<WeakRef<DocStore>>();
const known = new WeakSet<DocStore>();
const gone: { ref: WeakRef<object>; at: number; id: string }[] = [];
const seen = new WeakMap<object, number>();

const realCreate = DocStore.prototype.getOrCreate;
DocStore.prototype.getOrCreate = function (this: DocStore, ...args) {
  if (!known.has(this)) {
    known.add(this);
    stores.add(new WeakRef(this));
  }
  return realCreate.apply(this, args);
};
const realEvict = DocStore.prototype.evictDoc;
DocStore.prototype.evictDoc = function (this: DocStore, docId: string) {
  const ydoc = (this as unknown as Inner).docs.get(docId)?.ydoc;
  if (ydoc) {
    (ydoc as Record<string, unknown>).__mark = new EvictedMark();
    gone.push({ ref: new WeakRef(ydoc), at: performance.now(), id: docId.split(':')[0] ?? '' });
  }
  return realEvict.call(this, docId);
};
const evictTimer = setInterval(() => {
  for (const ref of stores) {
    const store = ref.deref();
    const inner = store as unknown as Inner | undefined;
    if (!store || !inner || inner.stopped) continue;
    for (const [id, doc] of [...inner.docs]) {
      // Present at two ticks running, so a test's own burst is mostly let be.
      const n = (seen.get(doc) ?? 0) + 1;
      seen.set(doc, n);
      if (n < 3) continue;
      try {
        if (inner.evictionHold(id, doc, Date.now()) === null) store.evictDoc(id);
      } catch {}
    }
  }
}, 60);
evictTimer.unref?.();
let reported = 0;
let snapshots = 0;
const scan = setInterval(() => {
  const now = performance.now();
  const old = gone.filter((g) => now - g.at > 2000);
  if (old.length === 0) return;
  Bun.gc(true);
  const alive = old.filter((g) => g.ref.deref() !== undefined).length;
  if (alive >= reported + 2 && snapshots < 3) {
    reported = alive;
    snapshots++;
    write(`HELD ${alive} of ${old.length} in ${Bun.main.split('/').at(-1)}`);
    printPaths(write);
  }
}, 700);
scan.unref?.();
afterAll(() => {
  write(`DONE ${Bun.main.split('/').at(-1)} evicted ${gone.length} reported ${reported}`);
});
