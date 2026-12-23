// TEMPORARY measuring file: never merged. Which long-lived Map or Set drops
// entries most often: deletes per collection, named by who first deleted 512.
import { writeFileSync } from 'node:fs';
type Row = { at: string; deletes: number; max: number };
const rows: Row[] = [];
const mapDelete = Map.prototype.delete;
const setDelete = Set.prototype.delete;
const COUNT = Symbol('count');
const ROW = Symbol('row');
type Counted = { [COUNT]?: number; [ROW]?: Row; size: number };
function saw(m: Counted) {
  const n = (m[COUNT] ?? 0) + 1;
  m[COUNT] = n;
  if (n === 512) {
    const at = String(new Error().stack).split('\n').slice(3, 7).join(' < ');
    const row = { at: at.replace(/\/\S*?(packages|node_modules)\//g, ''), deletes: 0, max: 0 };
    m[ROW] = row;
    rows.push(row);
  }
  const r = m[ROW];
  if (r) {
    r.deletes = n;
    r.max = Math.max(r.max, m.size);
  }
}
Map.prototype.delete = function (this: Map<unknown, unknown>, k: unknown) {
  const did = mapDelete.call(this, k);
  if (did) saw(this as Counted);
  return did;
};
Set.prototype.delete = function (this: Set<unknown>, k: unknown) {
  const did = setDelete.call(this, k);
  if (did) saw(this as Counted);
  return did;
};
setInterval(() => {
  const out = rows.sort((a, b) => b.deletes - a.deletes);
  writeFileSync(
    '/tmp/mapwatch.txt',
    out.map((r) => `deletes=${r.deletes} max=${r.max} ${r.at}`).join('\n'),
  );
}, 60_000).unref?.();
