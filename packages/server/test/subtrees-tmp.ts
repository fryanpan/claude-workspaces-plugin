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

// Bytes by class, the big single nodes with what points at them and what they
// point at, and strings by who holds them.
const cls = (n: number) => String(snap.strings[snap.nodes[n * N + iName]] ?? '?').slice(0, 60);
const ntypes = snap.snapshot.meta.node_types[0] as string[];
const iType = nf.indexOf('type');
const nt = (n: number) => ntypes[snap.nodes[n * N + iType]] ?? '?';
const edgeName = (e: number) => {
  const t = types[snap.edges[e * E + eType]];
  const nm = snap.edges[e * E + eName];
  return t === 'element' || t === 'hidden'
    ? `[${nm}]`
    : String(snap.strings[nm] ?? nm).slice(0, 40);
};
const owner = new Int32Array(snap.edges.length / E);
for (let n = 0; n < count; n++) for (let e = first[n]!; e < first[n + 1]!; e++) owner[e] = n;
const inStart = new Uint32Array(count + 1);
for (let e = 0; e < owner.length; e++) inStart[snap.edges[e * E + eTo] / N + 1]!++;
for (let i = 0; i < count; i++) inStart[i + 1] = inStart[i + 1]! + inStart[i]!;
const inFill = inStart.slice();
const inEdge = new Uint32Array(owner.length);
for (let e = 0; e < owner.length; e++) inEdge[inFill[snap.edges[e * E + eTo] / N]!++] = e;
const self = (n: number) => snap.nodes[n * N + iSelf] as number;
const byClass = new Map<string, [number, number]>();
for (let n = 0; n < count; n++) {
  const k = nt(n) === 'string' ? '(string)' : `${nt(n)} ${cls(n)}`;
  const c = byClass.get(k) ?? [0, 0];
  c[0] += 1;
  c[1] += self(n);
  byClass.set(k, c);
}
console.log('-- bytes by class');
for (const [k, [n, b]] of [...byClass].sort((a, b) => b[1][1] - a[1][1]).slice(0, 25))
  console.log(`${(b / 1e6).toFixed(1)}MB ${n} ${k}`);
const up = (n: number, depth: number): string => {
  const out: string[] = [];
  let at = n;
  const been = new Set<number>([n]);
  for (let d = 0; d < depth; d++) {
    let next = -1;
    for (let i = inStart[at]!; i < inStart[at + 1]!; i++) {
      const e = inEdge[i]!;
      if (been.has(owner[e]!)) continue;
      next = owner[e]!;
      out.push(`${edgeName(e)}<-${cls(next)}`);
      break;
    }
    if (next < 0) break;
    been.add(next);
    at = next;
  }
  return out.join(' ');
};
const big: number[] = [];
for (let n = 0; n < count; n++) if (self(n) > 400_000) big.push(n);
big.sort((a, b) => self(b) - self(a));
console.log(`-- ${big.length} nodes over 400KB, ${big.reduce((s, n) => s + self(n), 0) / 1e6}MB`);
for (const n of big.slice(0, 60)) {
  const kidsOf: string[] = [];
  const step = Math.max(1, Math.floor((first[n + 1]! - first[n]!) / 4));
  for (let e = first[n]!; e < first[n + 1]! && kidsOf.length < 5; e += step)
    kidsOf.push(`${edgeName(e)}=${cls(snap.edges[e * E + eTo] / N)}`);
  console.log(
    `${(self(n) / 1e6).toFixed(2)}MB #${snap.nodes[n * N + nf.indexOf('id')]} ${nt(n)} ${JSON.stringify(cls(n))} in=${inStart[n + 1]! - inStart[n]!} out=${first[n + 1]! - first[n]!} UP ${up(n, 8)} KIDS ${kidsOf.join(' | ')}`.slice(
      0,
      900,
    ),
  );
}
const holders = new Map<string, { n: number; b: number; eg: string }>();
for (let n = 0; n < count; n++) {
  if (nt(n) !== 'string' && cls(n) !== 'string') continue;
  const k = up(n, 3)
    .replace(/\[\d+\]/g, '[]')
    .replace(/w-[\w-]+|t-[\w-]+/g, ':id');
  const h = holders.get(k) ?? { n: 0, b: 0, eg: cls(n) };
  h.n += 1;
  h.b += self(n);
  holders.set(k, h);
}
console.log('-- strings by holder');
for (const [k, h] of [...holders].sort((a, b) => b[1].b - a[1].b).slice(0, 40))
  console.log(`${(h.b / 1e6).toFixed(1)}MB ${h.n} ${k.slice(0, 260)} eg ${JSON.stringify(h.eg)}`);
