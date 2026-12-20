// TEMPORARY: removed before the branch's final head.
// Runs any test file with every idle doc evicted at once, and reports the
// evicted docs that are still in memory two seconds later.
import { afterAll, afterEach } from 'bun:test';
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
    if (process.env.LEAKSCAN_CONTROL) control.push(ydoc);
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
const control: object[] = [];
let checked = 0;
let checks = 0;
afterEach(async () => {
  if (gone.length === checked || checks >= 40) return;
  checks++;
  checked = gone.length;
  // timed: past every scaled debounce, so what is left is held.
  await new Promise((r) => setTimeout(r, 450));
  const now = performance.now();
  const old = gone.filter((g) => now - g.at > 420);
  Bun.gc(true);
  const held = old.filter((g) => g.ref.deref() !== undefined);
  if (held.length >= reported + 2 && snapshots < 3) {
    reported = held.length;
    snapshots++;
    const kinds = held
      .map((g) => (g.id.length > 4 ? 'doc' : g.id))
      .join(' ')
      .slice(0, 80);
    write(`HELD ${held.length} of ${old.length} in ${Bun.main.split('/').at(-1)}: ${kinds}`);
    printPaths(write);
  }
}, 20_000);
afterAll(() => {
  write(
    `DONE ${Bun.main.split('/').at(-1)} evicted ${gone.length} checks ${checks} reported ${reported} control ${control.length}`,
  );
});
