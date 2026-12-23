// TEMPORARY measuring file: never merged. A map kept in recency order, alone:
// does its memory stay level while its entries are only moved to the end?
import { heapStats } from 'bun:jsc';
const mb = () => {
  Bun.gc(true);
  Bun.gc(true);
  return (heapStats().heapSize / 1e6).toFixed(1);
};
const make = (i: number) => ({
  list: Array.from({ length: 20 }, (_, j) => ({ t: `${i}-${j}-${'x'.repeat(200)}` })),
});
for (const mode of ['move', 'move+iterate', 'move+evict', 'reads']) {
  const m = new Map<string, unknown>();
  for (let i = 0; i < 600; i++) m.set(`k${i}`, make(i));
  const line = [mode, mb()];
  for (let round = 0; round < 8; round++) {
    for (let n = 0; n < 40_000; n++) {
      const k = `k${(n * 7) % 120}`;
      const v = m.get(k);
      if (mode !== 'reads') {
        m.delete(k);
        m.set(k, v);
      }
      if (mode === 'move+iterate' && n % 50 === 0) for (const _ of m.values()) if (n % 100) break;
      if (mode === 'move+evict' && n % 20 === 0) {
        m.set(`e${round}-${n}`, make(n));
        for (const [old] of m) {
          if (m.size <= 600) break;
          m.delete(old);
        }
      }
      if (n % 2000 === 0) await new Promise((r) => setImmediate(r));
    }
    line.push(mb());
  }
  console.log(process.platform, process.arch, line.join(' '), 'size', m.size);
}
