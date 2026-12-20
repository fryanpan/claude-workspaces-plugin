// TEMPORARY: removed before the branch's final head.
/** Hung on every destroyed Y.Doc, so a heap snapshot can tell them apart. */
export class EvictedMark {}

/** The shortest path from the root to each destroyed doc still in memory. */
export function printPaths(write: (line: string) => void = console.log): void {
  // Who holds them: the shortest path from the root to each Doc.
  const snap = JSON.parse(Bun.generateHeapSnapshot('v8') as unknown as string) as {
    snapshot: { meta: { node_fields: string[]; edge_fields: string[]; edge_types: unknown[] } };
    nodes: number[];
    edges: number[];
    strings: string[];
  };
  const { node_fields: nf, edge_fields: ef, edge_types: et } = snap.snapshot.meta;
  const N = nf.length;
  const E = ef.length;
  const iName = nf.indexOf('name');
  const iEdges = nf.indexOf('edge_count');
  const eName = ef.indexOf('name_or_index');
  const eTo = ef.indexOf('to_node');
  const eType = ef.indexOf('type');
  const types = et[0] as string[];
  const count = snap.nodes.length / N;
  const first = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++)
    first[i + 1] = (first[i] as number) + (snap.nodes[i * N + iEdges] as number);
  const parent = new Int32Array(count).fill(-2);
  const via = new Int32Array(count).fill(-1);
  const queue = [0];
  parent[0] = -1;
  for (let q = 0; q < queue.length; q++) {
    const n = queue[q] as number;
    for (let e = first[n] as number; e < (first[n + 1] as number); e++) {
      const t = types[snap.edges[e * E + eType] as number];
      if (t === 'weak') continue;
      const to = (snap.edges[e * E + eTo] as number) / N;
      if (parent[to] === -2) {
        parent[to] = n;
        via[to] = e;
        queue.push(to);
      }
    }
  }
  const nameOf = (i: number) =>
    (snap.strings[snap.nodes[i * N + iName] as number] ?? '?').slice(0, 40);
  const paths = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    if (nameOf(i) !== 'EvictedMark') continue;
    const parts: string[] = [];
    for (let n = i; n > 0 && parts.length < 24; n = parent[n] as number) {
      const e = via[n] as number;
      if (e < 0) {
        parts.push('UNREACHED');
        break;
      }
      const t = types[snap.edges[e * E + eType] as number];
      const nm = snap.edges[e * E + eName] as number;
      parts.push(
        `${t === 'element' || t === 'hidden' ? '[]' : (snap.strings[nm] ?? nm)}:${nameOf(n)}`,
      );
    }
    const p = parts.join(' < ');
    paths.set(p, (paths.get(p) ?? 0) + 1);
  }
  for (const [p, n] of [...paths].sort((a, b) => b[1] - a[1]).slice(0, 25)) write(`${n} ${p}`);
}
