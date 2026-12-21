// Temporary: how long a forced full collection holds the thread.
import { fullGC, heapSize, heapStats } from 'bun:jsc';

const MB = 1024 * 1024;
const target = Number(process.argv[2]);
const shape = process.argv[3]; // live | garbage
const method = process.argv[4]; // gc-true | gc-false | fullGC
const samples = Number(process.argv[5] ?? 10);

type Row = { id: number; a: string; b: string; tags?: string[] };
type Block = { rows: Row[]; bytes: Uint8Array[] };
let serial = 0;
/** About 1 MB in prod's proportions: strings, objects, arrays, a quarter buffers. */
function block(): Block {
  const rows: Row[] = [];
  for (let i = 0; i < 2000; i++) {
    const id = serial++;
    const row: Row = { id, a: `alpha-${id}-`.padEnd(120, 'x'), b: `beta-${id}-`.padEnd(120, 'y') };
    if (i % 5 === 0) row.tags = [row.a, row.b];
    rows.push(row);
  }
  const bytes: Uint8Array[] = [];
  for (let i = 0; i < 8; i++) bytes.push(new Uint8Array(32 * 1024).fill(i));
  return { rows, bytes };
}
const mb = () => heapSize() / MB;
const live: Block[] = [];
const fill = (into: Block[], to: number) => {
  while (mb() < to) for (let i = 0; i < 10; i++) into.push(block());
};
const collect = { 'gc-true': () => Bun.gc(true), 'gc-false': () => Bun.gc(false), fullGC }[method]!;
fill(live, shape === 'live' ? target : 300);
await Bun.sleep(200);
const took: number[] = [];
let before = 0;
let after = 0;
let objects = 0;
for (let n = 0; n < samples; n++) {
  let junk: Block[] | null = [];
  if (shape === 'garbage') {
    // Survives young collections across turns, then all of it is let go.
    while (mb() < target) {
      for (let i = 0; i < 10; i++) junk.push(block());
      await Bun.sleep(1);
    }
  } else await Bun.sleep(50);
  if (n === 0) objects = heapStats().objectCount;
  junk = null;
  before = mb();
  const t = performance.now();
  collect();
  took.push(performance.now() - t);
  after = mb();
}
took.sort((x, y) => x - y);
const f = (x: number) => Math.round(x);
console.log(
  `PAUSE ${process.platform}/${process.arch} target=${target} shape=${shape} method=${method} n=${samples} ` +
    `objects=${objects} heap=${f(before)}->${f(after)}MB min=${f(took[0]!)} median=${f(took[Math.floor(samples / 2)]!)} max=${f(took.at(-1)!)}ms`,
);
if (live.length === 0) console.log('unreachable');
