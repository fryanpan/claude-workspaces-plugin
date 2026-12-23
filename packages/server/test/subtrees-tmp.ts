// TEMPORARY measuring file: never merged. Bytes under each node of the
// breadth-first tree from the root, so the biggest branches name the holder.
import { readFileSync } from 'node:fs';
const snap = JSON.parse(readFileSync(process.argv[2] as string, 'utf8'));
const { node_fields: nf, edge_fields: ef, edge_types: et } = snap.snapshot.meta;
const N = nf.length;
const E = ef.length;
const iName = nf.indexOf('name');
const iSelf = nf.indexOf('self_size');
const iEdges = nf.indexOf('edge_count');
const eName = ef.indexOf('name_or_index');
const eTo = ef.indexOf('to_node');
const eType = ef.indexOf('type');
const types = et[0] as string[];
const count = snap.nodes.length / N;
const first = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) first[i + 1] = first[i]! + snap.nodes[i * N + iEdges];
const parent = new Int32Array(count).fill(-2);
const via = new Int32Array(count).fill(-1);
const order = new Int32Array(count);
let len = 1;
parent[0] = -1;
const seen = new Uint8Array(count);
for (let e = 0; e < snap.edges.length / E; e++) {
  if (types[snap.edges[e * E + eType]] !== 'weak') seen[snap.edges[e * E + eTo] / N] = 1;
}
// JSC links many roots nowhere: once the root is walked, start again from
// each node nothing points to, then from whatever is left (cycles).
let pass = 0;
let scan = 0;
for (let q = 0; ; q++) {
  if (q === len) {
    while (pass < 2) {
      while (scan < count && (parent[scan] !== -2 || (pass === 0 && seen[scan]))) scan++;
      if (scan < count) break;
      pass++;
      scan = 0;
    }
    if (pass === 2) break;
    parent[scan] = 0;
    order[len++] = scan;
  }
  const n = order[q]!;
  for (let e = first[n]!; e < first[n + 1]!; e++) {
    if (types[snap.edges[e * E + eType]] === 'weak') continue;
    const to = snap.edges[e * E + eTo] / N;
    if (parent[to] !== -2) continue;
    parent[to] = n;
    via[to] = e;
    order[len++] = to;
  }
}
const size = new Float64Array(count);
const nodes = new Uint32Array(count);
for (let q = len - 1; q >= 0; q--) {
  const n = order[q]!;
  size[n] = size[n]! + snap.nodes[n * N + iSelf];
  nodes[n] = nodes[n]! + 1;
  if (q > 0) {
    size[parent[n]!] = size[parent[n]!]! + size[n]!;
    nodes[parent[n]!] = nodes[parent[n]!]! + nodes[n]!;
  }
}
const label = (n: number) => {
  const e = via[n]!;
  const cls = String(snap.strings[snap.nodes[n * N + iName]] ?? '?').slice(0, 30);
  if (e < 0) return cls;
  const t = types[snap.edges[e * E + eType]];
  const nm = snap.edges[e * E + eName];
  return `${t === 'element' || t === 'hidden' ? '[]' : String(snap.strings[nm] ?? nm).slice(0, 40)}:${cls}`;
};
const kids: number[][] = [];
for (let q = 1; q < len; q++) {
  const n = order[q]!;
  if (nodes[n]! < 4000 && size[n]! < 1.5e6) continue;
  (kids[parent[n]!] ??= []).push(n);
}
console.log(`nodes ${count}, reached ${len}, bytes ${(size[0]! / 1e6).toFixed(0)}MB`);
let lines = 0;
const walk = (n: number, depth: number, prefix: string) => {
  const list = (kids[n] ?? []).sort((a, b) => size[b]! - size[a]!);
  // A chain of single children prints on one line.
  if (list.length === 1 && nodes[list[0]!]! > nodes[n]! * 0.9) {
    walk(list[0]!, depth, `${prefix} > ${label(list[0]!)}`);
    return;
  }
  if (lines++ > 220) return;
  console.log(
    `${' '.repeat(depth)}${(size[n]! / 1e6).toFixed(1)}MB ${nodes[n]}n ${prefix.slice(-260)}`,
  );
  if (depth < 24) for (const k of list.slice(0, 12)) walk(k, depth + 1, label(k));
};
walk(0, 0, 'root');
