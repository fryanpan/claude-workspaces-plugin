// Temporary: at what heap size JSC takes a full collection by itself, when
// everything allocated outlives a young collection and is then dropped.
import { edenGC, heapSize } from 'bun:jsc';

const MB = 1024 * 1024;
const base = Number(process.argv[2]);
const mbPerSec = Number(process.argv[3]);
const seconds = Number(process.argv[4]);
let serial = 0;
const part = () =>
  Array.from({ length: 400 }, () => {
    const id = serial++;
    return { id, a: `alpha-${id}-`.padEnd(120, 'x'), b: `beta-${id}-`.padEnd(120, 'y') };
  });
const live: unknown[] = [];
while (heapSize() / MB < base) {
  for (let i = 0; i < 50; i++) live.push(part());
  edenGC();
}
Bun.gc(true);
const start = heapSize() / MB;
const recent: unknown[] = [];
const t0 = Date.now();
let peak = start;
let last = start;
let made = 0;
const drops: string[] = [];
// Each part is ~0.18 MB and stays reachable for the next 40, a few hundred ms or more.
while (Date.now() - t0 < seconds * 1000) {
  const due = ((Date.now() - t0) / 1000) * mbPerSec;
  while (made < due) {
    recent.push(part());
    if (recent.length > 40) recent.shift();
    made += 0.18;
  }
  await Bun.sleep(20);
  const now = heapSize() / MB;
  if (now > peak) peak = now;
  if (now < last - 50) {
    drops.push(`${Math.round((Date.now() - t0) / 1000)}s:${Math.round(peak)}->${Math.round(now)}`);
    peak = now;
  }
  last = now;
}
console.log(
  `SCHEDULE ${process.platform} base=${Math.round(start)}MB rate=${mbPerSec}MB/s for=${seconds}s ` +
    `allocated=${Math.round(made)}MB end=${Math.round(last)}MB peakSinceDrop=${Math.round(peak)}MB drops=[${drops.join(' ')}]`,
);
if (live.length === 0) console.log('unreachable');
