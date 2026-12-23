// TEMPORARY measuring file: never merged. Names the code that grows a Map or
// a Set past 8,192 entries, or writes one 32,768 times, and whether it died.
import { writeFileSync } from 'node:fs';
type Row = { n: number; dead: number; max: number };
const rows = new Map<string, Row>();
const realMapSet = Map.prototype.set;
const realSetAdd = Set.prototype.add;
const reg = new FinalizationRegistry<string>((k) => {
  const r = rows.get(k);
  if (r) r.dead += 1;
});
const OPS = Symbol('ops');
type Counted = { [OPS]?: number; size: number };
let inside = false;
function saw(m: object, why: string, size: number) {
  if (inside) return;
  inside = true;
  const at = String(new Error().stack)
    .split('\n')
    .slice(3, 11)
    .map((l) =>
      l
        .trim()
        .replace(/^at /, '')
        .replace(/\/Users\/\S*?packages\//, ''),
    )
    .join(' < ');
  const k = `${why} ${at}`;
  const r = rows.get(k) ?? { n: 0, dead: 0, max: 0 };
  r.n += 1;
  r.max = Math.max(r.max, size);
  realMapSet.call(rows, k, r);
  reg.register(m, k);
  inside = false;
}
function check(m: Counted, kind: string) {
  const ops = (m[OPS] ?? 0) + 1;
  m[OPS] = ops;
  if (ops === 8192 || ops === 32768 || (ops & 131071) === 0) saw(m, `${kind} ops ${ops}`, m.size);
}
Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
  realMapSet.call(this, k, v);
  check(this as Counted, 'map');
  return this;
} as typeof Map.prototype.set;
Set.prototype.add = function (this: Set<unknown>, v: unknown) {
  realSetAdd.call(this, v);
  check(this as Counted, 'set');
  return this;
} as typeof Set.prototype.add;
setInterval(() => {
  const out = [...rows].sort((a, b) => b[1].n - a[1].n);
  writeFileSync(
    process.env.MAPWATCH ?? '/tmp/mapwatch.txt',
    out.map(([k, r]) => `n=${r.n} dead=${r.dead} max=${r.max} ${k}`).join('\n'),
  );
}, 10_000).unref?.();
