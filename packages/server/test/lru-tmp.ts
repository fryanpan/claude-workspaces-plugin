// TEMPORARY measuring file: never merged. One way of keeping a recency map
// per process: does its memory stay level when its entries do?
import { heapStats } from 'bun:jsc';
import { ColdThreadsCache } from '../src/cold-threads-cache.ts';

const mode = process.argv[2] ?? 'move';
const tick = () => new Promise((r) => setImmediate(r));
const census = async () => {
  await tick();
  Bun.gc(true);
  await tick();
  Bun.gc(true);
  const s = heapStats();
  return `${(s.heapSize / 1e6).toFixed(0)}/${((s.objectTypeCounts.string ?? 0) / 1e3).toFixed(0)}`;
};
const thread = (i: string) => ({
  id: i,
  comments: Array.from({ length: 20 }, (_, j) => ({
    id: `${i}-${j}`,
    text: `${i}-${j}-${'x'.repeat(100)}`,
  })),
});
type V = { t: ReturnType<typeof thread>[]; used: number };
const fresh = (i: string): V => ({ t: [thread(i)], used: 0 });
let m = new Map<string, V>();
let clock = 0;
let writes = 0;
let pin: unknown;
const cache = new ColdThreadsCache(100_000, 600 * 2600);
const wrote = () => {
  if (mode.includes('renew') && ++writes % 1024 === 0) m = new Map(m);
};
const small = new Map<string, unknown>();
const touch = (k: string) => {
  // A few entries set and deleted all day, each a promise with a little state.
  if (mode.startsWith('small')) {
    const held = { k, at: ++clock };
    small.set(k, Promise.resolve(held));
    if (small.size > 6) small.delete(small.keys().next().value as string);
    return;
  }
  if (mode.startsWith('class')) {
    cache.get(k, () => fresh(k).t as never);
    return;
  }
  const v = m.get(k) ?? fresh(k);
  if (mode.includes('stamp')) {
    v.used = ++clock;
    if (!m.has(k)) m.set(k, v);
  } else {
    m.delete(k);
    m.set(k, v);
    wrote();
  }
  if (m.size <= 600) return;
  if (mode.includes('stamp')) {
    const old = [...m].sort((a, b) => a[1].used - b[1].used).slice(0, 60);
    for (const [o] of old) m.delete(o);
    return;
  }
  for (const [old] of m) {
    if (m.size <= 600) break;
    m.delete(old);
    wrote();
  }
};
for (let i = 0; i < 600; i++) touch(`k${i}`);
if (mode.includes('pin')) {
  const it = (mode.startsWith('small') ? small : m).values();
  it.next();
  pin = it;
}
const line = [await census()];
for (let round = 0; round < 6; round++) {
  for (let n = 0; n < 40_000; n++) {
    touch(mode.includes('evict') && n % 20 === 0 ? `e${round}-${n}` : `k${(n * 7) % 120}`);
    if (n % 2000 === 0) await tick();
  }
  line.push(await census());
}
m = new Map();
line.push(`dropped ${await census()}`);
console.log(
  `${Bun.version} ${process.platform} ${process.arch} ${mode.padEnd(16)} ${line.join(' ')}${pin ? ' pinned' : ''}`,
);
