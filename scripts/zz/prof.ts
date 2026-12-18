// TEMPORARY: print the profile and the heap rows.
import { readFileSync } from 'node:fs';
const [, , kind, path = ''] = process.argv;
const d = kind === 'heap' ? JSON.parse(readFileSync(path, 'utf8')) : null;
const ps = kind === 'heap' ? [] : process.argv.slice(3).map((p) => JSON.parse(readFileSync(p, 'utf8')));
if (kind === 'heap') {
  let prev = 0;
  const deltas = d.rows.map((r: any) => { const x = [r[0].split('/').at(-1), r[1] - prev, r[1], r[2]]; prev = r[1]; return x; });
  console.log('HEAP start', d.rows[0], 'end', d.rows.at(-1), 'files', d.rows.length);
  for (const x of deltas.sort((a: any, b: any) => b[1] - a[1]).slice(0, 20)) console.log(`HEAP +${x[1].toFixed(1)}MB ${x[0]}`);
  console.log('HEAP types', JSON.stringify(d.types)); console.log('HEAP protected', JSON.stringify(d.prot));
} else {
  const self: Record<string, number> = {}, byFile: Record<string, number> = {}, incl: Record<string, number> = {};
  let total = 0;
  for (const d of ps) {
  const nodes = new Map<number, any>(d.nodes.map((n: any) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of d.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const us = new Map<number, number>();
  d.samples.forEach((id: number, i: number) => us.set(id, (us.get(id) ?? 0) + (d.timeDeltas[i + 1] ?? 0) / 1000));
  const nm = (n: any) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').slice(-3).join('/')}:${n.callFrame.lineNumber}`;
  for (const [id, t] of us) {
    const n = nodes.get(id); total += t;
    self[nm(n)] = (self[nm(n)] ?? 0) + t;
    const u = n.callFrame.url; const k = u.includes('node_modules') ? `nm/${u.split('node_modules/').at(-1).split('/').slice(0, 2).join('/')}` : u.split('/').slice(-3).join('/') || `native:${n.callFrame.functionName}`;
    byFile[k] = (byFile[k] ?? 0) + t;
    const seen = new Set<string>();
    for (let p: number | undefined = id; p !== undefined; p = parent.get(p)) { const x = nm(nodes.get(p)); if (!seen.has(x)) { seen.add(x); incl[x] = (incl[x] ?? 0) + t; } }
  }
  }
  const show = (l: string, o: Record<string, number>, n: number) => { for (const [k, v] of Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n)) console.log(`PROF ${l} ${v.toFixed(0)}ms ${k}`); };
  console.log(`PROF total ${total.toFixed(0)}ms`);
  show('self', self, 45); show('file', byFile, 30); show('incl', incl, 90);
}
